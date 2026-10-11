import { trace, type Context, type Span } from "@opentelemetry/api";
import { AttributeKeys } from "../../../JudgmentAttributeKeys";
import { BaseTracer } from "../../../trace/BaseTracer";
import { getBaggage } from "../../../trace/baggage";
import { getTraceRuntime } from "../../../trace/runtime";
import { dontThrow } from "../../../utils/dont-throw";

/*
 * Structural types for the parts of `@anthropic-ai/claude-agent-sdk` messages
 * we read. Kept local so judgeval's public types don't depend on the SDK, and
 * so new SDK fields or message types never break the wrapper.
 */

export type Content = string | Block[];

interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: Content;
  is_error?: boolean | null;
}

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export interface AgentMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  parent_tool_use_id?: string | null;
  isReplay?: boolean;
  message?: {
    id?: string;
    model?: string;
    content?: Content;
    usage?: Usage;
  };
  /** A `stream_event`'s raw Messages API event. */
  event?: { type: string; message?: { id?: string }; usage?: Usage };
  error?: unknown;
  result?: string;
  is_error?: boolean;
  errors?: string[];
  num_turns?: number;
  total_cost_usd?: number;
  duration_ms?: number;
  stop_reason?: string | null;
}

interface Message {
  role: "user" | "assistant" | "tool";
  content?: string;
  tool_call_id?: string;
  tool_calls?: { id: string; name: string; input: unknown }[];
}

function textOf(content: Content | undefined): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((block) => block.text ?? "").join("");
}

function blocksOf(content: Content | undefined): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content ?? [];
}

/** One model response: the SDK streams it as one message per content block, all sharing an id. */
interface Request {
  id: string | undefined;
  span: Span;
  input: Message[];
  output: Message[];
  model?: string;
  usage?: Usage;
  error?: unknown;
  end: Date;
}

/** The main conversation, or a subagent's (keyed by the tool call that started it). */
interface Thread {
  history: Message[];
  request?: Request;
  /** When the next model request started: after the prompt, or after the tool results. */
  nextStart?: Date;
  /** The response being streamed, for matching its final usage. */
  streamId?: string;
}

/**
 * Turns the messages of one `query()` into spans: an `invoke_agent` span per
 * turn (ended by its `result` message), with a `generate_content` span per
 * model response and an `execute_tool` span per tool call. A subagent's spans
 * nest under the tool call that started it.
 */
export class QueryRecorder {
  private readonly parent: Context;
  private readonly appSessionId?: string;
  private sdkSessionId?: string;
  private prompts: { message: Message; at: Date }[] = [];
  private turn?: { span: Span; context: Context; output?: string };
  private threads = new Map<string, Thread>();
  private tools = new Map<string, { span: Span; context: Context }>();
  /**
   * Final usage per response, from its `message_delta` event. The usage on
   * assistant messages is the `message_start` snapshot, so its output token
   * count is too low.
   */
  private finalUsage = new Map<string, Usage>();

  constructor() {
    this.parent = getTraceRuntime().getCurrentContext();
    // A session ID the app set on the trace wins over the Agent SDK one.
    this.appSessionId = getBaggage(this.parent)?.getEntry(
      AttributeKeys.JUDGMENT_SESSION_ID,
    )?.value;
  }

  prompt(content: Content | undefined): void {
    dontThrow("ClaudeAgentQuery.prompt", () => {
      this.prompts.push({
        message: { role: "user", content: textOf(content) },
        at: new Date(),
      });
    });
  }

  record(message: AgentMessage): void {
    dontThrow("ClaudeAgentQuery.record", () => {
      const now = new Date();
      if (message.session_id && !this.sdkSessionId) {
        this.sdkSessionId = message.session_id;
        if (this.turn) this.setSessionId(this.turn.span);
      }
      if (message.type === "assistant") this.assistant(message, now);
      else if (message.type === "user" && !message.isReplay) {
        this.user(message, now);
      } else if (message.type === "result") this.result(message, now);
      else if (message.type === "stream_event") this.streamEvent(message);
    });
  }

  /** The query ended: by finishing, failing, or being closed early. */
  end(error?: unknown): void {
    dontThrow("ClaudeAgentQuery.end", () => {
      this.endTurn(new Date(), error);
    });
  }

  private assistant(message: AgentMessage, now: Date): void {
    const turnContext = this.ensureTurn(now);
    const thread = this.thread(message.parent_tool_use_id);
    const context = this.threadContext(message.parent_tool_use_id, turnContext);
    const response = message.message ?? {};

    let request = thread.request;
    if (!request || request.id !== response.id) {
      this.endRequest(thread);
      request = thread.request = {
        id: response.id,
        span: this.startSpan(
          "generate_content",
          "llm",
          thread.nextStart ?? now,
          context,
        ),
        input: [...thread.history],
        output: [],
        end: now,
      };
      thread.nextStart = undefined;
    }
    request.end = now;
    request.model = response.model ?? request.model;
    request.usage = response.usage ?? request.usage;
    if (message.error) request.error = message.error;

    for (const block of blocksOf(response.content)) {
      let out: Message | undefined;
      if (block.type === "text" && block.text) {
        out = { role: "assistant", content: block.text };
        if (!message.parent_tool_use_id && this.turn) {
          this.turn.output = block.text;
        }
      } else if (block.type === "tool_use" && block.id && block.name) {
        out = {
          role: "assistant",
          tool_calls: [{ id: block.id, name: block.name, input: block.input }],
        };
        const span = this.startSpan(
          `execute_tool ${block.name}`,
          "tool",
          now,
          context,
        );
        BaseTracer.setInput(block.input, span);
        this.tools.set(block.id, {
          span,
          context: trace.setSpan(context, span),
        });
      }
      if (out) {
        request.output.push(out);
        thread.history.push(out);
      }
    }
  }

  private streamEvent(message: AgentMessage): void {
    const thread = this.thread(message.parent_tool_use_id);
    const event = message.event;
    if (event?.type === "message_start") thread.streamId = event.message?.id;
    if (event?.type === "message_delta" && event.usage && thread.streamId) {
      this.finalUsage.set(thread.streamId, event.usage);
    }
  }

  private user(message: AgentMessage, now: Date): void {
    const thread = this.thread(message.parent_tool_use_id);
    this.endRequest(thread);
    for (const block of blocksOf(message.message?.content)) {
      if (block.type !== "tool_result" || !block.tool_use_id) {
        if (block.type === "text" && block.text) {
          thread.history.push({ role: "user", content: block.text });
        }
        continue;
      }
      const content = textOf(block.content);
      thread.history.push({
        role: "tool",
        tool_call_id: block.tool_use_id,
        content,
      });
      const tool = this.tools.get(block.tool_use_id);
      if (!tool) continue;
      BaseTracer.setOutput(content, tool.span);
      if (block.is_error) {
        BaseTracer.setError(new Error(content || "Tool failed"), tool.span);
      }
      tool.span.end(now);
      this.tools.delete(block.tool_use_id);
      // A finished subagent's last response is complete, and its conversation
      // is no longer needed.
      const subagent = this.threads.get(block.tool_use_id);
      if (subagent) this.endRequest(subagent);
      this.threads.delete(block.tool_use_id);
    }
    thread.nextStart = now;
  }

  private result(message: AgentMessage, now: Date): void {
    if (!this.turn) this.ensureTurn(now);
    const span = this.turn!.span;
    if (typeof message.result === "string") this.turn!.output = message.result;
    BaseTracer.setAttributes(
      {
        "claude_agent_sdk.result_subtype": message.subtype,
        "claude_agent_sdk.num_turns": message.num_turns,
        "claude_agent_sdk.duration_ms": message.duration_ms,
        "claude_agent_sdk.total_cost_usd": message.total_cost_usd,
        "claude_agent_sdk.stop_reason": message.stop_reason ?? undefined,
      },
      span,
    );
    const error = message.is_error
      ? new Error(
          message.errors?.join("; ") ||
            message.result ||
            message.subtype ||
            "Agent query failed",
        )
      : undefined;
    this.endTurn(now, error);
  }

  /** Start the turn if this is its first message, and return its context. */
  private ensureTurn(now: Date): Context {
    if (this.turn) return this.turn.context;
    const prompts = this.prompts.splice(0);
    const start = prompts[0]?.at ?? now;
    const span = this.startSpan("invoke_agent", "agent", start, this.parent);
    BaseTracer.setInput(
      prompts.map((p) => p.message),
      span,
    );
    this.turn = { span, context: trace.setSpan(this.parent, span) };
    const main = this.thread(null);
    main.history.push(...prompts.map((p) => p.message));
    main.nextStart = start;
    return this.turn.context;
  }

  /** Ends the open turn, and fails the tool calls that never got a result. */
  private endTurn(time: Date, error?: unknown): void {
    if (!this.turn) return;
    for (const thread of this.threads.values()) this.endRequest(thread);
    for (const { span } of this.tools.values()) {
      BaseTracer.setError(error ?? new Error("No tool result"), span);
      span.end(time);
    }
    this.tools.clear();
    // Subagents don't outlive the turn; the main conversation does.
    const main = this.thread(null);
    this.threads.clear();
    this.threads.set("", { history: main.history });

    const { span, output } = this.turn;
    BaseTracer.setOutput(output ?? "", span);
    if (error) BaseTracer.setError(error, span);
    this.setSessionId(span);
    span.end(time);
    this.turn = undefined;
  }

  private endRequest(thread: Thread): void {
    const request = thread.request;
    if (!request) return;
    const { id, span, input, output, model, error, end } = request;
    const usage = { ...request.usage, ...(id && this.finalUsage.get(id)) };
    if (id) this.finalUsage.delete(id);
    BaseTracer.setInput(input, span);
    BaseTracer.setOutput(output, span);
    BaseTracer.recordLLMMetadata(
      {
        model,
        provider: "anthropic",
        non_cached_input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens ?? undefined,
        cache_creation_input_tokens:
          usage.cache_creation_input_tokens ?? undefined,
      },
      span,
    );
    if (error) {
      BaseTracer.setError(
        error instanceof Error ? error : new Error(String(error)),
        span,
      );
    }
    span.end(end);
    thread.request = undefined;
  }

  private thread(parentToolUseId: string | null | undefined): Thread {
    const key = parentToolUseId ?? "";
    let thread = this.threads.get(key);
    if (!thread) {
      thread = { history: [] };
      this.threads.set(key, thread);
    }
    return thread;
  }

  /** A subagent's spans go under the tool call that started it. */
  private threadContext(
    parentToolUseId: string | null | undefined,
    turnContext: Context,
  ): Context {
    if (!parentToolUseId) return turnContext;
    return this.tools.get(parentToolUseId)?.context ?? turnContext;
  }

  private setSessionId(span: Span): void {
    const sessionId = this.appSessionId ?? this.sdkSessionId;
    if (sessionId) {
      BaseTracer.setAttribute(
        AttributeKeys.JUDGMENT_SESSION_ID,
        sessionId,
        span,
      );
    }
  }

  private startSpan(
    name: string,
    kind: string,
    startTime: Date,
    parent: Context,
  ): Span {
    const span = BaseTracer.getOTELTracer().startSpan(
      name,
      { startTime },
      parent,
    );
    BaseTracer.setSpanKind(kind, span);
    this.setSessionId(span);
    return span;
  }
}
