import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { query } from "@anthropic-ai/claude-agent-sdk";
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
import { wrapClaudeAgentQuery } from "./index";
import type { AgentMessage } from "./query";

// Compile-time check: the real `query` is accepted and keeps its type.
export function typed(real: typeof query): typeof query {
  return wrapClaudeAgentQuery(real);
}

const SESSION_ID = "c0ffee00-0000-4000-8000-000000000001";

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

afterEach(() => {
  cleanup();
});

/**
 * Shaped like the SDK's `Query`: `next()` lives on the class, but
 * `[Symbol.asyncIterator]()` hands `for await` an inner generator.
 */
class FakeQuery {
  returned = false;
  interrupted = false;
  private readonly inner: AsyncGenerator<AgentMessage, void>;

  constructor(messages: AsyncIterable<AgentMessage>) {
    this.inner = (async function* () {
      yield* messages;
    })();
  }

  next(): Promise<IteratorResult<AgentMessage, void>> {
    return this.inner.next();
  }

  return(): Promise<IteratorResult<AgentMessage, void>> {
    this.returned = true;
    return this.inner.return();
  }

  throw(err: unknown): Promise<IteratorResult<AgentMessage, void>> {
    return this.inner.throw(err);
  }

  [Symbol.asyncIterator](): AsyncGenerator<AgentMessage, void> {
    return this.inner;
  }

  interrupt(): Promise<void> {
    this.interrupted = true;
    return Promise.resolve();
  }

  close(): void {}
}

type Prompt = string | AsyncIterable<{ message: { content: string } }>;

type Options = { includePartialMessages?: boolean };
let lastOptions: Options | undefined;

/** A `query` that replies to each prompt with the next scripted turn. */
function fakeQuery(...turns: AgentMessage[][]) {
  return (params: { prompt: Prompt; options?: Options }): FakeQuery => {
    const { prompt } = params;
    lastOptions = params.options;
    return new FakeQuery(
      (async function* () {
        yield { type: "system", subtype: "init", session_id: SESSION_ID };
        if (typeof prompt === "string") {
          yield* turns[0];
          return;
        }
        let i = 0;
        for await (const _ of prompt) yield* turns[i++];
      })(),
    );
  };
}

function usage(input: number, output: number) {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: 5,
    cache_creation_input_tokens: 0,
  };
}

function assistant(
  id: string,
  block: object,
  parent: string | null = null,
  tokens = usage(100, 20),
): AgentMessage {
  return {
    type: "assistant",
    session_id: SESSION_ID,
    parent_tool_use_id: parent,
    message: {
      id,
      model: "claude-sonnet-5-5",
      content: [block as never],
      usage: tokens,
    },
  };
}

function toolResult(
  toolUseId: string,
  content: string,
  parent: string | null = null,
  isError = false,
): AgentMessage {
  return {
    type: "user",
    session_id: SESSION_ID,
    parent_tool_use_id: parent,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: toolUseId,
          content,
          is_error: isError,
        },
      ],
    },
  };
}

function result(text: string, fields: Partial<AgentMessage> = {}) {
  return {
    type: "result",
    subtype: "success",
    session_id: SESSION_ID,
    is_error: false,
    result: text,
    num_turns: 2,
    duration_ms: 1234,
    total_cost_usd: 0.0123,
    stop_reason: "end_turn",
    ...fields,
  } satisfies AgentMessage;
}

/** The agent runs a tool, then answers. */
const toolTurn: AgentMessage[] = [
  assistant("msg_1", { type: "text", text: "Let me check." }),
  assistant("msg_1", {
    type: "tool_use",
    id: "tool_1",
    name: "Bash",
    input: { command: "echo 4" },
  }),
  toolResult("tool_1", "4"),
  assistant("msg_2", { type: "text", text: "It is 4." }, null, usage(150, 10)),
  result("It is 4."),
];

/** Iterate to the end, then export the finished spans. */
async function drain(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const received: unknown[] = [];
  try {
    for await (const message of iterable) received.push(message);
  } finally {
    await processor.forceFlush();
  }
  return received;
}

function streamEvent(event: object, parent: string | null = null) {
  return {
    type: "stream_event",
    session_id: SESSION_ID,
    parent_tool_use_id: parent,
    event,
  } as AgentMessage;
}

const spans = () => exporter.getFinishedSpans();
const named = (name: string) => spans().filter((s) => s.name === name);
const attr = (span: ReadableSpan, key: string) => span.attributes[key];
const json = (span: ReadableSpan, key: string): unknown =>
  JSON.parse(String(span.attributes[key]));
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

describe("wrapClaudeAgentQuery", () => {
  test("a turn is an invoke_agent span with model responses and tool calls", async () => {
    const query = wrapClaudeAgentQuery(fakeQuery(toolTurn));
    await drain(query({ prompt: "What is 2+2?" }));

    expect(
      spans()
        .map((s) => s.name)
        .sort(),
    ).toEqual([
      "execute_tool Bash",
      "generate_content",
      "generate_content",
      "invoke_agent",
    ]);
    const [agent] = named("invoke_agent");
    const [first, second] = named("generate_content");
    const [tool] = named("execute_tool Bash");

    expect(attr(agent, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("agent");
    expect(json(agent, AttributeKeys.JUDGMENT_INPUT)).toEqual([
      { role: "user", content: "What is 2+2?" },
    ]);
    expect(attr(agent, AttributeKeys.JUDGMENT_OUTPUT)).toBe("It is 4.");
    expect(attr(agent, "claude_agent_sdk.num_turns")).toBe(2);
    expect(attr(agent, "claude_agent_sdk.total_cost_usd")).toBe(0.0123);
    expect(attr(agent, "claude_agent_sdk.result_subtype")).toBe("success");
    expect(agent.status.code).not.toBe(SpanStatusCode.ERROR);

    // The SDK streams one message per content block; they make one response.
    expect(attr(first, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("llm");
    expect(attr(first, AttributeKeys.JUDGMENT_LLM_MODEL_NAME)).toBe(
      "claude-sonnet-5-5",
    );
    expect(attr(first, AttributeKeys.JUDGMENT_LLM_PROVIDER)).toBe("anthropic");
    expect(
      attr(first, AttributeKeys.JUDGMENT_USAGE_NON_CACHED_INPUT_TOKENS),
    ).toBe(100);
    expect(attr(first, AttributeKeys.JUDGMENT_USAGE_OUTPUT_TOKENS)).toBe(20);
    expect(
      attr(first, AttributeKeys.JUDGMENT_USAGE_CACHE_READ_INPUT_TOKENS),
    ).toBe(5);
    expect(json(first, AttributeKeys.JUDGMENT_OUTPUT)).toEqual([
      { role: "assistant", content: "Let me check." },
      {
        role: "assistant",
        tool_calls: [
          { id: "tool_1", name: "Bash", input: { command: "echo 4" } },
        ],
      },
    ]);
    expect(json(second, AttributeKeys.JUDGMENT_INPUT)).toEqual([
      { role: "user", content: "What is 2+2?" },
      { role: "assistant", content: "Let me check." },
      {
        role: "assistant",
        tool_calls: [
          { id: "tool_1", name: "Bash", input: { command: "echo 4" } },
        ],
      },
      { role: "tool", tool_call_id: "tool_1", content: "4" },
    ]);
    expect(attr(second, AttributeKeys.JUDGMENT_USAGE_OUTPUT_TOKENS)).toBe(10);

    expect(attr(tool, AttributeKeys.JUDGMENT_SPAN_KIND)).toBe("tool");
    expect(json(tool, AttributeKeys.JUDGMENT_INPUT)).toEqual({
      command: "echo 4",
    });
    expect(attr(tool, AttributeKeys.JUDGMENT_OUTPUT)).toBe("4");

    const agentId = agent.spanContext().spanId;
    for (const span of [first, second, tool]) {
      expect(parentOf(span)).toBe(agentId);
      expect(span.spanContext().traceId).toBe(agent.spanContext().traceId);
    }
    for (const span of spans()) {
      expect(attr(span, AttributeKeys.JUDGMENT_SESSION_ID)).toBe(SESSION_ID);
    }
  });

  test("a subagent's spans nest under the tool call that started it", async () => {
    const query = wrapClaudeAgentQuery(
      fakeQuery([
        assistant("msg_1", {
          type: "tool_use",
          id: "task_1",
          name: "Agent",
          input: { prompt: "Count the files" },
        }),
        assistant(
          "sub_1",
          {
            type: "tool_use",
            id: "tool_2",
            name: "Bash",
            input: { command: "ls | wc -l" },
          },
          "task_1",
        ),
        toolResult("tool_2", "3", "task_1"),
        assistant("sub_2", { type: "text", text: "3 files" }, "task_1"),
        toolResult("task_1", "3 files"),
        assistant("msg_2", { type: "text", text: "There are 3 files." }),
        result("There are 3 files."),
      ]),
    );
    await drain(query({ prompt: "How many files?" }));

    const [agent] = named("invoke_agent");
    const [task] = named("execute_tool Agent");
    const [bash] = named("execute_tool Bash");
    const responses = named("generate_content");
    expect(responses).toHaveLength(4);

    const taskId = task.spanContext().spanId;
    expect(parentOf(task)).toBe(agent.spanContext().spanId);
    expect(parentOf(bash)).toBe(taskId);
    const subResponses = responses.filter((s) => parentOf(s) === taskId);
    expect(subResponses).toHaveLength(2);
    for (const span of responses) {
      expect(attr(span, AttributeKeys.GEN_AI_CONVERSATION_ID)).toBe(
        subResponses.includes(span) ? `${SESSION_ID}:task_1` : SESSION_ID,
      );
    }
    // Conversation View gets the same history in its own format.
    expect(
      JSON.parse(
        attr(
          subResponses[1],
          AttributeKeys.JUDGMENT_CONVERSATION_OBSERVATION,
        ) as string,
      ),
    ).toEqual({
      model: "claude-sonnet-5-5",
      input: [
        {
          type: "tool_call",
          call_id: "tool_2",
          name: "Bash",
          arguments: { command: "ls | wc -l" },
        },
        {
          type: "tool_result",
          call_id: "tool_2",
          output: [{ type: "text", text: "3" }],
        },
      ],
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "3 files" }],
        },
      ],
    });
    // The subagent's model input is its own conversation, not the parent's.
    expect(json(subResponses[1], AttributeKeys.JUDGMENT_INPUT)).toEqual([
      {
        role: "assistant",
        tool_calls: [
          { id: "tool_2", name: "Bash", input: { command: "ls | wc -l" } },
        ],
      },
      { role: "tool", tool_call_id: "tool_2", content: "3" },
    ]);
    expect(attr(task, AttributeKeys.JUDGMENT_OUTPUT)).toBe("3 files");
    expect(attr(agent, AttributeKeys.JUDGMENT_OUTPUT)).toBe(
      "There are 3 files.",
    );
  });

  test("a background subagent ends its tool call when its task finishes", async () => {
    const launched = {
      ...toolResult("task_1", "Async agent launched"),
      tool_use_result: { status: "async_launched", agentId: "agent_1" },
    };
    const notification = (status: string, summary: string) =>
      ({
        type: "system",
        subtype: "task_notification",
        session_id: SESSION_ID,
        tool_use_id: "task_1",
        status,
        summary,
      }) satisfies AgentMessage;
    const turn = (status: string, summary: string) => [
      assistant("msg_1", {
        type: "tool_use",
        id: "task_1",
        name: "Agent",
        input: { prompt: "Count the files" },
      }),
      launched,
      assistant("msg_2", { type: "text", text: "Started." }),
      result("Started."),
      // The subagent keeps working after the turn's result.
      assistant(
        "sub_1",
        {
          type: "tool_use",
          id: "tool_2",
          name: "Bash",
          input: { command: "ls | wc -l" },
        },
        "task_1",
      ),
      toolResult("tool_2", "3", "task_1"),
      notification(status, summary),
    ];

    await drain(
      wrapClaudeAgentQuery(fakeQuery(turn("completed", "3 files")))({
        prompt: "How many files?",
      }),
    );

    const [agent, ...extra] = named("invoke_agent");
    expect(extra).toHaveLength(0);
    const [task] = named("execute_tool Agent");
    const [bash] = named("execute_tool Bash");
    expect(parentOf(task)).toBe(agent.spanContext().spanId);
    expect(parentOf(bash)).toBe(task.spanContext().spanId);
    expect(bash.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(attr(task, AttributeKeys.JUDGMENT_OUTPUT)).toBe("3 files");
    expect(task.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(
      named("generate_content").filter(
        (s) => parentOf(s) === task.spanContext().spanId,
      ),
    ).toHaveLength(1);

    exporter.reset();
    await drain(
      wrapClaudeAgentQuery(fakeQuery(turn("failed", "Ran out of turns")))({
        prompt: "How many files?",
      }),
    );
    const [failed] = named("execute_tool Agent");
    expect(failed.status.code).toBe(SpanStatusCode.ERROR);
    expect(failed.status.message).toContain("Ran out of turns");
  });

  test("token usage comes from each response's final streaming event", async () => {
    const turn = [
      streamEvent({ type: "message_start", message: { id: "msg_1" } }),
      assistant("msg_1", { type: "text", text: "Hello" }, null, usage(9, 1)),
      // The final usage can leave input tokens out as null.
      streamEvent({
        type: "message_delta",
        usage: { ...usage(9, 42), input_tokens: null },
      }),
      result("Hello"),
    ];

    const received = await drain(
      wrapClaudeAgentQuery(fakeQuery(turn))({ prompt: "Hi" }),
    );

    expect(lastOptions?.includePartialMessages).toBe(true);
    // The caller didn't ask for streaming events, so it doesn't see them.
    expect(received.map((m) => (m as AgentMessage).type)).toEqual([
      "system",
      "assistant",
      "result",
    ]);
    const [response] = named("generate_content");
    expect(attr(response, AttributeKeys.JUDGMENT_USAGE_OUTPUT_TOKENS)).toBe(42);
    expect(
      attr(response, AttributeKeys.JUDGMENT_USAGE_NON_CACHED_INPUT_TOKENS),
    ).toBe(9);

    const passed = await drain(
      wrapClaudeAgentQuery(fakeQuery(turn))({
        prompt: "Hi",
        options: { includePartialMessages: true },
      }),
    );
    expect(
      passed.filter((m) => (m as AgentMessage).type === "stream_event"),
    ).toHaveLength(2);
  });

  test("a failed query marks the turn and its unanswered tool calls", async () => {
    const query = wrapClaudeAgentQuery(
      fakeQuery([
        assistant("msg_1", {
          type: "tool_use",
          id: "tool_1",
          name: "Bash",
          input: { command: "sleep 999" },
        }),
        {
          ...result(""),
          subtype: "error_max_turns",
          is_error: true,
          errors: ["Reached maximum number of turns (1)"],
        },
      ]),
    );
    await drain(query({ prompt: "Wait forever" }));

    const [agent] = named("invoke_agent");
    const [tool] = named("execute_tool Bash");
    expect(agent.status.code).toBe(SpanStatusCode.ERROR);
    expect(agent.status.message).toContain("Reached maximum number of turns");
    expect(attr(agent, "claude_agent_sdk.result_subtype")).toBe(
      "error_max_turns",
    );
    // The tool never answered because the turn failed.
    expect(tool.status.code).toBe(SpanStatusCode.ERROR);
    expect(tool.status.message).toContain("Reached maximum number of turns");
  });

  test("a failed tool call is an error span", async () => {
    const query = wrapClaudeAgentQuery(
      fakeQuery([
        assistant("msg_1", {
          type: "tool_use",
          id: "tool_1",
          name: "Read",
          input: { file_path: "/missing" },
        }),
        toolResult("tool_1", "File does not exist.", null, true),
        assistant("msg_2", { type: "text", text: "It's missing." }),
        result("It's missing."),
      ]),
    );
    await drain(query({ prompt: "Read /missing" }));

    const [tool] = named("execute_tool Read");
    expect(tool.status.code).toBe(SpanStatusCode.ERROR);
    expect(tool.status.message).toContain("File does not exist.");
    expect(named("invoke_agent")[0].status.code).not.toBe(SpanStatusCode.ERROR);
  });

  test("a streamed prompt makes one span per turn, sharing the conversation", async () => {
    const query = wrapClaudeAgentQuery(
      fakeQuery(
        [assistant("msg_1", { type: "text", text: "Hi!" }), result("Hi!")],
        [assistant("msg_2", { type: "text", text: "Bye!" }), result("Bye!")],
      ),
    );
    async function* prompt() {
      yield { message: { content: "Hello" } };
      yield { message: { content: "Goodbye" } };
    }
    await drain(query({ prompt: prompt() }));

    const turns = named("invoke_agent");
    expect(turns).toHaveLength(2);
    expect(json(turns[0], AttributeKeys.JUDGMENT_INPUT)).toEqual([
      { role: "user", content: "Hello" },
    ]);
    expect(json(turns[1], AttributeKeys.JUDGMENT_INPUT)).toEqual([
      { role: "user", content: "Goodbye" },
    ]);
    expect(attr(turns[1], AttributeKeys.JUDGMENT_OUTPUT)).toBe("Bye!");
    const second = named("generate_content")[1];
    expect(json(second, AttributeKeys.JUDGMENT_INPUT)).toEqual([
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi!" },
      { role: "user", content: "Goodbye" },
    ]);
  });

  test("a streamed prompt read ahead still gives each turn its own prompt", async () => {
    // The SDK reads queued prompts before the first turn ends.
    const query = wrapClaudeAgentQuery(
      (params: { prompt: Prompt }) =>
        new FakeQuery(
          (async function* () {
            for await (const _ of params.prompt as AsyncIterable<unknown>);
            yield assistant("msg_1", { type: "text", text: "ONE" });
            yield result("ONE");
            yield assistant("msg_2", { type: "text", text: "TWO" });
            yield result("TWO");
          })(),
        ),
    );
    async function* prompt() {
      yield { message: { content: "Say ONE" } };
      yield { message: { content: "Say TWO" } };
    }
    await drain(query({ prompt: prompt() }));

    const [first, second] = named("invoke_agent");
    expect(json(first, AttributeKeys.JUDGMENT_INPUT)).toEqual([
      { role: "user", content: "Say ONE" },
    ]);
    expect(json(second, AttributeKeys.JUDGMENT_INPUT)).toEqual([
      { role: "user", content: "Say TWO" },
    ]);
  });

  test("prompts the SDK merges into one turn are all that turn's input", async () => {
    const query = wrapClaudeAgentQuery(
      (params: { prompt: Prompt }) =>
        new FakeQuery(
          (async function* () {
            const uuids: string[] = [];
            for await (const sent of params.prompt as AsyncIterable<{
              uuid: string;
            }>) {
              uuids.push(sent.uuid);
            }
            yield {
              ...assistant("msg_1", { type: "text", text: "ONE TWO" }),
              user_message_uuids: uuids,
            };
            yield result("ONE TWO");
          })(),
        ),
    );
    async function* prompt() {
      yield { message: { content: "Say ONE" } };
      yield { message: { content: "Say TWO" } };
    }
    await drain(query({ prompt: prompt() }));

    const turns = named("invoke_agent");
    expect(turns).toHaveLength(1);
    expect(json(turns[0], AttributeKeys.JUDGMENT_INPUT)).toEqual([
      { role: "user", content: "Say ONE" },
      { role: "user", content: "Say TWO" },
    ]);
  });

  test("images in prompts and tool results reach the conversation", async () => {
    const small = { type: "base64", media_type: "image/png", data: "iVBORw0K" };
    const big = {
      type: "base64",
      media_type: "image/jpeg",
      data: "A".repeat(2 * 1024 * 1024),
    };
    const query = wrapClaudeAgentQuery(
      fakeQuery([
        assistant("msg_1", {
          type: "tool_use",
          id: "tool_1",
          name: "Screenshot",
          input: {},
        }),
        {
          type: "user",
          session_id: SESSION_ID,
          parent_tool_use_id: null,
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool_1",
                content: [{ type: "image", source: big }],
              },
            ],
          },
        },
        assistant("msg_2", { type: "text", text: "Two charts." }),
        result("Two charts."),
      ]),
    );
    async function* prompt() {
      yield {
        message: {
          content: [
            { type: "text", text: "Compare this" },
            { type: "image", source: small },
            { type: "text", text: "with this" },
            {
              type: "image",
              source: { type: "url", url: "https://x.test/a.png" },
            },
          ],
        },
      };
    }
    await drain(query({ prompt: prompt() as never }));

    const second = named("generate_content")[1];
    const { input } = json(
      second,
      AttributeKeys.JUDGMENT_CONVERSATION_OBSERVATION,
    ) as { input: unknown[] };
    expect(input[0]).toEqual({
      type: "message",
      role: "user",
      content: [
        { type: "text", text: "Compare this" },
        {
          type: "image",
          source: { type: "base64", data: "iVBORw0K" },
          media_type: "image/png",
        },
        { type: "text", text: "with this" },
        { type: "image", source: { type: "url", url: "https://x.test/a.png" } },
      ],
    });
    expect(input[2]).toEqual({
      type: "tool_result",
      call_id: "tool_1",
      output: [{ type: "text", text: "[image/jpeg, 1.5 MiB, not recorded]" }],
    });
    // The span's own input stays text.
    expect(String(attr(second, AttributeKeys.JUDGMENT_INPUT))).not.toContain(
      "iVBORw0K",
    );
  });

  test("a streamed prompt still reaches the SDK without Web Crypto", async () => {
    const crypto = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      configurable: true,
    });
    try {
      const query = wrapClaudeAgentQuery(
        fakeQuery([
          assistant("msg_1", { type: "text", text: "Hi!" }),
          result("Hi!"),
        ]),
      );
      async function* prompt() {
        yield { message: { content: "Hello" } };
      }
      await drain(query({ prompt: prompt() }));
    } finally {
      Object.defineProperty(globalThis, "crypto", crypto);
    }

    expect(
      json(named("invoke_agent")[0], AttributeKeys.JUDGMENT_INPUT),
    ).toEqual([{ role: "user", content: "Hello" }]);
  });

  test("a structured result is the turn's output", async () => {
    const query = wrapClaudeAgentQuery(
      fakeQuery([
        assistant("msg_1", { type: "text", text: '{"answer":4}' }),
        result('{"answer":4}', { structured_output: { answer: 4 } }),
      ]),
    );
    await drain(query({ prompt: "What is 2+2?" }));

    expect(
      json(named("invoke_agent")[0], AttributeKeys.JUDGMENT_OUTPUT),
    ).toEqual({ answer: 4 });
  });

  test("close() ends the open spans", async () => {
    const query = wrapClaudeAgentQuery(fakeQuery(toolTurn));
    const q = query({ prompt: "What is 2+2?" });
    await q.next();
    await q.next();
    q.close();
    await processor.forceFlush();

    expect(named("invoke_agent")).toHaveLength(1);
    expect(named("generate_content")).toHaveLength(1);
  });

  test("messages buffered after close() don't start another turn", async () => {
    const query = wrapClaudeAgentQuery(fakeQuery(toolTurn));
    const q = query({ prompt: "What is 2+2?" });
    await q.next();
    await q.next();
    q.close();
    while (!(await q.next()).done);
    await processor.forceFlush();

    expect(named("invoke_agent")).toHaveLength(1);
  });

  test("breaking out early ends the spans and still closes the query", async () => {
    const real = fakeQuery(toolTurn);
    let made: FakeQuery | undefined;
    const query = wrapClaudeAgentQuery(
      (params: Parameters<typeof real>[0]) => (made = real(params)),
    );

    const q = query({ prompt: "What is 2+2?" });
    for await (const message of q) {
      if ((message as AgentMessage).type === "assistant") break;
    }
    await processor.forceFlush();

    expect(named("invoke_agent")).toHaveLength(1);
    expect(named("generate_content")).toHaveLength(1);
    // `for await` closes the inner generator, as it does without the wrapper.
    expect(made?.returned).toBe(false);
  });

  test("direct next() calls are traced and the Query keeps its methods", async () => {
    const query = wrapClaudeAgentQuery(fakeQuery(toolTurn));
    const q = query({ prompt: "What is 2+2?" });

    await q.interrupt();
    expect(q.interrupted).toBe(true);
    while (!(await q.next()).done);
    await processor.forceFlush();

    expect(named("invoke_agent")).toHaveLength(1);
    expect(named("execute_tool Bash")).toHaveLength(1);
    expect(attr(named("invoke_agent")[0], AttributeKeys.JUDGMENT_OUTPUT)).toBe(
      "It is 4.",
    );
  });

  test("a session ID set on the trace wins over the Agent SDK one", async () => {
    const query = wrapClaudeAgentQuery(fakeQuery(toolTurn));
    // The query joins the trace that's active when it's created.
    const q = BaseTracer.span("app", () => {
      BaseTracer.setSessionId("app-session");
      return query({ prompt: "What is 2+2?" });
    });
    await drain(q);

    // ("app" is also exported as a partial snapshot taken at its start.)
    for (const span of spans().filter((s) => s.name !== "app")) {
      expect(attr(span, AttributeKeys.JUDGMENT_SESSION_ID)).toBe("app-session");
    }
    expect(parentOf(named("invoke_agent")[0])).toBe(
      named("app")[0].spanContext().spanId,
    );
  });

  test("an iteration error ends the turn as an error", async () => {
    const query = wrapClaudeAgentQuery(
      (_params: { prompt: Prompt }) =>
        new FakeQuery(
          (async function* () {
            yield assistant("msg_1", { type: "text", text: "Working…" });
            throw new Error("CLI exited with code 1");
          })(),
        ),
    );
    await expect(drain(query({ prompt: "Go" }))).rejects.toThrow(
      "CLI exited with code 1",
    );

    const [agent] = named("invoke_agent");
    expect(agent.status.code).toBe(SpanStatusCode.ERROR);
    expect(agent.status.message).toContain("CLI exited with code 1");
    expect(named("generate_content")).toHaveLength(1);
  });
});
