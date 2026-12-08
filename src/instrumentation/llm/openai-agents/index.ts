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
import type {
  ConversationItem,
  ConversationJson,
  ConversationPart,
} from "../../../internal/api/models";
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
  _response?: {
    model?: string;
    instructions?: unknown;
    output?: unknown;
    usage?: ResponseUsage;
  };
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
  /** The span that was current before this one, in the SDK's span stack. */
  previousSpan?: AgentsSpan;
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

/** A root or agent span: it takes its first model call's input and last one's output. */
interface Root extends OpenSpan {
  input?: unknown;
  output?: unknown;
}

interface Open extends Root {
  traceId: string;
  sdkSpan: AgentsSpan;
  /** The agent span this span runs under, or is. */
  agent?: Root;
}

/** What a model call recorded, from either kind of model span. */
interface ModelCall {
  model?: string;
  input?: unknown;
  output?: unknown;
  recordUsage(span: Span): void;
  /** The call in Judgment's conversation format, when the API's is known. */
  conversation?(): { input: ConversationItem[]; output: ConversationItem[] };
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
      conversation: () => ({
        input: [
          // Responses agents send their instructions apart from the input.
          ...(typeof d._response?.instructions === "string"
            ? responseItems([
                { role: "system", content: d._response.instructions },
              ])
            : []),
          ...responseItems(d._input),
        ],
        output: responseItems(d._response?.output),
      }),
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
      conversation: () => {
        const [completion] = (d.output ?? []) as {
          choices?: { message?: Item }[];
        }[];
        const reply = completion?.choices?.[0]?.message;
        return {
          input: ((d.input ?? []) as Item[]).flatMap(chatItems),
          output: reply ? chatItems(reply) : [],
        };
      },
    }),
  },
};

type Item = Record<string, unknown>;

const textPart = (text: string): ConversationPart => ({ type: "text", text });

/** A message's or tool output's content: a string, or a list of parts. */
function parts(content: unknown): ConversationPart[] {
  if (typeof content === "string") return [textPart(content)];
  const list = Array.isArray(content) ? (content as Item[]) : [content as Item];
  return list.map((part) =>
    typeof part?.text === "string"
      ? textPart(part.text)
      : {
          type: "custom",
          kind: `openai:${String(part?.type)}`,
          data: part as ConversationJson,
        },
  );
}

const parseArguments = (args: unknown): ConversationJson => {
  try {
    return typeof args === "string"
      ? JSON.parse(args)
      : (args as ConversationJson);
  } catch {
    return args as string;
  }
};

/**
 * One Responses input or output item in Judgment's conversation format. Takes
 * the API's items and the Agents SDK's own (`callId`, `function_call_result`).
 */
function responseItem(item: Item): ConversationItem {
  const callId = (item.call_id ?? item.callId) as string | undefined;
  switch (item.type ?? "message") {
    case "message":
      return {
        type: "message",
        role: item.role === "developer" ? "system" : (item.role as "user"),
        content: parts(item.content),
      };
    case "function_call":
      return {
        type: "tool_call",
        call_id: callId,
        name: item.name as string,
        arguments: parseArguments(item.arguments),
      };
    case "function_call_output":
    case "function_call_result":
      return {
        type: "tool_result",
        call_id: callId,
        output: parts(item.output),
      };
    case "reasoning":
      return {
        type: "reasoning",
        text: ((item.summary ?? []) as Item[]).map((s) => s.text).join("\n"),
      };
    default:
      return {
        type: "custom",
        kind: `openai:${String(item.type)}`,
        data: item as ConversationJson,
      };
  }
}

/** One Chat Completions message in Judgment's conversation format. */
function chatItems(message: Item): ConversationItem[] {
  if (message.role === "tool") {
    return [
      {
        type: "tool_result",
        call_id: message.tool_call_id as string | undefined,
        output: parts(message.content ?? ""),
      },
    ];
  }
  const items: ConversationItem[] = message.content
    ? [
        {
          type: "message",
          role:
            message.role === "developer" ? "system" : (message.role as "user"),
          content: parts(message.content),
        },
      ]
    : [];
  for (const call of (message.tool_calls ?? []) as Item[]) {
    const fn = (call.function ?? {}) as Item;
    items.push({
      type: "tool_call",
      call_id: call.id as string | undefined,
      name: fn.name as string,
      arguments: parseArguments(fn.arguments),
    });
  }
  return items;
}

function responseItems(value: unknown): ConversationItem[] {
  if (typeof value === "string") {
    return [{ type: "message", role: "user", content: [textPart(value)] }];
  }
  return Array.isArray(value) ? (value as Item[]).map(responseItem) : [];
}

function describe(data: SpanData): { name: string; kind: string } {
  const known = SPAN_TYPES[data.type];
  if (known) return { name: known.name(data), kind: known.kind };
  return {
    name: data.name ? `${data.type} ${data.name}` : data.type,
    kind: "span",
  };
}

/** The SDK's error, preferring the tool's own error text when it records one. */
function sdkError(error: NonNullable<AgentsSpan["error"]>): Error {
  const detail = error.data?.error;
  return new Error(typeof detail === "string" ? detail : error.message);
}

/** The ID of the SDK span a context was opened under. */
const AGENTS_SPAN_ID = createContextKey("judgeval.openai_agents.span_id");

/** The SDK's current span, which it keeps in its own async-local storage. */
function currentAgentsSpan(): AgentsSpan | undefined {
  const provider = (globalThis as Record<symbol, unknown>)[
    Symbol.for("openai.agents.core.traceProvider")
  ] as { getCurrentSpan?(): AgentsSpan | null } | undefined;
  return provider?.getCurrentSpan?.() ?? undefined;
}

/**
 * Judgment's spans for open SDK traces and spans, shared by every processor
 * instance so the current-context lookup doesn't depend on which was made last.
 */
const roots = new Map<string, Root>();
const spans = new Map<string, Open>();
/**
 * SDK spans Judgment has opened or seen end. A slower processor ahead of this
 * one can deliver a span's start after its end, which mustn't open it again.
 */
const handled = new WeakSet<AgentsSpan>();
/** Set while a span opens, whose own context lookup mustn't open it again. */
let opening = false;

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
 * active trace already has one set with `Tracer.setSessionId`, and as their
 * conversation ID (the SDK trace ID when there's no group). A run inside
 * `Tracer.observe` nests under the observed span, and spans you create inside a
 * tool (with `Tracer.observe` or a `wrapOpenAI` client) nest under the tool's
 * span.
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
  // Inside an SDK span, such as a tool's `execute`, the current context is
  // that span's, unless the app opened its own span under it since. The SDK
  // doesn't wait for processors before running a tool, so the span may not be
  // open yet; open it here then, if its trace is being traced.
  setCurrentContextRefiner((ctx) => {
    const sdkSpan = opening ? undefined : currentAgentsSpan();
    if (!sdkSpan || ctx.getValue(AGENTS_SPAN_ID) === sdkSpan.spanId) return ctx;
    const open =
      spans.get(sdkSpan.spanId) ??
      (roots.has(sdkSpan.traceId) && !sdkSpan.endedAt
        ? openSpan(sdkSpan)
        : undefined);
    return open?.context ?? ctx;
  });

  // The SDK calls the processor as spans start and end, so the tracer's own
  // clock times them; the SDK's timestamps are whole milliseconds.
  const start = (
    name: string,
    kind: string,
    parent: Context,
    agentsSpanId?: string,
  ): OpenSpan => {
    const span = BaseTracer.getOTELTracer().startSpan(name, {}, parent);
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
    const current = getTraceRuntime().getCurrentContext();
    let baggage = getBaggage(current) ?? createBaggage();
    // A session ID the app set on the trace wins over the SDK's group ID.
    // Baggage carries these onto every span of the run.
    if (groupId && !baggage.getEntry(AttributeKeys.JUDGMENT_SESSION_ID)) {
      baggage = baggage.setEntry(AttributeKeys.JUDGMENT_SESSION_ID, {
        value: groupId,
      });
    }
    // One message history per group, or per run without one.
    baggage = baggage.setEntry(AttributeKeys.GEN_AI_CONVERSATION_ID, {
      value: groupId ?? traceId,
    });
    const parent = setBaggage(current, baggage);
    const root = start(name, "agent", parent);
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
      // An ended span's callback can still be on its way, behind a slower processor.
      if (open.sdkSpan.endedAt) continue;
      open.span.end();
      spans.delete(id);
    }
    endWithIO(root);
  };

  /**
   * The span's parent, opening it first if its start callback hasn't arrived
   * yet, as when a context lookup opens a span inside a not-yet-open tool.
   */
  function parentOf(agentsSpan: AgentsSpan): Open | undefined {
    const { parentId } = agentsSpan;
    if (!parentId) return undefined;
    const open = spans.get(parentId);
    if (open) return open;
    let ancestor = agentsSpan.previousSpan;
    while (ancestor && ancestor.spanId !== parentId) {
      ancestor = ancestor.previousSpan;
    }
    return ancestor && !ancestor.endedAt ? openSpan(ancestor) : undefined;
  }

  function openSpan(agentsSpan: AgentsSpan): Open {
    const wasOpening = opening;
    opening = true;
    try {
      // The processor may have been added after the trace started.
      const root =
        roots.get(agentsSpan.traceId) ??
        startRoot(agentsSpan.traceId, "Agent workflow", null);
      const parent = parentOf(agentsSpan);
      // Inside its parent (a tool's `execute`, say), the live context also
      // has what the app set since, such as `Tracer.setSessionId`.
      const live = getTraceRuntime().getCurrentContext();
      const context =
        parent && live.getValue(AGENTS_SPAN_ID) === agentsSpan.parentId
          ? live
          : (parent ?? root).context;
      const { name, kind } = describe(agentsSpan.spanData);
      const open: Open = {
        ...start(name, kind, context, agentsSpan.spanId),
        traceId: agentsSpan.traceId,
        sdkSpan: agentsSpan,
      };
      open.agent = agentsSpan.spanData.type === "agent" ? open : parent?.agent;
      spans.set(agentsSpan.spanId, open);
      handled.add(agentsSpan);
      return open;
    } finally {
      opening = wasOpening;
    }
  }

  const endWithIO = (open: Root) => {
    if (open.input !== undefined) BaseTracer.setInput(open.input, open.span);
    if (open.output !== undefined) BaseTracer.setOutput(open.output, open.span);
    open.span.end();
  };

  const recordModelCall = (span: Span, call: ModelCall, owners: Root[]) => {
    BaseTracer.setInput(call.input, span);
    BaseTracer.setOutput(call.output, span);
    BaseTracer.recordLLMMetadata(
      { model: call.model, provider: "openai" },
      span,
    );
    call.recordUsage(span);
    const conversation = call.conversation?.();
    if (conversation) {
      BaseTracer.setConversationObservation(
        { model: call.model, ...conversation },
        span,
      );
    }
    for (const owner of owners) {
      owner.input ??= call.input;
      if (call.output !== undefined) owner.output = call.output;
    }
  };

  return {
    onTraceStart: (agentsTrace) => {
      dontThrow("judgmentTracingProcessor.onTraceStart", () => {
        if (roots.has(agentsTrace.traceId)) return;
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
        // A context lookup or another processor instance may have opened it,
        // or its end may have come first.
        if (!handled.has(agentsSpan)) openSpan(agentsSpan);
      });
      return resolved;
    },

    onSpanEnd: (agentsSpan) => {
      dontThrow("judgmentTracingProcessor.onSpanEnd", () => {
        // When the end comes before the start, open the span now.
        const open =
          spans.get(agentsSpan.spanId) ??
          (!handled.has(agentsSpan) && roots.has(agentsSpan.traceId)
            ? openSpan(agentsSpan)
            : undefined);
        handled.add(agentsSpan);
        if (!open) return;
        spans.delete(agentsSpan.spanId);
        const { span, agent } = open;
        const data = agentsSpan.spanData;
        const root = roots.get(agentsSpan.traceId);

        // Some fields, like a handoff's target agent, are only set by the end.
        span.updateName(describe(data).name);
        const call = SPAN_TYPES[data.type]?.call?.(data);
        if (call) {
          recordModelCall(
            span,
            call,
            [root, agent].filter((o): o is Root => o !== undefined),
          );
        }
        if (data.type === "function") {
          BaseTracer.setInput(data.input, span);
          BaseTracer.setOutput(data.output, span);
        }
        if (agentsSpan.error) {
          const error = sdkError(agentsSpan.error);
          BaseTracer.setError(error, span);
          // The SDK marks a failed run's task and agent spans with this; a
          // nested run's failure, or a max-turns error a handler recovered
          // from, isn't the run failing.
          const runFailed = agentsSpan.error.message === "Error in agent run";
          if (runFailed && !agentsSpan.parentId && root) {
            BaseTracer.setError(error, root.span);
          }
        }
        if (data.type === "agent") endWithIO(open);
        else span.end();
      });
      return resolved;
    },

    // The SDK calls `shutdown` before the process exits.
    shutdown: () => BaseTracer.forceFlush(),
    forceFlush: () => BaseTracer.forceFlush(),
  };
}
