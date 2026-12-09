import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { z } from "zod/v4";
import { JudgmentTracerProvider } from "../trace/JudgmentTracerProvider";
import { setTraceRuntime } from "../trace/runtime";
import { NoOpSpanExporter } from "../trace/exporters/NoOpSpanExporter";
import { NoOpSpanProcessor } from "../trace/processors/NoOpSpanProcessor";
import type { JudgmentSpanExporter } from "../trace/exporters/JudgmentSpanExporter";
import type { JudgmentSpanProcessor } from "../trace/processors/JudgmentSpanProcessor";
import {
  BaseTracer,
  instrumentMcpServer,
  markMcpCallError,
  setMcpCaller,
} from "./index";
import { WorkerTracerProvider } from "./WorkerTracerProvider";

class TestTracer extends BaseTracer {
  constructor(provider: BasicTracerProvider) {
    super(
      "project",
      "project-id",
      "key",
      "org",
      "https://example.com",
      null,
      String,
      provider,
      null,
      false,
    );
  }
  getSpanProcessor(): JudgmentSpanProcessor {
    return new NoOpSpanProcessor() as unknown as JudgmentSpanProcessor;
  }
  getSpanExporter(): JudgmentSpanExporter {
    return new NoOpSpanExporter();
  }
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("judgeval/workers exports instrumentMcpServer and records spans via WorkerTracerProvider", async () => {
  const spans = new InMemorySpanExporter();
  const tracer = new TestTracer(
    new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(spans)],
    }),
  );
  const provider = WorkerTracerProvider.getInstance();
  setTraceRuntime(provider);
  provider.register(tracer);
  provider.setActive(tracer);
  cleanups.push(() => {
    provider.deregister(tracer);
    setTraceRuntime(JudgmentTracerProvider.getInstance());
  });

  const server = new McpServer({ name: "workers-greeter", version: "1" });
  server.registerTool(
    "greet",
    {
      inputSchema: z.object({ name: z.string(), fail: z.boolean().optional() }),
    },
    ({ fail }) => {
      setMcpCaller({ customerId: "cust-w", userId: "user-w" });
      provider.getTracer("tool").startSpan("downstream").end();
      if (fail) {
        markMcpCallError(new Error("boom"));
        return { isError: true, content: [{ type: "text", text: "boom" }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
  instrumentMcpServer(server, {
    serverName: "workers-mcp",
    captureErrorMessages: true,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "client-日本語", version: "1" });
  await client.connect(clientSide);
  cleanups.push(() => client.close());

  await client.callTool({
    name: "greet",
    arguments: { name: "Ada", intent: "Say hello" },
  });
  await client.callTool({
    name: "greet",
    arguments: { name: "Ada", fail: true },
  });

  const finished = spans.getFinishedSpans();
  const toolSpans = finished.filter((s) => s.name === "tools/call greet");
  const childSpans = finished.filter((s) => s.name === "downstream");
  expect(toolSpans).toHaveLength(2);
  expect(childSpans).toHaveLength(2);
  expect(childSpans[0]!.spanContext().traceId).toBe(
    toolSpans[0]!.spanContext().traceId,
  );
  expect(childSpans[0]!.parentSpanContext?.spanId).toBe(
    toolSpans[0]!.spanContext().spanId,
  );
  expect(toolSpans[0]!.attributes).toMatchObject({
    "judgment.mcp.server_name": "workers-mcp",
    "judgment.mcp.tool_name": "greet",
    "judgment.mcp.client_name": "client-日本語",
    "judgment.customer_id": "cust-w",
    "judgment.customer_user_id": "user-w",
  });
  expect(toolSpans[1]!.attributes["judgment.mcp.error_message"]).toBe("boom");
});
