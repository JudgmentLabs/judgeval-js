import type { OpenAI } from "openai";
import { wrapAnthropicManagedAgents } from "./llm/anthropic-managed-agents";
import { wrapClaudeAgentQuery } from "./llm/claude-agent-sdk";
import { traceGrokAgent } from "./llm/grok-agent-sdk";
import { judgmentTracingProcessor } from "./llm/openai-agents";
import { wrapOpenAI } from "./llm/openai";

export {
  judgmentTracingProcessor,
  traceGrokAgent,
  wrapAnthropicManagedAgents,
  wrapClaudeAgentQuery,
  wrapOpenAI,
};

/**
 * Wrap a supported LLM client to add automatic tracing.
 *
 * Currently supports OpenAI clients. Detects the client type
 * automatically and applies the appropriate instrumentation.
 *
 * @param client - An OpenAI client instance.
 * @returns The same client instance, instrumented in-place.
 *
 * @example
 * ```typescript
 * import OpenAI from "openai";
 * import { wrap } from "judgeval";
 *
 * const client = wrap(new OpenAI());
 * ```
 */
export function wrap<T extends OpenAI>(client: T): T {
  return wrapOpenAI(client);
}
