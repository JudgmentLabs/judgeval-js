import { trace, type Context, type Span } from "@opentelemetry/api";
import { AttributeKeys } from "../../../JudgmentAttributeKeys";
import { BaseTracer } from "../../../trace/BaseTracer";
import { getTraceRuntime } from "../../../trace/runtime";
import { dontThrow } from "../../../utils/dont-throw";
import { Logger } from "../../../utils/logger";

/*
 * Structural types for the `@grok/agent-sdk` session events we read. Kept
 * local so judgeval's public types don't depend on the SDK, and so new event
 * types or fields never break the handler.
 */

interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

interface Call {
  callId: string;
  toolName: string;
  args?: unknown;
  parentCallId?: string;
}

/** A session event, as a hook receives it. */
export interface GrokSessionEvent {
  type: string;
  sessionId: string;
  turnId?: string;
  at: string;
  data?: {
    text?: string;
    parentCallId?: string;
    calls?: Call[];
    callId?: string;
    toolName?: string;
    output?: unknown;
    isError?: boolean;
    usage?: Usage;
    result?: string;
    message?: string;
    status?: string;
  };
}

/** The parts of the hook context we read. */
export interface GrokHookContext {
  agent?: { name?: string };
}

export interface TraceGrokAgentOptions {
  /**
   * The model the agent runs on, recorded on each model call. The session
   * events don't name it.
   */
  model?: string;
}

interface Step {
  span: Span;
  /** When the model finished: when it asked for tools, or the step ended. */
  end?: Date;
  text: string;
}

interface Turn {
  span: Span;
  context: Context;
  steps: Step[];
  tools: Map<string, { span: Span; context: Context }>;
  input: string[];
  output?: string;
}

/**
 * Create a hook handler that sends `@grok/agent-sdk` turns to Judgment.
 * Subscribe it to every event in a hook, and call `Tracer.init` in the
 * serving process first (at the top of the hook file works).
 *
 * Each turn becomes an `invoke_agent` span, with a `generate_content` span
 * per model step (token usage from the step's model call) and an
 * `execute_tool` span per tool call. Failed tools are marked as errors, and
 * a subagent's tool calls nest under the tool call that started it. Spans
 * carry the agent session ID as their Judgment session ID.
 *
 * A follow-up steered into a running turn is added to that turn's input. A
 * cancelled turn (stopped, or preempted by a follow-up) isn't an error; it is
 * tagged `grok_agent_sdk.turn_status: "cancelled"`. The events don't report a
 * subagent's model calls, and tool calls made outside a turn aren't traced.
 *
 * Hooks see every session on every channel (HTTP, Slack, schedules), so no
 * per-call wrapping is needed. Each finished turn is flushed right away, so
 * short-lived runs (`agent-sdk run`, evals) send their trace before exiting.
 *
 * @example
 * ```typescript
 * // bot/hooks/judgment.ts
 * import { defineHook } from "@grok/agent-sdk/hooks";
 * import { Tracer, traceGrokAgent } from "judgeval";
 *
 * await Tracer.init({ projectName: "my-agent" });
 *
 * export default defineHook({
 *   events: { "*": traceGrokAgent({ model: "composer-2.5" }) },
 * });
 * ```
 */
export function traceGrokAgent(
  options: TraceGrokAgentOptions = {},
): (event: GrokSessionEvent, ctx?: GrokHookContext) => Promise<void> | void {
  const turns = new Map<string, Turn>();
  /** Prompts received for turns that haven't started yet. */
  const prompts = new Map<string, string[]>();

  const startSpan = (
    name: string,
    kind: string,
    at: Date,
    parent: Context,
    sessionId: string,
  ): Span => {
    const span = BaseTracer.getOTELTracer().startSpan(
      name,
      { startTime: at },
      parent,
    );
    BaseTracer.setSpanKind(kind, span);
    BaseTracer.setAttribute(AttributeKeys.JUDGMENT_SESSION_ID, sessionId, span);
    // The session is one message history.
    BaseTracer.setAttribute(
      AttributeKeys.GEN_AI_CONVERSATION_ID,
      sessionId,
      span,
    );
    return span;
  };

  const endStep = (step: Step, at: Date) => {
    BaseTracer.setOutput(step.text, step.span);
    step.span.end(step.end ?? at);
  };

  /** End the turn, with `error` if it failed; without one if cancelled. */
  const endTurn = (
    key: string,
    turn: Turn,
    at: Date,
    outcome: { error?: Error; cancelled?: boolean } = {},
  ) => {
    turns.delete(key);
    for (const step of turn.steps) endStep(step, at);
    for (const { span } of turn.tools.values()) {
      if (!outcome.cancelled) {
        BaseTracer.setError(
          outcome.error ?? new Error("The turn ended before the tool returned"),
          span,
        );
      }
      span.end(at);
    }
    BaseTracer.setOutput(turn.output ?? "", turn.span);
    if (outcome.error) BaseTracer.setError(outcome.error, turn.span);
    if (outcome.cancelled) {
      BaseTracer.setAttribute(
        "grok_agent_sdk.turn_status",
        "cancelled",
        turn.span,
      );
    }
    turn.span.end(at);
  };

  const handle = (event: GrokSessionEvent, ctx?: GrokHookContext) => {
    const at = new Date(event.at);
    const data = event.data ?? {};
    const { sessionId } = event;
    const key = `${sessionId}:${event.turnId}`;

    if (event.type === "message.received") {
      const running = turns.get(key);
      if (running) {
        // A follow-up steered into the running turn.
        running.input.push(data.text ?? "");
        BaseTracer.setInput(running.input, running.span);
      } else {
        prompts.set(key, [...(prompts.get(key) ?? []), data.text ?? ""]);
      }
      return;
    }
    if (event.type === "turn.started") {
      const parent = getTraceRuntime().getCurrentContext();
      const name = ctx?.agent?.name;
      const span = startSpan(
        name ? `invoke_agent ${name}` : "invoke_agent",
        "agent",
        at,
        parent,
        sessionId,
      );
      const input = prompts.get(key) ?? [];
      prompts.delete(key);
      BaseTracer.setInput(input, span);
      turns.set(key, {
        span,
        context: trace.setSpan(parent, span),
        steps: [],
        tools: new Map(),
        input,
      });
      return;
    }
    // A turn cancelled while queued ends without ever starting.
    if (event.type === "turn.completed" || event.type === "turn.failed") {
      prompts.delete(key);
    }

    const turn = turns.get(key);
    if (!turn) return;
    const step = turn.steps[turn.steps.length - 1];

    switch (event.type) {
      case "step.started":
        turn.steps.push({
          span: startSpan(
            "generate_content",
            "llm",
            at,
            turn.context,
            sessionId,
          ),
          text: "",
        });
        break;
      case "step.completed":
        if (step) step.end ??= at;
        break;
      case "model_call.completed": {
        const usage = data.usage;
        if (!step || !usage) break;
        BaseTracer.recordLLMMetadata(
          {
            model: options.model,
            provider: "cursor",
            non_cached_input_tokens:
              usage.inputTokens === undefined
                ? undefined
                : usage.inputTokens - (usage.cacheReadTokens ?? 0),
            cache_read_input_tokens: usage.cacheReadTokens,
            cache_creation_input_tokens: usage.cacheWriteTokens,
            output_tokens: usage.outputTokens,
          },
          step.span,
        );
        break;
      }
      case "message.completed":
        if (data.parentCallId) break;
        if (step) step.text += data.text ?? "";
        turn.output = data.text;
        break;
      case "actions.requested":
        // The model is done once it asks for tools; running them isn't its time.
        if (step && !data.parentCallId) step.end ??= at;
        for (const call of data.calls ?? []) {
          const parent =
            (call.parentCallId && turn.tools.get(call.parentCallId)?.context) ||
            turn.context;
          const span = startSpan(
            `execute_tool ${call.toolName}`,
            "tool",
            at,
            parent,
            sessionId,
          );
          BaseTracer.setInput(call.args, span);
          turn.tools.set(call.callId, {
            span,
            context: trace.setSpan(parent, span),
          });
        }
        break;
      case "action.result": {
        const { callId } = data;
        const tool = callId ? turn.tools.get(callId) : undefined;
        if (!callId || !tool) break;
        turn.tools.delete(callId);
        BaseTracer.setOutput(data.output, tool.span);
        if (data.isError) {
          BaseTracer.setError(
            new Error(
              typeof data.output === "string" ? data.output : "Tool failed",
            ),
            tool.span,
          );
        }
        tool.span.end(at);
        break;
      }
      case "turn.completed":
        if (typeof data.result === "string") turn.output = data.result;
        endTurn(key, turn, at);
        break;
      case "turn.failed":
        endTurn(
          key,
          turn,
          at,
          data.status === "cancelled"
            ? { cancelled: true }
            : { error: new Error(data.message ?? "Turn failed") },
        );
        break;
    }
  };

  return (event, ctx) => {
    dontThrow("traceGrokAgent", () => {
      handle(event, ctx);
    });
    // `agent-sdk run` and evals exit right after a turn, so send it now.
    // The SDK awaits the hook, holding only this session's next event.
    if (event.type === "turn.completed" || event.type === "turn.failed") {
      return BaseTracer.forceFlush().catch((err: unknown) => {
        Logger.error(
          `traceGrokAgent: flushing the turn failed: ${String(err)}`,
        );
      });
    }
  };
}
