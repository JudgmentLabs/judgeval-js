import { dontThrow } from "../../../utils/dont-throw";
import { QueryRecorder, type AgentMessage, type Content } from "./query";

// Structural, so judgeval's public types don't depend on the Agent SDK. `never`
// lets the real `query`, with its specific prompt and options types, match.
type QueryFn = (params: {
  prompt: string | AsyncIterable<never>;
  options?: never;
}) => AsyncIterable<unknown>;

interface PromptMessage {
  uuid?: string;
  message?: { content?: Content };
}

type Params = {
  prompt: string | AsyncIterable<PromptMessage>;
  options?: { includePartialMessages?: boolean };
};
type Traced = AsyncIterable<AgentMessage> &
  Partial<AsyncIterator<AgentMessage>> & { close?: () => void };

type Step = IteratorResult<AgentMessage, unknown>;

/**
 * Pass `iterator`'s results through, recording each message and ending the
 * recorder when the iteration finishes, fails or is closed. Messages `hide`
 * matches are recorded but not passed on.
 */
function observe(
  iterator: AsyncIterator<AgentMessage>,
  recorder: QueryRecorder,
  hide: (message: AgentMessage) => boolean,
): Pick<AsyncIterator<AgentMessage>, "next" | "return" | "throw"> {
  const settle = async (step: Promise<Step>): Promise<Step> => {
    try {
      let result = await step;
      while (!result.done && hide(result.value)) {
        recorder.record(result.value);
        result = await iterator.next();
      }
      if (result.done) recorder.end();
      else recorder.record(result.value);
      return result;
    } catch (err) {
      recorder.end(err);
      throw err;
    }
  };
  return {
    next: (...args: [] | [unknown]) => settle(iterator.next(...args)),
    return: async (value?: unknown) => {
      try {
        return iterator.return
          ? await iterator.return(value)
          : { done: true, value };
      } finally {
        recorder.end();
      }
    },
    throw: (err?: unknown) => {
      recorder.end(err);
      return iterator.throw ? iterator.throw(err) : Promise.reject(err);
    },
  };
}

/** Record the user messages of a streamed prompt as they're sent. */
async function* observePrompt(
  prompt: AsyncIterable<PromptMessage>,
  recorder: QueryRecorder,
): AsyncGenerator<PromptMessage> {
  for await (const message of prompt) {
    // The SDK lists each turn's prompts by uuid, so give every prompt one.
    // Node 18 has no global Web Crypto by default; prompts then go unstamped.
    const uuid = message.uuid ?? globalThis.crypto?.randomUUID?.();
    const stamped = message.uuid || !uuid ? message : { ...message, uuid };
    recorder.prompt(stamped.message?.content, stamped.uuid);
    yield stamped;
  }
}

/**
 * Wrap the Claude Agent SDK's `query()` function so every query is sent to
 * Judgment.
 *
 * Each turn of a query becomes an `invoke_agent` span, with a
 * `generate_content` span per model response (model and token usage) and an
 * `execute_tool` span per tool call. A subagent's spans nest under the tool
 * call that started it, including a background subagent that outlives its
 * turn: its tool call ends when the task's `task_notification` arrives. The
 * `result` message ends the turn; its cost, turn count and duration are
 * recorded on the `invoke_agent` span.
 *
 * Spans carry the Agent SDK session ID as their Judgment session ID, so
 * resumed queries group into one session, unless the active trace already has
 * one set with `Tracer.setSessionId`.
 *
 * The final token usage of each model response only arrives in streaming
 * events, so the wrapper turns on `includePartialMessages`. Unless you set it
 * yourself, those `stream_event` messages are recorded and not passed on, so
 * you see the same messages as without the wrapper. The SDK streams no such
 * events for subagents, and doesn't emit a subagent's last response at all, so
 * a subagent's token usage is a lower bound. The SDK only forwards a
 * subagent's text when you set `forwardSubagentText: true`, so without it
 * the subagent's model spans show its tool calls but not its text.
 *
 * Images in prompts and tool results are recorded for Conversation View; a
 * base64 image over 1 MiB is recorded as a placeholder, to keep spans small.
 *
 * The returned query keeps all its methods (`interrupt()`, `setModel()`, …).
 *
 * @param query - `query` from `@anthropic-ai/claude-agent-sdk`.
 * @returns A traced `query` function with the same signature.
 *
 * @example
 * ```typescript
 * import { query as claudeQuery } from "@anthropic-ai/claude-agent-sdk";
 * import { Tracer, wrapClaudeAgentQuery } from "judgeval";
 *
 * const query = wrapClaudeAgentQuery(claudeQuery);
 * await Tracer.init({ projectName: "my-agent" });
 * for await (const message of query({ prompt: "List the files here" })) {
 *   // ...
 * }
 * ```
 */
export function wrapClaudeAgentQuery<T extends QueryFn>(query: T): T {
  const run = query as unknown as (params: Params) => Traced;
  const wrapped = (params: Params): Traced => {
    const recorder = dontThrow(
      "wrapClaudeAgentQuery",
      () => new QueryRecorder(),
    );
    if (!recorder) return run(params);

    if (typeof params.prompt === "string") recorder.prompt(params.prompt);
    else params = { ...params, prompt: observePrompt(params.prompt, recorder) };
    const wantsStream = params.options?.includePartialMessages === true;
    params = {
      ...params,
      options: { ...params.options, includePartialMessages: true },
    };
    const hide = (message: AgentMessage) =>
      !wantsStream && message.type === "stream_event";

    const result = run(params);
    dontThrow("wrapClaudeAgentQuery", () => {
      // `for await` reads from the object `[Symbol.asyncIterator]()` returns,
      // which for the SDK's Query is an inner generator, not the Query itself.
      const iterate = result[Symbol.asyncIterator].bind(result);
      result[Symbol.asyncIterator] = () => ({
        ...observe(iterate(), recorder, hide),
        [Symbol.asyncIterator]() {
          return this;
        },
      });
      // Direct `.next()` calls on the Query itself.
      if (typeof result.next === "function") {
        const own = observe(
          {
            next: result.next.bind(result),
            return: result.return?.bind(result),
            throw: result.throw?.bind(result),
          },
          recorder,
          hide,
        );
        Object.assign(result, own);
      }
      // `close()` stops the query without ending the iteration.
      if (typeof result.close === "function") {
        const close = result.close.bind(result);
        result.close = () => {
          try {
            close();
          } finally {
            recorder.end();
          }
        };
      }
    });
    return result;
  };
  return wrapped as unknown as T;
}
