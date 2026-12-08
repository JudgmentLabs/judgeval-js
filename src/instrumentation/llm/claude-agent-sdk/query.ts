import { trace, type Context, type Span } from "@opentelemetry/api";
import type {
  ConversationItem,
  ConversationJson,
  ConversationPart,
} from "../../../internal/api/models";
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
  /** An `image` block's data or URL. */
  source?: { type: string; media_type?: string; data?: string; url?: string };
}

interface Usage {
  input_tokens?: number | null;
  output_tokens?: number | null;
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
  /** Client uuids of the prompts a turn has consumed, on its main assistant messages. */
  user_message_uuids?: string[];
  /** A `result` message's output, when the query asked for JSON Schema output. */
  structured_output?: unknown;
  /** A `user` message's structured tool result. */
  tool_use_result?: unknown;
  /** A `task_notification`'s tool call, outcome and summary. */
  tool_use_id?: string;
  status?: string;
  summary?: string;
}

/** Whether a tool result is the placeholder for a call that went to the background. */
function backgrounded(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  const fields = result as { status?: unknown; backgroundTaskId?: unknown };
  return fields.status === "async_launched" || !!fields.backgroundTaskId;
}

interface Message {
  role: "user" | "assistant" | "tool";
  content?: string;
  tool_call_id?: string;
  tool_calls?: { id: string; name: string; input: unknown }[];
}

/** A message's text and images in order, kept off it so `judgment.input` stays text. */
const partsOf = new WeakMap<Message, ConversationPart[]>();

/** Larger base64 images are recorded as a placeholder, to keep spans small. */
const MAX_IMAGE_BYTES = 1024 * 1024;

function imagePart(source: Block["source"]): ConversationPart | undefined {
  if (source?.type === "url" && source.url) {
    return { type: "image", source: { type: "url", url: source.url } };
  }
  if (source?.type !== "base64" || !source.data) return undefined;
  const bytes = Math.floor((source.data.length * 3) / 4);
  if (bytes > MAX_IMAGE_BYTES) {
    const mib = (bytes / (1024 * 1024)).toFixed(1);
    return {
      type: "text",
      text: `[${source.media_type ?? "image"}, ${mib} MiB, not recorded]`,
    };
  }
  return {
    type: "image",
    source: { type: "base64", data: source.data },
    ...(source.media_type ? { media_type: source.media_type } : {}),
  };
}

/**
 * `message`, remembering `content`'s text and images in order for
 * Conversation View when it has images.
 */
function withImages(message: Message, content: Content | undefined): Message {
  const blocks = blocksOf(content);
  if (!blocks.some((block) => block.type === "image")) return message;
  partsOf.set(
    message,
    blocks.flatMap((block): ConversationPart[] => {
      if (block.type === "text" && block.text) {
        return [{ type: "text", text: block.text }];
      }
      const part = block.type === "image" ? imagePart(block.source) : undefined;
      return part ? [part] : [];
    }),
  );
  return message;
}

/** Messages in Judgment's conversation format. */
function conversationItems(messages: Message[]): ConversationItem[] {
  return messages.flatMap((message): ConversationItem[] => {
    const text = message.content
      ? [{ type: "text" as const, text: message.content }]
      : [];
    const parts = partsOf.get(message) ?? text;
    if (message.role === "tool") {
      return [
        {
          type: "tool_result",
          call_id: message.tool_call_id,
          output: parts.length ? parts : [{ type: "text", text: "" }],
        },
      ];
    }
    const calls = (message.tool_calls ?? []).map(
      (call): ConversationItem => ({
        type: "tool_call",
        call_id: call.id,
        name: call.name,
        arguments: call.input as ConversationJson,
      }),
    );
    return parts.length
      ? [{ type: "message", role: message.role, content: parts }, ...calls]
      : calls;
  });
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
  private prompts: { message: Message; at: Date; uuid?: string }[] = [];
  private turn?: {
    span: Span;
    context: Context;
    input: Message[];
    output?: unknown;
  };
  /** The query ended; the SDK can still hand over buffered messages. */
  private ended = false;
  private threads = new Map<string, Thread>();
  /** Open tool calls, with the subagent tool call each one runs under. */
  private tools = new Map<
    string,
    { span: Span; context: Context; parent?: string }
  >();
  /** Tool calls running in the background, ended by their `task_notification`. */
  private background = new Set<string>();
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

  prompt(content: Content | undefined, uuid?: string): void {
    dontThrow("ClaudeAgentQuery.prompt", () => {
      this.prompts.push({
        message: withImages(
          { role: "user", content: textOf(content) },
          content,
        ),
        at: new Date(),
        uuid,
      });
    });
  }

  record(message: AgentMessage): void {
    dontThrow("ClaudeAgentQuery.record", () => {
      if (this.ended) return;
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
      else if (message.subtype === "task_notification") {
        this.taskNotification(message, now);
      }
    });
  }

  /** The query ended: by finishing, failing, or being closed early. */
  end(error?: unknown): void {
    dontThrow("ClaudeAgentQuery.end", () => {
      this.ended = true;
      const now = new Date();
      this.endTurn(now, error);
      for (const id of this.background) {
        this.endTool(
          id,
          undefined,
          error ?? new Error("The query ended before the task finished"),
          now,
        );
      }
    });
  }

  private assistant(message: AgentMessage, now: Date): void {
    // A background subagent can outlive its turn; it belongs to its tool call.
    const backgroundTool =
      message.parent_tool_use_id &&
      this.background.has(message.parent_tool_use_id)
        ? this.tools.get(message.parent_tool_use_id)
        : undefined;
    const uuids = message.parent_tool_use_id
      ? undefined
      : message.user_message_uuids;
    const turnContext = backgroundTool?.context ?? this.ensureTurn(now, uuids);
    if (!backgroundTool && uuids) this.addPrompts(this.takePrompts(uuids));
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
      this.setConversationId(request.span, message.parent_tool_use_id);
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
          parent: message.parent_tool_use_id ?? undefined,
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
      thread.history.push(
        withImages(
          { role: "tool", tool_call_id: block.tool_use_id, content },
          block.content,
        ),
      );
      if (backgrounded(message.tool_use_result)) {
        // The real result comes later, in a `task_notification`.
        this.background.add(block.tool_use_id);
        continue;
      }
      const error = block.is_error
        ? new Error(content || "Tool failed")
        : undefined;
      this.endTool(block.tool_use_id, content, error, now);
    }
    thread.nextStart = now;
  }

  /** A background task (subagent or command) finished. */
  private taskNotification(message: AgentMessage, now: Date): void {
    const id = message.tool_use_id;
    if (!id || !this.background.has(id)) return;
    const error =
      message.status === "completed"
        ? undefined
        : new Error(message.summary || `Task ${message.status}`);
    this.endTool(id, message.summary, error, now);
  }

  /** End a tool call's span, and the subagent conversation it ran, if any. */
  private endTool(
    id: string,
    output: string | undefined,
    error: unknown,
    now: Date,
  ): void {
    this.background.delete(id);
    const tool = this.tools.get(id);
    if (!tool) return;
    this.tools.delete(id);
    if (output !== undefined) BaseTracer.setOutput(output, tool.span);
    if (error) BaseTracer.setError(error, tool.span);
    tool.span.end(now);
    // A finished subagent's last response is complete, and its conversation
    // is no longer needed.
    const subagent = this.threads.get(id);
    if (subagent) this.endRequest(subagent);
    this.threads.delete(id);
  }

  private result(message: AgentMessage, now: Date): void {
    if (!this.turn) this.ensureTurn(now);
    const span = this.turn!.span;
    if (message.structured_output !== undefined) {
      this.turn!.output = message.structured_output;
    } else if (typeof message.result === "string") {
      this.turn!.output = message.result;
    }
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
  private ensureTurn(now: Date, uuids?: string[]): Context {
    if (this.turn) return this.turn.context;
    // The SDK reads a streamed prompt ahead. A turn runs the prompts it names,
    // or else the next one.
    let prompts = this.takePrompts(uuids);
    if (!prompts.length) prompts = this.prompts.splice(0, 1);
    const start = prompts[0]?.at ?? now;
    const span = this.startSpan("invoke_agent", "agent", start, this.parent);
    this.turn = { span, context: trace.setSpan(this.parent, span), input: [] };
    this.addPrompts(prompts);
    this.thread(null).nextStart = start;
    return this.turn.context;
  }

  /** The queued prompts among `uuids`. */
  private takePrompts(uuids: string[] | undefined) {
    const taken = this.prompts.filter((p) => p.uuid && uuids?.includes(p.uuid));
    this.prompts = this.prompts.filter((p) => !taken.includes(p));
    return taken;
  }

  /** Add prompts the turn consumed to its input and the conversation. */
  private addPrompts(prompts: { message: Message }[]): void {
    if (!this.turn || !prompts.length) return;
    const messages = prompts.map((p) => p.message);
    this.turn.input.push(...messages);
    this.thread(null).history.push(...messages);
    BaseTracer.setInput(this.turn.input, this.turn.span);
  }

  /** Ends the open turn, and fails the tool calls that never got a result. */
  private endTurn(time: Date, error?: unknown): void {
    if (!this.turn) return;
    // Background tasks outlive the turn; everything else ends with it.
    for (const [key, thread] of this.threads) {
      if (this.background.has(key)) continue;
      this.endRequest(thread);
      if (key) this.threads.delete(key);
    }
    for (const [id, { parent }] of this.tools) {
      if (this.background.has(id) || (parent && this.background.has(parent)))
        continue;
      this.endTool(id, undefined, error ?? new Error("No tool result"), time);
    }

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
    // The final usage can report a field as null; keep the snapshot's then.
    const final = id ? this.finalUsage.get(id) : undefined;
    const pick = (key: keyof Usage) =>
      final?.[key] ?? request.usage?.[key] ?? undefined;
    if (id) this.finalUsage.delete(id);
    BaseTracer.setInput(input, span);
    BaseTracer.setOutput(output, span);
    BaseTracer.setConversationObservation(
      {
        model,
        input: conversationItems(input),
        output: conversationItems(output),
      },
      span,
    );
    BaseTracer.recordLLMMetadata(
      {
        model,
        provider: "anthropic",
        non_cached_input_tokens: pick("input_tokens"),
        output_tokens: pick("output_tokens"),
        cache_read_input_tokens: pick("cache_read_input_tokens"),
        cache_creation_input_tokens: pick("cache_creation_input_tokens"),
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

  /**
   * One ID per message history: the Agent SDK session's, and a subagent's
   * own under it, keyed by the tool call that started it.
   */
  private setConversationId(
    span: Span,
    parentToolUseId: string | null | undefined,
  ): void {
    const id = this.sdkSessionId;
    if (!id) return;
    BaseTracer.setAttribute(
      AttributeKeys.GEN_AI_CONVERSATION_ID,
      parentToolUseId ? `${id}:${parentToolUseId}` : id,
      span,
    );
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
