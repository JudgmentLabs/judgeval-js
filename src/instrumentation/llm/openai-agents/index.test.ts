import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  Agent,
  run,
  setDefaultOpenAIClient,
  setOpenAIAPI,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  withCustomSpan,
  withTrace,
} from "@openai/agents";
import { SpanStatusCode } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import OpenAI from "openai";
import { z } from "zod";
import { AttributeKeys } from "../../../JudgmentAttributeKeys";
import { BaseTracer } from "../../../trace/BaseTracer";
import { JudgmentTracerProvider } from "../../../trace/JudgmentTracerProvider";
import { NoOpSpanExporter } from "../../../trace/exporters/NoOpSpanExporter";
import type { JudgmentSpanExporter } from "../../../trace/exporters/JudgmentSpanExporter";
import { JudgmentSpanProcessor } from "../../../trace/processors/JudgmentSpanProcessor";
import { judgmentTracingProcessor } from "./index";

class FakeTracer extends BaseTracer {
  constructor(
    provider: BasicTracerProvider,
    private readonly processor: JudgmentSpanProcessor,
  ) {
    super(
      "test-project",
      "test-project-id",
      "test-key",
      "test-org",
      "https://example.com",
      null,
      JSON.stringify,
      provider,
      null,
      false,
    );
  }

  getSpanProcessor(): JudgmentSpanProcessor {
    return this.processor;
  }

  getSpanExporter(): JudgmentSpanExporter {
    return new NoOpSpanExporter();
  }
}

/** A Responses API reply with the given output items. */
function response(id: string, output: unknown[]) {
  return {
    id,
    object: "response",
    created_at: 0,
    status: "completed",
    model: "gpt-test",
    output,
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 20,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 120,
    },
  };
}

const callWeather = response("resp_1", [
  {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "get_weather",
    arguments: JSON.stringify({ city: "Paris" }),
    status: "completed",
  },
]);

const reply = response("resp_2", [
  {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [
      { type: "output_text", text: "Sunny in Paris.", annotations: [] },
    ],
  },
]);

// The SDK keeps the first default client's model, so every test shares this
// client and only swaps the queue. The SDK types its own copy of `openai` (v7),
// and only the client's `fetch` matters here.
let queue: unknown[] = [];
setDefaultOpenAIClient(
  new OpenAI({
    apiKey: "test",
    fetch: () =>
      Promise.resolve(
        new Response(JSON.stringify(queue.shift()), {
          headers: { "content-type": "application/json" },
        }),
      ),
  }) as never,
);

/** Serve these replies to the SDK's OpenAI client, in order. */
function fakeOpenAI(replies: unknown[]): void {
  queue = [...replies];
}

let exporter: InMemorySpanExporter;
let processor: JudgmentSpanProcessor;
let cleanup: () => void;

/** Export the finished spans. The SDK ends the trace before `run` returns. */
async function settle(): Promise<void> {
  await processor.forceFlush();
}

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  processor = new JudgmentSpanProcessor(null, exporter);
  const tracer = new FakeTracer(
    new BasicTracerProvider({ spanProcessors: [processor] }),
    processor,
  );
  const proxy = JudgmentTracerProvider.getInstance();
  const previous = proxy.getActiveTracer();
  proxy.register(tracer);
  proxy.setActive(tracer);
  setTracingDisabled(false);
  setTraceProcessors([judgmentTracingProcessor()]);
  cleanup = () => {
    proxy.deregister(tracer);
    proxy.restoreActive(previous);
  };
});

afterEach(() => {
  setTraceProcessors([]);
  cleanup();
});

const attr = (span: ReadableSpan, key: string) => span.attributes[key];
const named = (name: string) => {
  const found = exporter.getFinishedSpans().find((s) => s.name === name);
  if (!found)
    throw new Error(
      `No span named ${name} in ${exporter.getFinishedSpans().map((s) => s.name)}`,
    );
  return found;
};
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

function weatherAgent(execute: (input: { city: string }) => Promise<string>) {
  return new Agent({
    name: "Forecaster",
    model: "gpt-test",
    tools: [
      tool({
        name: "get_weather",
        description: "Weather for a city",
        parameters: z.object({ city: z.string() }),
        execute,
      }),
    ],
  });
}

test("traces a run as root, agent, model and tool spans", async () => {
  fakeOpenAI([callWeather, reply]);
  const result = await run(
    weatherAgent(() => Promise.resolve("sunny")),
    "Weather in Paris?",
  );
  expect(result.finalOutput).toBe("Sunny in Paris.");
  await settle();

  const root = named("Agent workflow");
  const agent = named("invoke_agent Forecaster");
  const tool = named("execute_tool get_weather");
  const models = exporter
    .getFinishedSpans()
    .filter((s) => s.name === "generate_content");

  expect(attr(root, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("agent");
  expect(root.parentSpanContext).toBeUndefined();
  // Without a group, the run is its own conversation.
  const conversationIds = models.map((s) =>
    attr(s, AttributeKeys.GEN_AI_CONVERSATION_ID),
  );
  expect(conversationIds[0]).toMatch(/^trace_/);
  expect(new Set(conversationIds).size).toBe(1);
  expect(attr(root, AttributeKeys.JUDGMENT_OUTPUT)).toContain(
    "Sunny in Paris.",
  );
  expect(attr(root, AttributeKeys.JUDGMENT_INPUT)).toContain(
    "Weather in Paris?",
  );

  expect(attr(agent, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("agent");
  expect(attr(agent, AttributeKeys.JUDGMENT_INPUT)).toContain(
    "Weather in Paris?",
  );
  expect(attr(agent, AttributeKeys.JUDGMENT_OUTPUT)).toContain(
    "Sunny in Paris.",
  );
  expect(models).toHaveLength(2);
  const [first, second] = models.map((s) =>
    JSON.parse(
      attr(s, AttributeKeys.JUDGMENT_CONVERSATION_OBSERVATION) as string,
    ),
  );
  const prompt = {
    type: "message",
    role: "user",
    content: [{ type: "text", text: "Weather in Paris?" }],
  };
  const call = {
    type: "tool_call",
    call_id: "call_1",
    name: "get_weather",
    arguments: { city: "Paris" },
  };
  expect(first).toEqual({ model: "gpt-test", input: [prompt], output: [call] });
  expect(second.input).toEqual([
    prompt,
    call,
    {
      type: "tool_result",
      call_id: "call_1",
      output: [{ type: "text", text: "sunny" }],
    },
  ]);
  expect(second.output).toEqual([
    {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "Sunny in Paris." }],
    },
  ]);
  for (const model of models) {
    expect(attr(model, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("llm");
    expect(attr(model, AttributeKeys.JUDGMENT_LLM_MODEL_NAME)).toBe("gpt-test");
    expect(
      attr(model, AttributeKeys.JUDGMENT_USAGE_NON_CACHED_INPUT_TOKENS),
    ).toBe(60);
    expect(
      attr(model, AttributeKeys.JUDGMENT_USAGE_CACHE_READ_INPUT_TOKENS),
    ).toBe(40);
    expect(attr(model, AttributeKeys.JUDGMENT_USAGE_OUTPUT_TOKENS)).toBe(20);
  }

  expect(attr(tool, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("tool");
  expect(attr(tool, AttributeKeys.JUDGMENT_INPUT)).toContain("Paris");
  expect(attr(tool, AttributeKeys.JUDGMENT_OUTPUT)).toContain("sunny");
  expect(tool.status.code).not.toBe(SpanStatusCode.ERROR);

  // Everything is in one trace, under the root.
  const traceIds = new Set(
    exporter.getFinishedSpans().map((s) => s.spanContext().traceId),
  );
  expect(traceIds.size).toBe(1);
  expect(
    exporter
      .getFinishedSpans()
      .filter((s) => s !== root)
      .every((s) => parentOf(s) !== undefined),
  ).toBe(true);
});

test("marks a failed tool as an error", async () => {
  fakeOpenAI([callWeather, reply]);
  await run(
    weatherAgent(() => Promise.reject(new Error("weather service down"))),
    "Weather in Paris?",
  );
  await settle();

  const tool = named("execute_tool get_weather");
  expect(tool.status.code).toBe(SpanStatusCode.ERROR);
  // The SDK redacts tool error text unless the tool opts in.
  expect(tool.status.message).toContain("Tool execution failed");
  expect(named("Agent workflow").status.code).not.toBe(SpanStatusCode.ERROR);
});

test("nests under an observed span and uses the trace's group ID as session ID", async () => {
  fakeOpenAI([reply]);
  const agent = new Agent({ name: "Forecaster", model: "gpt-test" });
  const observed = BaseTracer.observe(() =>
    withTrace("Forecast", () => run(agent, "Hi"), { groupId: "conv_1" }),
  );
  await observed();
  await settle();

  const root = named("Forecast");
  const outer = exporter
    .getFinishedSpans()
    .find((s) => s.spanContext().spanId === parentOf(root));
  expect(outer).toBeDefined();
  expect(outer!.spanContext().traceId).toBe(root.spanContext().traceId);
  expect(attr(root, AttributeKeys.JUDGMENT_SESSION_ID)).toBe("conv_1");
  expect(
    attr(named("generate_content"), AttributeKeys.JUDGMENT_SESSION_ID),
  ).toBe("conv_1");
  expect(
    attr(named("generate_content"), AttributeKeys.GEN_AI_CONVERSATION_ID),
  ).toBe("conv_1");
});

test("nests spans created inside a tool under the tool's span", async () => {
  fakeOpenAI([callWeather, reply]);
  const fetchForecast = BaseTracer.observe(() => Promise.resolve("sunny"), {
    spanName: "fetch_forecast",
  });
  const lookup = BaseTracer.observe(() => fetchForecast(), {
    spanName: "lookup",
  });
  // The tool's span, not the observed caller's, must parent `lookup`.
  await BaseTracer.observe(() => run(weatherAgent(lookup), "Weather?"))();
  await settle();

  const tool = named("execute_tool get_weather");
  expect(parentOf(named("lookup"))).toBe(tool.spanContext().spanId);
  expect(parentOf(named("fetch_forecast"))).toBe(
    named("lookup").spanContext().spanId,
  );
});

test("tool spans still nest after another processor is created", async () => {
  fakeOpenAI([callWeather, reply]);
  judgmentTracingProcessor(); // created, never registered
  const lookup = BaseTracer.observe(() => Promise.resolve("sunny"), {
    spanName: "lookup",
  });
  await run(weatherAgent(lookup), "Weather?");
  await settle();

  expect(parentOf(named("lookup"))).toBe(
    named("execute_tool get_weather").spanContext().spanId,
  );
});

/**
 * Register a processor ahead of Judgment's that holds the start callbacks of
 * these span types until `release` is called and its promise awaited.
 */
function holdStarts(types: string[]) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const slow = {
    onTraceStart: () => Promise.resolve(),
    onTraceEnd: () => Promise.resolve(),
    onSpanEnd: () => Promise.resolve(),
    onSpanStart: (span: { spanData: { type: string } }) =>
      types.includes(span.spanData.type) ? held : Promise.resolve(),
    shutdown: () => Promise.resolve(),
    forceFlush: () => Promise.resolve(),
  };
  setTraceProcessors([slow as never, judgmentTracingProcessor()]);
  return () => {
    release();
    return held;
  };
}

test("tool spans nest even when a slower processor delays the span start", async () => {
  fakeOpenAI([callWeather, reply]);
  const release = holdStarts(["function"]);
  const started: string[] = [];
  const onStart = processor.onStart.bind(processor);
  processor.onStart = (span, ctx) => {
    started.push(span.name);
    onStart(span, ctx);
  };
  const lookup = BaseTracer.observe(() => Promise.resolve("sunny"), {
    spanName: "lookup",
  });
  await run(weatherAgent(lookup), "Weather?");
  await settle();
  // The tool's start arrives only after the tool and the trace have ended.
  await release();
  await settle();

  expect(parentOf(named("lookup"))).toBe(
    named("execute_tool get_weather").spanContext().spanId,
  );
  // It doesn't open the tool's span, or a root for it, a second time.
  expect(started.filter((n) => n === "execute_tool get_weather")).toHaveLength(
    1,
  );
  expect(started.filter((n) => n === "Agent workflow")).toHaveLength(1);
});

test("an SDK span opened inside a tool keeps the tool's session ID", async () => {
  fakeOpenAI([callWeather, reply]);
  const observeForecast = BaseTracer.observe(() => Promise.resolve("sunny"), {
    spanName: "fetch_forecast",
  });
  await run(
    weatherAgent(() => {
      BaseTracer.setSessionId("tool-session");
      return withCustomSpan(observeForecast, { data: { name: "forecast" } });
    }),
    "Weather?",
  );
  await settle();

  const custom = named("custom forecast");
  expect(parentOf(custom)).toBe(
    named("execute_tool get_weather").spanContext().spanId,
  );
  expect(attr(custom, AttributeKeys.JUDGMENT_SESSION_ID)).toBe("tool-session");
  expect(attr(named("fetch_forecast"), AttributeKeys.JUDGMENT_SESSION_ID)).toBe(
    "tool-session",
  );
});

test("records a span whose start arrives after its end", async () => {
  const release = holdStarts(["custom"]);
  await withTrace("Workflow", () =>
    withCustomSpan(() => Promise.resolve("done"), {
      data: { name: "fast_step" },
    }),
  );
  await release();
  await settle();

  expect(parentOf(named("custom fast_step"))).toBe(
    named("Workflow").spanContext().spanId,
  );
  expect(
    exporter.getFinishedSpans().filter((s) => s.name === "custom fast_step"),
  ).toHaveLength(1);
});

test("a span opened inside a tool whose start is delayed nests under the tool", async () => {
  fakeOpenAI([callWeather, reply]);
  const release = holdStarts(["function", "custom"]);
  const fetchForecast = BaseTracer.observe(() => Promise.resolve("sunny"), {
    spanName: "fetch_forecast",
  });
  await run(
    weatherAgent(() =>
      withCustomSpan(fetchForecast, { data: { name: "forecast" } }),
    ),
    "Weather?",
  );
  await release();
  await settle();

  const custom = named("custom forecast");
  expect(parentOf(custom)).toBe(
    named("execute_tool get_weather").spanContext().spanId,
  );
  expect(parentOf(named("fetch_forecast"))).toBe(custom.spanContext().spanId);
});

test("never throws into the SDK, even before Tracer.init", async () => {
  cleanup();
  fakeOpenAI([reply]);
  const result = await run(
    new Agent({ name: "Forecaster", model: "gpt-test" }),
    "Hi",
  );
  expect(result.finalOutput).toBe("Sunny in Paris.");
  cleanup = () => {};
});

test("names a handoff after both agents", async () => {
  fakeOpenAI([
    response("resp_1", [
      {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "transfer_to_booker",
        arguments: "{}",
        status: "completed",
      },
    ]),
    reply,
  ]);
  const booker = new Agent({ name: "booker", model: "gpt-test" });
  await run(
    new Agent({ name: "triage", model: "gpt-test", handoffs: [booker] }),
    "Book it",
  );
  await settle();

  expect(named("handoff triage -> booker")).toBeDefined();
  expect(named("invoke_agent booker")).toBeDefined();
});

test("records usage from Chat Completions models", async () => {
  setOpenAIAPI("chat_completions");
  try {
    fakeOpenAI([
      {
        id: "chatcmpl_1",
        object: "chat.completion",
        created: 0,
        model: "gpt-test",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Hi there." },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 40 },
        },
      },
    ]);
    await run(new Agent({ name: "Forecaster", model: "gpt-test" }), "Hi");
  } finally {
    setOpenAIAPI("responses");
  }
  await settle();

  const model = named("generate_content");
  expect(attr(model, AttributeKeys.JUDGMENT_LLM_MODEL_NAME)).toBe("gpt-test");
  expect(
    attr(model, AttributeKeys.JUDGMENT_USAGE_NON_CACHED_INPUT_TOKENS),
  ).toBe(60);
  expect(attr(model, AttributeKeys.JUDGMENT_USAGE_OUTPUT_TOKENS)).toBe(20);
  const observation = JSON.parse(
    attr(model, AttributeKeys.JUDGMENT_CONVERSATION_OBSERVATION) as string,
  );
  expect(observation).toEqual({
    model: "gpt-test",
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "text", text: "Hi" }],
      },
    ],
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Hi there." }],
      },
    ],
  });
});

test("marks the root as an error when the run fails", async () => {
  fakeOpenAI([callWeather, callWeather]);
  await expect(
    run(
      weatherAgent(() => Promise.resolve("sunny")),
      "Weather in Paris?",
      { maxTurns: 1 },
    ),
  ).rejects.toThrow();
  await settle();

  expect(named("Agent workflow").status.code).toBe(SpanStatusCode.ERROR);
});

test("marks the root as an error when a run without task spans fails", async () => {
  fakeOpenAI([callWeather, callWeather]);
  await expect(
    run(
      weatherAgent(() => Promise.resolve("sunny")),
      "Weather in Paris?",
      { maxTurns: 1, tracing: { includeTaskAndTurnSpans: false } },
    ),
  ).rejects.toThrow();
  await settle();

  expect(named("Agent workflow").status.code).toBe(SpanStatusCode.ERROR);
});

/** An SDK span, for driving the processor directly. */
function sdkSpan(
  spanId: string,
  parentId: string | null,
  spanData: { type: string; [key: string]: unknown },
  fields: { error?: { message: string } } = {},
) {
  return {
    traceId: "trace_1",
    spanId,
    parentId,
    spanData,
    startedAt: null,
    endedAt: null as string | null,
    error: fields.error ?? null,
  };
}

const sdkTrace = { traceId: "trace_1", name: "Workflow", groupId: null };

test("a nested run's failure doesn't fail the run that recovered from it", async () => {
  const p = judgmentTracingProcessor();
  const spans = [
    sdkSpan("task", null, { type: "task", name: "outer" }),
    sdkSpan("tool", "task", { type: "function", name: "ask_helper" }),
    sdkSpan(
      "inner",
      "tool",
      { type: "task", name: "inner" },
      { error: { message: "Error in agent run" } },
    ),
  ];
  await p.onTraceStart(sdkTrace);
  for (const span of spans) await p.onSpanStart(span);
  for (const span of spans.reverse()) await p.onSpanEnd(span);
  await p.onTraceEnd(sdkTrace);
  await settle();

  expect(named("task inner").status.code).toBe(SpanStatusCode.ERROR);
  expect(named("Workflow").status.code).not.toBe(SpanStatusCode.ERROR);
});

test("a span's end that arrives after its trace's still records its data", async () => {
  const p = judgmentTracingProcessor();
  const tool = sdkSpan("tool", null, {
    type: "function",
    name: "get_weather",
    input: "Paris",
    output: "sunny",
  });
  await p.onTraceStart(sdkTrace);
  await p.onSpanStart(tool);
  tool.endedAt = "2026-01-01T00:00:00.000Z";
  // Another processor held up the span's end callback.
  await p.onTraceEnd(sdkTrace);
  await p.onSpanEnd(tool);
  await settle();

  expect(
    attr(named("execute_tool get_weather"), AttributeKeys.JUDGMENT_OUTPUT),
  ).toContain("sunny");
});

test("the agent's instructions start the model call's conversation", async () => {
  fakeOpenAI([{ ...reply, instructions: "Answer in one line." }]);
  await run(
    new Agent({
      name: "Forecaster",
      model: "gpt-test",
      instructions: "Answer in one line.",
    }),
    "Hi",
  );
  await settle();

  const observation = JSON.parse(
    attr(
      named("generate_content"),
      AttributeKeys.JUDGMENT_CONVERSATION_OBSERVATION,
    ) as string,
  );
  expect(observation.input).toEqual([
    {
      type: "message",
      role: "system",
      content: [{ type: "text", text: "Answer in one line." }],
    },
    {
      type: "message",
      role: "user",
      content: [{ type: "text", text: "Hi" }],
    },
  ]);
});

test("the SDK's shutdown exports the run's spans", async () => {
  fakeOpenAI([reply]);
  await run(new Agent({ name: "Forecaster", model: "gpt-test" }), "Hi");
  expect(exporter.getFinishedSpans()).toHaveLength(0);
  await judgmentTracingProcessor().shutdown();

  expect(named("invoke_agent Forecaster")).toBeDefined();
});

test("a run a max-turns handler recovers isn't marked as failed", async () => {
  fakeOpenAI([callWeather, callWeather]);
  const result = await run(
    weatherAgent(() => Promise.resolve("sunny")),
    "Weather in Paris?",
    {
      maxTurns: 1,
      tracing: { includeTaskAndTurnSpans: false },
      errorHandlers: {
        maxTurns: () => ({ finalOutput: "Weather unavailable." }),
      },
    },
  );
  expect(result.finalOutput).toBe("Weather unavailable.");
  await settle();

  expect(named("Agent workflow").status.code).not.toBe(SpanStatusCode.ERROR);
});
