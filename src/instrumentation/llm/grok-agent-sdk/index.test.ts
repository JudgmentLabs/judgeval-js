import { afterEach, beforeEach, expect, test } from "bun:test";
import { SpanStatusCode } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import { AttributeKeys } from "../../../JudgmentAttributeKeys";
import { BaseTracer } from "../../../trace/BaseTracer";
import { JudgmentTracerProvider } from "../../../trace/JudgmentTracerProvider";
import { NoOpSpanExporter } from "../../../trace/exporters/NoOpSpanExporter";
import type { JudgmentSpanExporter } from "../../../trace/exporters/JudgmentSpanExporter";
import { JudgmentSpanProcessor } from "../../../trace/processors/JudgmentSpanProcessor";
import {
  traceGrokAgent,
  type GrokSessionEvent,
  type TraceGrokAgentOptions,
} from "./index";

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

let exporter: InMemorySpanExporter;
let processor: JudgmentSpanProcessor;
let cleanup: () => void;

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
  cleanup = () => {
    proxy.deregister(tracer);
    proxy.restoreActive(previous);
  };
});

afterEach(() => cleanup());

const SESSION = "ses_1";
let second = 0;

/** A session event in turn_1, one second after the previous one. */
function event(type: string, data: GrokSessionEvent["data"] = {}) {
  second += 1;
  return {
    type,
    sessionId: SESSION,
    turnId: "turn_1",
    at: new Date(Date.UTC(2026, 11, 8, 9, 0, second)).toISOString(),
    data,
  };
}

const usage = {
  inputTokens: 5000,
  outputTokens: 250,
  cacheReadTokens: 1600,
  cacheWriteTokens: 400,
};

/** The shape of a real turn: two tool steps (one tool fails), then the reply. */
function plannerTurn(): GrokSessionEvent[] {
  second = 0;
  return [
    { ...event("session.started", { text: undefined }), turnId: undefined },
    event("message.received", { text: "Plan a trip to Chicago" }),
    event("turn.started"),
    event("step.started"),
    event("message.completed", { text: "Looking up flights." }),
    event("actions.requested", {
      calls: [
        { callId: "c1", toolName: "search_flights", args: { to: "ORD" } },
        { callId: "c2", toolName: "get_weather", args: { city: "Chicago" } },
      ],
    }),
    event("action.result", {
      callId: "c1",
      toolName: "search_flights",
      output: '{"flight":"AA 2302"}',
      isError: false,
    }),
    event("action.result", {
      callId: "c2",
      toolName: "get_weather",
      output: "Weather service down",
      isError: true,
    }),
    event("model_call.completed", { usage }),
    event("step.completed"),
    event("step.started"),
    event("model_call.completed", { usage: { ...usage, outputTokens: 90 } }),
    event("step.completed"),
    event("message.completed", { text: "Booked AA 2302." }),
    event("turn.completed", { result: "Booked AA 2302." }),
    event("session.waiting"),
  ];
}

async function finished(): Promise<ReadableSpan[]> {
  await processor.forceFlush();
  return exporter.getFinishedSpans();
}

function run(
  events: GrokSessionEvent[],
  model?: TraceGrokAgentOptions["model"],
) {
  const handle = traceGrokAgent({ model });
  for (const e of events) handle(e, { agent: { name: "trip-planner" } });
  return finished();
}

const attr = (span: ReadableSpan, key: string) => span.attributes[key];
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;
const idOf = (span: ReadableSpan) => span.spanContext().spanId;
const seconds = (time: [number, number]) => time[0] % 60;

test("traces a turn as agent, model and tool spans", async () => {
  const spans = await run(plannerTurn(), "composer-2.5");
  const root = spans.find((s) => s.name === "invoke_agent trip-planner")!;
  const steps = spans.filter((s) => s.name === "generate_content");
  const flights = spans.find((s) => s.name === "execute_tool search_flights")!;
  const weather = spans.find((s) => s.name === "execute_tool get_weather")!;

  expect(spans).toHaveLength(5);
  expect(attr(root, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("agent");
  expect(root.parentSpanContext).toBeUndefined();
  expect(attr(root, AttributeKeys.JUDGMENT_INPUT)).toContain(
    "Plan a trip to Chicago",
  );
  expect(attr(root, AttributeKeys.JUDGMENT_OUTPUT)).toBe("Booked AA 2302.");
  expect(root.status.code).not.toBe(SpanStatusCode.ERROR);

  for (const span of [...steps, flights, weather]) {
    expect(parentOf(span)).toBe(idOf(root));
    expect(attr(span, AttributeKeys.JUDGMENT_SESSION_ID)).toBe(SESSION);
    expect(attr(span, AttributeKeys.GEN_AI_CONVERSATION_ID)).toBe(SESSION);
  }

  expect(steps).toHaveLength(2);
  const [first, last] = steps;
  expect(attr(first, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("llm");
  expect(attr(first, AttributeKeys.JUDGMENT_LLM_MODEL_NAME)).toBe(
    "composer-2.5",
  );
  expect(
    attr(first, AttributeKeys.JUDGMENT_USAGE_NON_CACHED_INPUT_TOKENS),
  ).toBe(3000);
  expect(
    attr(first, AttributeKeys.JUDGMENT_USAGE_CACHE_READ_INPUT_TOKENS),
  ).toBe(1600);
  expect(
    attr(first, AttributeKeys.JUDGMENT_USAGE_CACHE_CREATION_INPUT_TOKENS),
  ).toBe(400);
  expect(attr(first, AttributeKeys.JUDGMENT_USAGE_OUTPUT_TOKENS)).toBe(250);
  expect(attr(last, AttributeKeys.JUDGMENT_USAGE_OUTPUT_TOKENS)).toBe(90);
  // The first step ends when it asks for tools, not after they run.
  expect(seconds(first.endTime)).toBe(6);
  expect(attr(first, AttributeKeys.JUDGMENT_OUTPUT)).toBe(
    "Looking up flights.",
  );
  // The reply arrives after its step completes and still belongs to it.
  expect(attr(last, AttributeKeys.JUDGMENT_OUTPUT)).toBe("Booked AA 2302.");

  expect(attr(flights, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("tool");
  expect(attr(flights, AttributeKeys.JUDGMENT_INPUT)).toContain("ORD");
  expect(flights.status.code).not.toBe(SpanStatusCode.ERROR);
  expect(weather.status.code).toBe(SpanStatusCode.ERROR);
  expect(weather.status.message).toContain("Weather service down");
});

test("records the id of the SDK's model setting", async () => {
  const spans = await run(plannerTurn(), {
    id: "grok-4.7",
    params: [{ id: "reasoning", value: "high" }],
  });
  const [step] = spans.filter((s) => s.name === "generate_content");
  const observation = JSON.parse(
    attr(step, AttributeKeys.JUDGMENT_CONVERSATION_OBSERVATION) as string,
  );
  expect(attr(step, AttributeKeys.JUDGMENT_LLM_MODEL_NAME)).toBe("grok-4.7");
  expect(observation.model).toBe("grok-4.7");
});

test("records each model call's conversation for Conversation View", async () => {
  const spans = await run(plannerTurn(), "composer-2.5");
  const [first, last] = spans.filter((s) => s.name === "generate_content");
  const observation = (span: ReadableSpan) =>
    JSON.parse(
      attr(span, AttributeKeys.JUDGMENT_CONVERSATION_OBSERVATION) as string,
    );
  const prompt = {
    type: "message",
    role: "user",
    content: [{ type: "text", text: "Plan a trip to Chicago" }],
  };
  const lookingUp = {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "Looking up flights." }],
  };
  const calls = [
    {
      type: "tool_call",
      call_id: "c1",
      name: "search_flights",
      arguments: { to: "ORD" },
    },
    {
      type: "tool_call",
      call_id: "c2",
      name: "get_weather",
      arguments: { city: "Chicago" },
    },
  ];
  expect(observation(first)).toEqual({
    model: "composer-2.5",
    input: [prompt],
    output: [lookingUp, ...calls],
  });
  expect(observation(last).input).toEqual([
    prompt,
    lookingUp,
    ...calls,
    {
      type: "tool_result",
      call_id: "c1",
      output: [{ type: "text", text: '{"flight":"AA 2302"}' }],
    },
    {
      type: "tool_result",
      call_id: "c2",
      output: [{ type: "text", text: "Weather service down" }],
      error: { message: "Tool failed" },
    },
  ]);
  expect(observation(last).output).toEqual([
    {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "Booked AA 2302." }],
    },
  ]);
});

test("a tool result that arrives after the next step starts is in its input", async () => {
  // Local tools: the tool's completion starts the next step first.
  const spans = await run([
    event("message.received", { text: "Weather?" }),
    event("turn.started"),
    event("step.started"),
    event("actions.requested", {
      calls: [{ callId: "c1", toolName: "get_weather", args: {} }],
    }),
    event("step.started"),
    event("action.result", { callId: "c1", output: "sunny", isError: false }),
    event("message.completed", { text: "Sunny." }),
    event("turn.completed", { result: "Sunny." }),
  ]);

  const second = spans.filter((s) => s.name === "generate_content")[1];
  const { input } = JSON.parse(
    second.attributes[
      AttributeKeys.JUDGMENT_CONVERSATION_OBSERVATION
    ] as string,
  );
  expect(input.at(-1)).toEqual({
    type: "tool_result",
    call_id: "c1",
    output: [{ type: "text", text: "sunny" }],
  });
});

test("a tool that returns within the same millisecond still has a duration", async () => {
  second = 0;
  const started = event("actions.requested", {
    calls: [{ callId: "c1", toolName: "find_office" }],
  });
  const spans = await run([
    event("turn.started"),
    event("step.started"),
    started,
    {
      ...event("action.result", { callId: "c1", output: "ok" }),
      at: started.at,
    },
    event("turn.completed"),
  ]);
  const tool = spans.find((s) => s.name === "execute_tool find_office")!;
  const nanos = (t: [number, number]) => t[0] * 1e9 + t[1];
  expect(nanos(tool.endTime)).toBeGreaterThan(nanos(tool.startTime));
});

test("nests a subagent's tool calls under the tool call that started it", async () => {
  second = 0;
  const spans = await run([
    event("turn.started"),
    event("step.started"),
    event("actions.requested", {
      calls: [{ callId: "task1", toolName: "task" }],
    }),
    event("actions.requested", {
      parentCallId: "task1",
      calls: [{ callId: "sub1", toolName: "read", parentCallId: "task1" }],
    }),
    event("action.result", { callId: "sub1", isError: false }),
    event("action.result", { callId: "task1", isError: false }),
    event("turn.completed"),
  ]);
  const task = spans.find((s) => s.name === "execute_tool task")!;
  const read = spans.find((s) => s.name === "execute_tool read")!;
  expect(parentOf(read)).toBe(idOf(task));
});

test("fails the turn and its unfinished tools when the turn fails", async () => {
  second = 0;
  const spans = await run([
    event("turn.started"),
    event("step.started"),
    event("actions.requested", {
      calls: [{ callId: "c1", toolName: "search_flights" }],
    }),
    event("turn.failed", { message: "Model unavailable", status: "error" }),
  ]);
  const root = spans.find((s) => s.name.startsWith("invoke_agent"))!;
  const tool = spans.find((s) => s.name === "execute_tool search_flights")!;
  expect(spans).toHaveLength(3);
  expect(root.status.code).toBe(SpanStatusCode.ERROR);
  expect(root.status.message).toContain("Model unavailable");
  expect(tool.status.code).toBe(SpanStatusCode.ERROR);
});

test("adds a steered follow-up to the running turn, not the next one", async () => {
  second = 0;
  const spans = await run([
    event("message.received", { text: "Plan a trip" }),
    event("turn.started"),
    event("message.received", { text: "Make it Chicago" }),
    event("turn.completed", { result: "Done." }),
    { ...event("message.received", { text: "Thanks" }), turnId: "turn_2" },
    { ...event("turn.started"), turnId: "turn_2" },
    { ...event("turn.completed"), turnId: "turn_2" },
  ]);
  const [first, next] = spans.filter((s) => s.name.startsWith("invoke_agent"));
  expect(JSON.parse(String(attr(first, AttributeKeys.JUDGMENT_INPUT)))).toEqual(
    ["Plan a trip", "Make it Chicago"],
  );
  expect(JSON.parse(String(attr(next, AttributeKeys.JUDGMENT_INPUT)))).toEqual([
    "Thanks",
  ]);
});

test("a cancelled turn isn't an error", async () => {
  second = 0;
  const spans = await run([
    event("turn.started"),
    event("step.started"),
    event("actions.requested", {
      calls: [{ callId: "c1", toolName: "search_flights" }],
    }),
    event("turn.failed", { message: "turn interrupted", status: "cancelled" }),
  ]);
  const root = spans.find((s) => s.name.startsWith("invoke_agent"))!;
  const tool = spans.find((s) => s.name === "execute_tool search_flights")!;
  expect(root.status.code).not.toBe(SpanStatusCode.ERROR);
  expect(attr(root, "grok_agent_sdk.turn_status")).toBe("cancelled");
  expect(tool.status.code).not.toBe(SpanStatusCode.ERROR);
});

test("keeps concurrent sessions apart", async () => {
  const handle = traceGrokAgent();
  const a = plannerTurn();
  const b = plannerTurn().map((e) => ({ ...e, sessionId: "ses_2" }));
  for (let i = 0; i < a.length; i++) {
    handle(a[i]);
    handle(b[i]);
  }
  const roots = (await finished()).filter((s) => s.name === "invoke_agent");
  expect(roots).toHaveLength(2);
  expect(new Set(roots.map((r) => r.spanContext().traceId)).size).toBe(2);
});

test("flushes each finished turn", async () => {
  const handle = traceGrokAgent();
  second = 0;
  expect(handle(event("turn.started"))).toBeUndefined();
  await handle(event("turn.completed"));
  // Exported without the test's own flush.
  expect(exporter.getFinishedSpans()).toHaveLength(1);
});

test("never throws into the agent server", () => {
  const handle = traceGrokAgent();
  expect(() =>
    handle({ type: "turn.started" } as unknown as GrokSessionEvent),
  ).not.toThrow();
});

test("accepts the SDK's hook handler type", () => {
  // The SDK's events carry data shapes the handler doesn't read, declared as
  // interfaces without index signatures. `bun run check` fails if they no
  // longer fit.
  interface StartedData {
    channelId: string;
  }
  interface Envelope {
    index: number;
    sessionId: string;
    turnId?: string;
    at: string;
  }
  type SdkEvent = Envelope &
    (
      | { type: "session.started"; data: StartedData }
      | { type: "turn.completed"; data: { result?: string } }
    );
  const handler: (
    event: SdkEvent,
    ctx: { agent: { name: string } },
  ) => unknown = traceGrokAgent();
  expect(handler).toBeFunction();
});
