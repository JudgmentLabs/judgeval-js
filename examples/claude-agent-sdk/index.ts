import { query as claudeQuery } from "@anthropic-ai/claude-agent-sdk";
import { Tracer, wrapClaudeAgentQuery } from "judgeval";

const query = wrapClaudeAgentQuery(claudeQuery);

async function main() {
  await Tracer.init({ projectName: "default_project" });

  for await (const message of query({
    prompt:
      "Use a subagent to count the files in this directory by running `ls -1 | wc -l`, then tell me the count.",
    options: {
      allowedTools: ["Agent", "Bash(ls:*)", "Bash(wc:*)"],
      permissionMode: "dontAsk",
      maxTurns: 10,
    },
  })) {
    if (message.type === "result" && message.subtype === "success") {
      console.log(message.result);
    }
  }

  await Tracer.forceFlush();
  await Tracer.shutdown();
}

main().catch(console.error);
