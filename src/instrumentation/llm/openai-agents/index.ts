import {
  createContextKey,
  trace,
  type Context,
  type Span,
} from "@opentelemetry/api";
import type { CompletionUsage } from "openai/resources/completions";
import type { ResponseUsage } from "openai/resources/responses/responses";
import { AttributeKeys } from "../../../JudgmentAttributeKeys";
import { BaseTracer } from "../../../trace/BaseTracer";
import { createBaggage, getBaggage, setBaggage } from "../../../trace/baggage";
import {
  getTraceRuntime,
  setCurrentContextRefiner,
} from "../../../trace/runtime";
import { dontThrow } from "../../../utils/dont-throw";
import { recordUsage } from "../openai/responses";
import { recordChatUsage } from "../openai/utils";

/*
 * Structural types for the parts of `@openai/agents` traces and spans we read.
 * Kept local so judgeval's public types don't depend on the SDK.
 */

interface AgentsTrace {
  traceId: string;
  name: string;
  groupId: string | null;
}

interface SpanData {
  type: string;
  name?: string;
  // function, and generation
  input?: unknown;
  output?: unknown;
  // generation
  model?: string;
  // response
  _input?: unknown;
  _response?: { model?: string; output?: unknown; usage?: ResponseUsage };
  // handoff
  from_agent?: string;
  to_agent?: string;
  // turn
  turn?: number;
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

interface OpenSpan {
  span: Span;
  context: Context;
}

interface Root extends OpenSpan {
  input?: unknown;
  output?: unknown;
}

/** What a model call recorded, from either kind of model span. */
interface ModelCall {
  model?: string;
  input?: unknown;
  output?: unknown;
  recordUsage(span: Span): void;
}

/** Span name, Judgment span kind and, for model spans, the call, per SDK span type. */
const SPAN_TYPES: Record<
  string,
  {
    name(data: SpanData): string;
    kind: string;
    call?(data: SpanData): ModelCall;
  }
> = {
  agent: { name: (d) => `invoke_agent ${d.name}`, kind: "agent" },
  function: { name: (d) => `execute_tool ${d.name}`, kind: "tool" },
  handoff: {
    name: (d) => `handoff ${d.from_agent} -> ${d.to_agent}`,
    kind: "span",
  },
  turn: { name: (d) => `turn ${d.turn}`, kind: "span" },
  // The Responses API model.
  response: {
    name: () => "generate_content",
    kind: "llm",
    call: (d) => ({
      model: d._response?.model,
      input: d._input,
      output: d._response?.output,
      recordUsage: (span) => {
        if (d._response?.usage) recordUsage(span, d._response.usage);
      },
    }),
  },
  // Other models, such as Chat Completions: `output` holds the raw completion.
  generation: {
    name: () => "generate_content",
    kind: "llm",
    call: (d) => ({
      model: d.model,
      input: d.input,
      output: d.output,
      recordUsage: (span) => {
        const [completion] = (d.output ?? []) as {
          usage?: CompletionUsage;
        }[];
        if (completion?.usage) recordChatUsage(span, completion.usage);
      },
    }),
  },
};

function describe(data: SpanData): { name: string; kind: string } {
  const known = SPAN_TYPES[data.type];
  if (known) return { name: known.name(data), kind: known.kind };
  return {
    name: data.name ? `${data.type} ${data.name}` : data.type,
    kind: "span",
  };
}

const toDate = (iso: string | null): Date => (iso ? new Date(iso) : new Date());

/** The SDK's error, preferring the tool's own error text when it records one. */
function sdkError(error: NonNullable<AgentsSpan["error"]>): Error {
  const detail = error.data?.error;
  return new Error(typeof detail === "string" ? detail : error.message);
}

/** The ID of the SDK span a context was opened under. */
const AGENTS_SPAN_ID = createContextKey("judgeval.openai_agents.span_id");

/** The SDK's current span, which it keeps in its own async-local storage. */
function currentAgentsSpanId(): string | undefined {
  const provider = (globalThis as Record<symbol, unknown>)[
    Symbol.for("openai.agents.core.traceProvider")
  ] as { getCurrentSpan?(): { spanId: string } | null } | undefined;
  return provider?.getCurrentSpan?.()?.spanId;
}

// The SDK awaits each handler; they all finish synchronously.
const resolved = Promise.resolve();

/**
 * Create a tracing processor that sends `@openai/agents` runs to Judgment.
 * Register it with the Agents SDK after `Tracer.init`.
 *
 * Each SDK trace becomes a root span (named after the workflow), with an
 * `invoke_agent` span per agent, a `generate_content` span per model call
 * (model and token usage) and an `execute_tool` span per tool call. Failed
 * tools are marked as errors, and so is the root when the run fails. The root
 * records the first model call's input and the last one's output.
 *
 * Spans carry the trace's `groupId` as their Judgment session ID, unless the
 * active trace already has one set with `Tracer.setSessionId`. A run inside
 * `Tracer.observe` nests under the observed span, and spans you create inside a
 * tool (with `Tracer.observe`, a `wrapOpenAI` client or `instrumentMcpServer`)
 * nest under the tool's span.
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
  const spans = new Map<string, OpenSpan & { traceId: string }>();

  // Inside an SDK span, such as a tool's `execute`, the current context is
  // that span's, unless the app opened its own span under it since.
  setCurrentContextRefiner((ctx) => {
    const id = currentAgentsSpanId();
    if (!id || ctx.getValue(AGENTS_SPAN_ID) === id) return ctx;
    return spans.get(id)?.context ?? ctx;
  });

  const start = (
    name: string,
    kind: string,
    startTime: Date,
    parent: Context,
    agentsSpanId?: string,
  ): OpenSpan => {
    const span = BaseTracer.getOTELTracer().startSpan(
      name,
      { startTime },
      parent,
    );
    BaseTracer.setSpanKind(kind, span);
    const context = trace.setSpan(parent, span);
    return {
      span,
      context: agentsSpanId
        ? context.setValue(AGENTS_SPAN_ID, agentsSpanId)
        : context,
    };
  };

  const startRoot = (traceId: string, name: string, groupId: string | null) => {
    let parent = getTraceRuntime().getCurrentContext();
    const baggage = getBaggage(parent) ?? createBaggage();
    // A session ID the app set on the trace wins over the SDK's group ID.
    // Baggage carries it onto every span of the run.
    if (groupId && !baggage.getEntry(AttributeKeys.JUDGMENT_SESSION_ID)) {
      parent = setBaggage(
        parent,
        baggage.setEntry(AttributeKeys.JUDGMENT_SESSION_ID, { value: groupId }),
      );
    }
    const root = start(name, "agent", new Date(), parent);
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

  const recordModelCall = (span: Span, call: ModelCall, root?: Root) => {
    BaseTracer.setInput(call.input, span);
    BaseTracer.setOutput(call.output, span);
    BaseTracer.recordLLMMetadata(
      { model: call.model, provider: "openai" },
      span,
    );
    call.recordUsage(span);
    if (root) {
      root.input ??= call.input;
      if (call.output !== undefined) root.output = call.output;
    }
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
        const { name, kind } = describe(agentsSpan.spanData);
        spans.set(agentsSpan.spanId, {
          ...start(
            name,
            kind,
            toDate(agentsSpan.startedAt),
            parent.context,
            agentsSpan.spanId,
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
        const root = roots.get(agentsSpan.traceId);

        // Some fields, like a handoff's target agent, are only set by the end.
        span.updateName(describe(data).name);
        const call = SPAN_TYPES[data.type]?.call?.(data);
        if (call) recordModelCall(span, call, root);
        if (data.type === "function") {
          BaseTracer.setInput(data.input, span);
          BaseTracer.setOutput(data.output, span);
        }
        if (agentsSpan.error) {
          const error = sdkError(agentsSpan.error);
          BaseTracer.setError(error, span);
          // A failed task is a failed run.
          if (data.type === "task" && root) {
            BaseTracer.setError(error, root.span);
          }
        }
        span.end(toDate(agentsSpan.endedAt));
      });
      return resolved;
    },

    shutdown: () => resolved,
    forceFlush: () => resolved,
  };
}
