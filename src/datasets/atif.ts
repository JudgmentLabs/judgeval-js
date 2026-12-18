/**
 * Turn an ATIF agent trajectory into a conversation snapshot.
 *
 * An ATIF trajectory lists the agent's steps; each agent step is one model
 * call. Judgment shows a conversation as its model calls, each with exactly
 * the items the model was given and what it produced. ATIF does not record
 * what each call was given, so a call's input is rebuilt as every earlier
 * step's message, reasoning, tool calls and tool results, in order, honoring
 * the context-management boundaries a system step may record.
 *
 * The snapshot is what `POST /v1/projects/{id}/conversation-snapshots` takes:
 * each distinct item once, and each call as the positions of its input and
 * output items in that list. This is the same conversion as the Python SDK's
 * `judgeval.datasets.atif`.
 */

import { createHash } from "node:crypto";

type Json = Record<string, unknown>;
type Item = Json;

/** A trajectory frozen as a conversation, as the snapshot route takes it. */
export interface ConversationSnapshot {
  conversation_id: string;
  items: Item[];
  calls: {
    call: Json;
    input: number[];
    output: number[];
    started_at: string;
    observed_at: string;
  }[];
}

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Python's truthiness, which the format's optional fields are read by. */
const filled = (value: unknown) =>
  Array.isArray(value)
    ? value.length > 0
    : isRecord(value)
      ? Object.keys(value).length > 0
      : Boolean(value);

/** The record at `value`, or an empty one when it is missing or null. */
const recordOf = (value: unknown): Json => (isRecord(value) ? value : {});

/** A field the trajectory must have, even if it holds null. */
function required(record: Json, key: string): unknown {
  if (!(key in record)) throw new Error(`Missing '${key}'`);
  return record[key];
}

/** Whether a decoded cell is an ATIF trajectory. */
export function isAtif(value: unknown): value is Json {
  return (
    isRecord(value) && String(value.schema_version ?? "").startsWith("ATIF")
  );
}

/**
 * ATIF content (a string or a list of parts) as conversation parts.
 *
 * An image with a web URL stays an image; any other part is kept as a
 * custom part, so nothing is dropped and nothing is fetched.
 */
function parts(value: unknown): Json[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) {
    throw new Error("Step content must be a string or a list of parts");
  }
  return value.map((part: unknown) => {
    if (!isRecord(part)) throw new Error("Step content parts must be objects");
    if (part.type === "text" && typeof part.text === "string") {
      return { type: "text", text: part.text };
    }
    const source = part.type === "image" ? recordOf(part.source) : {};
    const url = source.path;
    if (typeof url === "string" && /^https?:\/\//.test(url)) {
      return {
        type: "image",
        source: { type: "url", url },
        ...(source.media_type ? { media_type: source.media_type } : {}),
      };
    }
    return { type: "custom", kind: "atif:content", data: part };
  });
}

function message(role: unknown, content: unknown): Item {
  if (role !== "system" && role !== "user" && role !== "assistant") {
    throw new Error(`Unknown step source '${String(role)}'`);
  }
  return { type: "message", role, content: parts(content) };
}

/** What a step produced: its reasoning, its message and its tool calls. */
function stepOutput(step: Json): Item[] {
  const output: Item[] = [];
  if (step.reasoning_content != null) {
    output.push({ type: "reasoning", text: step.reasoning_content });
  }
  const source = required(step, "source");
  output.push(
    message(
      source === "agent" ? "assistant" : source,
      required(step, "message"),
    ),
  );
  for (const call of (step.tool_calls as Json[] | null) ?? []) {
    output.push({
      type: "tool_call",
      name: required(call, "function_name"),
      arguments: required(call, "arguments"),
      ...(call.tool_call_id ? { call_id: call.tool_call_id } : {}),
    });
  }
  return output;
}

/** The results a step's observation recorded. */
function observationResults(step: Json): Json[] {
  return (recordOf(step.observation).results as Json[] | null) ?? [];
}

/** The tool results a step's observation recorded. */
function stepResults(step: Json): Item[] {
  return observationResults(step).flatMap((source) => {
    const isError = recordOf(source.extra).is_error === true;
    if (source.content == null && !isError) return [];
    return [
      {
        type: "tool_result",
        output: source.content == null ? [] : parts(source.content),
        ...(isError ? { error: {} } : {}),
        ...(source.source_call_id ? { call_id: source.source_call_id } : {}),
      },
    ];
  });
}

/**
 * The context after a step: its output and results appended, or, at a
 * recorded context-management boundary, the context it replaced it with.
 */
function advance(history: Item[], step: Json, output: Item[]): Item[] {
  const management = recordOf(step.extra).context_management;
  if (management == null) return [...history, ...output, ...stepResults(step)];
  const boundary = isRecord(management) ? management.boundary : undefined;
  if (
    (boundary !== "replace" && boundary !== "append") ||
    step.source !== "system"
  ) {
    throw new Error("Unsupported context_management boundary");
  }
  const replacement = observationResults(step)
    .filter((result) => result.content != null)
    .map((result) => message("system", result.content));
  return boundary === "replace" ? replacement : [...history, ...replacement];
}

/**
 * The usage fields whose ATIF meaning is unambiguous. ATIF's completion
 * tokens include reasoning without a split, so they are left out.
 */
function usage(metrics: Json): Json {
  const result: Json = {};
  const cost = metrics.cost_usd;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
    result.total_cost_usd = cost;
  }
  const { prompt_tokens: prompt, cached_tokens: cached } = metrics;
  if (Number.isSafeInteger(cached) && (cached as number) >= 0) {
    result.cache_read_input_tokens = cached;
    if (
      Number.isSafeInteger(prompt) &&
      (prompt as number) >= (cached as number)
    ) {
      result.non_cached_input_tokens = (prompt as number) - (cached as number);
    }
  }
  return result;
}

const ISO_TIME =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * An ISO 8601 time in milliseconds since the epoch, or null. A time with no
 * offset is UTC. Times are sent in milliseconds, so finer digits are dropped.
 */
function parseTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = ISO_TIME.exec(value);
  if (!match) return null;
  const [, date, clock = "00:00", seconds = "00", fraction = "", offset = "Z"] =
    match;
  const millis = fraction.slice(0, 3).padEnd(3, "0");
  const zone =
    offset.toUpperCase() === "Z"
      ? "Z"
      : `${offset.slice(0, 3)}:${offset.slice(-2)}`;
  const parsed = Date.parse(`${date}T${clock}:${seconds}.${millis}${zone}`);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Each step's time, strictly increasing.
 *
 * Calls are ordered by time, so a step with no timestamp, or one no later
 * than the step before, is placed one millisecond after that step. Steps
 * before the first timestamp are placed just before it.
 */
function stepTimes(steps: Json[], start: unknown): string[] {
  let previous = parseTime(start);
  if (previous === null) {
    const index = steps.findIndex((step) => parseTime(step.timestamp) !== null);
    if (index !== -1) previous = parseTime(steps[index].timestamp)! - index - 1;
  }
  return steps.map((step) => {
    let current = parseTime(step.timestamp);
    if (previous !== null && (current === null || current <= previous)) {
      current = previous + 1;
    }
    current ??= Date.UTC(2000, 0, 1);
    previous = current;
    return new Date(current).toISOString();
  });
}

/** Whether a step is one model call. */
function isCall(step: Json): boolean {
  if (
    step.source !== "agent" ||
    step.is_copied_context === true ||
    step.llm_call_count === 0
  ) {
    return false;
  }
  if (step.llm_call_count != null && step.llm_call_count !== 1) {
    throw new Error(
      `Step ${String(step.step_id ?? "None")} records ${String(step.llm_call_count)} model calls in one step, which cannot be split`,
    );
  }
  return true;
}

/**
 * JSON with sorted keys and Python's default separators, so equal values
 * serialize alike and a trajectory's content hash matches the Python SDK's.
 * Numbers are the one exception: Python keeps `1.0` and writes `1e-07`, which
 * JavaScript reads as `1` and writes as `1e-7`.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(", ")}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}: ${canonicalJson(value[key])}`);
    return `{${entries.join(", ")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The conversation snapshot of an ATIF trajectory.
 *
 * Its `conversation_id` is derived from the trajectory's content, so the
 * same trajectory always becomes the same conversation. Returns null for a
 * trajectory with no steps, such as a placeholder for a missing one.
 *
 * @throws If the trajectory uses what this conversion does not support yet
 *   (recorded provider requests, subagent trajectories, several model calls
 *   in one step), or has steps but no model call.
 */
export function atifSnapshot(trajectory: Json): ConversationSnapshot | null {
  const steps = trajectory.steps;
  if (!Array.isArray(steps)) {
    throw new Error("An ATIF trajectory must have a list of steps");
  }
  if (steps.length === 0) return null;
  if (!steps.every(isRecord)) throw new Error("Steps must be objects");
  if (filled(trajectory.subagent_trajectories)) {
    throw new Error("Subagent trajectories are not supported yet");
  }

  const agent = recordOf(trajectory.agent);
  const tools = ((agent.tool_definitions as Json[] | null) || []).map((entry) =>
    Object.fromEntries(
      Object.entries(
        recordOf(filled(entry.function) ? entry.function : entry),
      ).filter(
        ([key, value]) =>
          ["name", "description", "parameters"].includes(key) && value != null,
      ),
    ),
  );
  const times = stepTimes(steps, recordOf(trajectory.extra).session_timestamp);

  const items: Item[] = [];
  const positions = new Map<string, number>();
  const position = (item: Item) => {
    const key = canonicalJson(item);
    let at = positions.get(key);
    if (at === undefined) {
      at = items.length;
      positions.set(key, at);
      items.push(item);
    }
    return at;
  };

  const calls: ConversationSnapshot["calls"] = [];
  let history: Item[] = [];
  steps.forEach((step, index) => {
    if ("llm_request" in recordOf(step.extra)) {
      throw new Error("Recorded provider requests are not supported yet");
    }
    const output = stepOutput(step);
    if (isCall(step)) {
      const model = step.model_name || agent.model_name;
      const callUsage = usage(recordOf(step.metrics));
      calls.push({
        call: {
          metadata: { atif_step_id: step.step_id ?? null },
          ...(model ? { model } : {}),
          ...(tools.length ? { tools } : {}),
          ...(Object.keys(callUsage).length ? { usage: callUsage } : {}),
        },
        input: history.map(position),
        output: output.map(position),
        started_at: times[index ? index - 1 : index],
        observed_at: times[index],
      });
    }
    history = advance(history, step, output);
  });
  if (calls.length === 0) throw new Error("The trajectory has no model calls");

  const digest = createHash("sha256")
    .update(canonicalJson(trajectory))
    .digest("hex");
  return { conversation_id: `atif-${digest.slice(0, 32)}`, items, calls };
}
