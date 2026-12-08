import { trace, type Context, type Span } from "@opentelemetry/api";
import { AttributeKeys } from "../../../JudgmentAttributeKeys";
import { BaseTracer } from "../../../trace/BaseTracer";
import { getBaggage } from "../../../trace/baggage";
import { getTraceRuntime } from "../../../trace/runtime";
import { dontThrow } from "../../../utils/dont-throw";

/*
 * Structural types for the parts of `@openai/agents` traces and spans we read.
 * Kept local so judgeval's public types don't depend on the SDK.
 */

interface AgentsTrace {
  traceId: string;
  name: string;
  groupId: string | null;
}

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number } | null;
}

interface SpanData {
  type: string;
  name?: string;
  // function
  input?: unknown;
  output?: unknown;
  // generation
  model?: string;
  usage?: Usage;
  // response
  _input?: unknown;
  _response?: { model?: string; output?: unknown; usage?: Usage };
  // handoff
  from_agent?: string;
  to_agent?: string;
}

interface AgentsSpan {
  traceId: string;
  spanId: string;
  parentId: string | null;
  spanData: SpanData;
  startedAt: string | null;
  endedAt: string | null;
  error: { message: string; data?: { error?: unknown } } | null;
}

/** The `TracingProcessor` interface of `@openai/agents`. */
export interface JudgmentTracingProcessor {
  onTraceStart(trace: AgentsTrace): Promise<void>;
  onTraceEnd(trace: AgentsTrace): Promise<void>;
  onSpanStart(span: AgentsSpan): Promise<void>;
  onSpanEnd(span: AgentsSpan): Promise<void>;
  shutdown(timeout?: number): Promise<void>;
  forceFlush(): Promise<void>;
}

interface Open {
  span: Span;
  context: Context;
}

interface Root extends Open {
  sessionId?: string;
  input?: unknown;
  output?: unknown;
}

// The SDK awaits each handler; they all finish synchronously.
const resolved = Promise.resolve();

const date = (iso: string | null): Date => (iso ? new Date(iso) : new Date());

/** Span name and Judgment span kind for each SDK span type. */
function describe(data: SpanData): [name: string, kind: string] {
  switch (data.type) {
    case "agent":
      return [`invoke_agent ${data.name}`, "agent"];
    case "response":
    case "generation":
      return ["generate_content", "llm"];
    case "function":
      return [`execute_tool ${data.name}`, "tool"];
    case "handoff":
      return [`handoff ${data.from_agent} -> ${data.to_agent}`, "span"];
    default:
      return [data.name ? `${data.type} ${data.name}` : data.type, "span"];
  }
}

/** Model, input, output and usage of a model call, from either span type. */
function modelCall(data: SpanData) {
  if (data.type === "response") {
    return {
      model: data._response?.model,
      input: data._input,
      output: data._response?.output,
      usage: data._response?.usage,
    };
  }
  return {
    model: data.model,
    input: data.input,
    output: data.output,
    usage: data.usage,
  };
}

/**
 * Create a tracing processor that sends `@openai/agents` runs to Judgment.
 * Register it with the Agents SDK after `Tracer.init`.
 *
 * Each SDK trace becomes a root span (named after the workflow), with an
 * `invoke_agent` span per agent, a `generate_content` span per model call
 * (model and token usage) and an `execute_tool` span per tool call. Failed
 * tools are marked as errors. The root records the first model call's input
 * and the last one's output.
 *
 * Spans carry the trace's `groupId` as their Judgment session ID, unless the
 * active trace already has one set with `Tracer.setSessionId`. A run inside
 * `Tracer.observe` nests under the observed span.
 *
 * Model inputs, outputs and usage are only recorded when the SDK includes
 * sensitive data in traces (its default). Don't also wrap the model's OpenAI
 * client with `wrapOpenAI`, or each model call is recorded twice.
 *
 * @example
 * ```typescript
 * import { addTraceProcessor } from "@openai/agents";
 * import { Tracer, judgmentTracingProcessor } from "judgeval";
 *
 * await Tracer.init({ projectName: "my-agent" });
 * addTraceProcessor(judgmentTracingProcessor());
 * ```
 *
 * `addTraceProcessor` keeps the SDK's export to the OpenAI dashboard; use
 * `setTraceProcessors([judgmentTracingProcessor()])` to send traces only to
 * Judgment.
 */
export function judgmentTracingProcessor(): JudgmentTracingProcessor {
  const roots = new Map<string, Root>();
  const spans = new Map<string, Open & { traceId: string }>();

  const start = (
    name: string,
    kind: string,
    startTime: Date,
    parent: Context,
    sessionId: string | undefined,
  ): Open => {
    const span = BaseTracer.getOTELTracer().startSpan(
      name,
      { startTime },
      parent,
    );
    BaseTracer.setSpanKind(kind, span);
    if (sessionId) {
      BaseTracer.setAttribute(
        AttributeKeys.JUDGMENT_SESSION_ID,
        sessionId,
        span,
      );
    }
    return { span, context: trace.setSpan(parent, span) };
  };

  const startRoot = (traceId: string, name: string, groupId: string | null) => {
    const parent = getTraceRuntime().getCurrentContext();
    // A session ID the app set on the trace wins over the SDK's group ID.
    const sessionId =
      getBaggage(parent)?.getEntry(AttributeKeys.JUDGMENT_SESSION_ID)?.value ??
      groupId ??
      undefined;
    const root = {
      ...start(name, "agent", new Date(), parent, sessionId),
      sessionId,
    };
    roots.set(traceId, root);
    return root;
  };

  const endRoot = (traceId: string) => {
    const root = roots.get(traceId);
    if (!root) return;
    roots.delete(traceId);
    // Close spans the SDK never ended, so the trace isn't left open.
    for (const [id, open] of spans) {
      if (open.traceId !== traceId) continue;
      open.span.end();
      spans.delete(id);
    }
    if (root.input !== undefined) BaseTracer.setInput(root.input, root.span);
    if (root.output !== undefined) BaseTracer.setOutput(root.output, root.span);
    root.span.end();
  };

  return {
    onTraceStart: (agentsTrace) => {
      dontThrow("judgmentTracingProcessor.onTraceStart", () => {
        startRoot(agentsTrace.traceId, agentsTrace.name, agentsTrace.groupId);
      });
      return resolved;
    },

    onTraceEnd: (agentsTrace) => {
      dontThrow("judgmentTracingProcessor.onTraceEnd", () => {
        endRoot(agentsTrace.traceId);
      });
      return resolved;
    },

    onSpanStart: (agentsSpan) => {
      dontThrow("judgmentTracingProcessor.onSpanStart", () => {
        // The processor may have been added after the trace started.
        const root =
          roots.get(agentsSpan.traceId) ??
          startRoot(agentsSpan.traceId, "Agent workflow", null);
        const parent =
          (agentsSpan.parentId && spans.get(agentsSpan.parentId)) || root;
        const [name, kind] = describe(agentsSpan.spanData);
        spans.set(agentsSpan.spanId, {
          ...start(
            name,
            kind,
            date(agentsSpan.startedAt),
            parent.context,
            root.sessionId,
          ),
          traceId: agentsSpan.traceId,
        });
      });
      return resolved;
    },

    onSpanEnd: (agentsSpan) => {
      dontThrow("judgmentTracingProcessor.onSpanEnd", () => {
        const open = spans.get(agentsSpan.spanId);
        if (!open) return;
        spans.delete(agentsSpan.spanId);
        const { span } = open;
        const data = agentsSpan.spanData;

        if (data.type === "response" || data.type === "generation") {
          const call = modelCall(data);
          const cached = call.usage?.input_tokens_details?.cached_tokens ?? 0;
          BaseTracer.setInput(call.input, span);
          BaseTracer.setOutput(call.output, span);
          BaseTracer.recordLLMMetadata(
            {
              model: call.model,
              provider: "openai",
              non_cached_input_tokens:
                call.usage?.input_tokens === undefined
                  ? undefined
                  : call.usage.input_tokens - cached,
              cache_read_input_tokens: call.usage ? cached : undefined,
              output_tokens: call.usage?.output_tokens,
            },
            span,
          );
          const root = roots.get(agentsSpan.traceId);
          if (root) {
            root.input ??= call.input;
            if (call.output !== undefined) root.output = call.output;
          }
        } else if (data.type === "function") {
          BaseTracer.setInput(data.input, span);
          BaseTracer.setOutput(data.output, span);
        }
        const error = agentsSpan.error;
        if (error) {
          // A tool's own error text, when the SDK records it, is under `data`.
          const detail = error.data?.error;
          BaseTracer.setError(
            new Error(typeof detail === "string" ? detail : error.message),
            span,
          );
        }
        span.end(date(agentsSpan.endedAt));
      });
      return resolved;
    },

    shutdown: () => resolved,
    forceFlush: () => resolved,
  };
}
