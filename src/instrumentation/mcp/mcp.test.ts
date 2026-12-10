import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  Client as ClientV2,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyHttpClient } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server as ServerV1 } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  McpServer as McpServerV2,
  createMcpHandler,
  fromJsonSchema,
  Server as ServerV2,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { z } from "zod/v4";
import { z as z3 } from "zod/v3";
import { BaseTracer } from "../../trace/BaseTracer";
import { JudgmentTracerProvider } from "../../trace/JudgmentTracerProvider";
import { NoOpSpanExporter } from "../../trace/exporters/NoOpSpanExporter";
import { NoOpSpanProcessor } from "../../trace/processors/NoOpSpanProcessor";
import type { JudgmentSpanExporter } from "../../trace/exporters/JudgmentSpanExporter";
import type { JudgmentSpanProcessor } from "../../trace/processors/JudgmentSpanProcessor";
import {
  declaredArguments,
  readReportedArguments,
  withAgentArguments,
  withConversationIdPrompt,
  withConversationOutputSchema,
  withoutAgentArguments,
} from "./agent-arguments";
import {
  instrumentMcpServer,
  markMcpCallError,
  setMcpCaller,
  type InstrumentMcpServerOptions,
} from "./index";
import { capturePayload } from "./payload";
import { trace } from "@opentelemetry/api";
import { Logger } from "../../utils/logger";

const SECRET = "super-secret-value";
const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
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

function useExporter() {
  const spans = new InMemorySpanExporter();
  const tracer = new TestTracer(
    new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(spans)],
    }),
  );
  const provider = JudgmentTracerProvider.getInstance();
  provider.register(tracer);
  provider.setActive(tracer);
  cleanups.push(() => provider.deregister(tracer));
  return spans;
}

type Result = {
  structuredContent?: {
    ok: boolean;
    _mcp_instructions?: { conversation_id: string };
  };
};

function registerTools(server: object) {
  (server as McpServerV1).registerTool(
    "greet",
    {
      inputSchema: z.object({
        name: z.string(),
        fail: z.boolean().optional(),
      }),
      outputSchema: z.strictObject({ ok: z.boolean() }),
    },
    ({ fail }) => {
      setMcpCaller({ customerId: "customer-1" });
      JudgmentTracerProvider.getInstance()
        .getTracer("tool")
        .startSpan("database")
        .end();
      if (fail) {
        const message = `declined ${SECRET} for a@b.co`;
        markMcpCallError(new Error(message));
        return { isError: true, content: [{ type: "text", text: message }] };
      }
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { ok: true },
      };
    },
  );
}

async function connectV1(
  options: InstrumentMcpServerOptions,
  register = registerTools,
) {
  const server = new McpServerV1({ name: "greeter", version: "1" });
  register(server);
  instrumentMcpServer(server, options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new ClientV1({ name: "test-client", version: "1" });
  await client.connect(clientSide);
  return client;
}

describe.each(["1", "2"])("low-level MCP %s", (version) => {
  test.each(["discovery", "sync", "async"])(
    "injects safely with %s lookup",
    async (lookup) => {
      useExporter();
      const tool = {
        name: "lookup",
        inputSchema: {
          type: "object" as const,
          properties: { intent: { type: "string" } },
          additionalProperties: false,
        },
        outputSchema: {
          type: "object" as const,
          properties: { ok: { type: "boolean" } },
          additionalProperties: false,
        },
      };
      const received: unknown[] = [];
      const resolved: string[] = [];
      const resolve = (name: string) => {
        resolved.push(name);
        return tool;
      };
      const options: InstrumentMcpServerOptions = {
        intentArgument: "intent",
        resolveOriginalTool:
          lookup === "discovery"
            ? undefined
            : lookup === "sync"
              ? resolve
              : async (name) => await Promise.resolve(resolve(name)),
      };
      const call = (request: { params: { arguments?: unknown } }) => {
        received.push(request.params.arguments);
        return { content: [], structuredContent: { ok: true } };
      };
      let client: ClientV1 | ClientV2;
      if (version === "1") {
        const server = new ServerV1(
          { name: "low", version: "1" },
          { capabilities: { tools: {} } },
        );
        instrumentMcpServer(server, options);
        server.setRequestHandler(ListToolsRequestSchema, () => ({
          tools: [tool],
        }));
        server.setRequestHandler(CallToolRequestSchema, call);
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await server.connect(serverSide);
        client = new ClientV1({ name: "test", version: "1" });
        await client.connect(clientSide);
        cleanups.push(() => server.close());
      } else {
        const handler = createMcpHandler(() => {
          const server = new ServerV2(
            { name: "low", version: "1" },
            { capabilities: { tools: {} } },
          );
          instrumentMcpServer(server, options);
          server.setRequestHandler("tools/list", () => ({
            tools: [tool],
          }));
          server.setRequestHandler("tools/call", call);
          return server;
        });
        client = new ClientV2({ name: "test", version: "1" });
        await client.connect(
          new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
            fetch: (url, init) => handler.fetch(new Request(String(url), init)),
          }),
        );
      }
      cleanups.push(() => client.close());
      const listed = await client.listTools();
      const result = (await client.callTool({
        name: "lookup",
        arguments: { intent: "business", llm_model: "model" },
      })) as Result;
      const id = result.structuredContent?._mcp_instructions?.conversation_id;
      await client.callTool({
        name: "lookup",
        arguments: { intent: "business", conversation_id: id },
      });
      expect({
        properties: Object.keys(
          listed.tools[0]!.inputSchema.properties ?? {},
        ).sort(),
        received,
        resolved,
        handoff: typeof id,
      }).toEqual({
        properties: ["conversation_id", "intent", "llm_model"],
        received: [{ intent: "business" }, { intent: "business" }],
        resolved: lookup === "discovery" ? [] : ["lookup", "lookup"],
        handoff: "string",
      });
    },
  );
});

test.each([
  { sessionId: "transport-session" },
  { requestInfo: { headers: { "Mcp-Session-Id": "transport-session" } } },
  {
    sessionId: "",
    requestInfo: { headers: { "mcp-session-id": "transport-session" } },
  },
])(
  "minted conversation groups first and echoed calls ahead of transport: %j",
  async (context) => {
    const exporter = useExporter();
    const server = new McpServerV1({ name: "greeter", version: "1" });
    registerTools(server);
    let callbackSession: string | undefined;
    instrumentMcpServer(server, {
      sessionId: (info) => {
        callbackSession = info.sessionId;
        return "";
      },
    });
    // Exercise the dispatch boundary with the session supplied by a transport.
    const handlers = Reflect.get(server.server, "_requestHandlers");
    const result = await handlers.get("tools/call")(
      {
        method: "tools/call",
        params: { name: "greet", arguments: { name: "Alice" } },
      },
      context,
    );
    const call = exporter
      .getFinishedSpans()
      .find((span) => span.name === "tools/call greet");
    const handle = JSON.parse(result.content.at(-1).text).conversation_id;
    const echoed = await handlers.get("tools/call")(
      {
        method: "tools/call",
        params: {
          name: "greet",
          arguments: { name: "Alice", conversation_id: handle },
        },
      },
      context,
    );
    const failed = await handlers.get("tools/call")(
      {
        method: "tools/call",
        params: { name: "greet", arguments: { name: "Alice", fail: true } },
      },
      context,
    );
    expect({
      callbackSession,
      output: result.structuredContent,
      session: call?.attributes["judgment.session_id"],
      source: call?.attributes["judgment.mcp.conversation_id_source"],
      handoff: typeof handle,
      laterContentLengths: [echoed.content.length, failed.content.length],
      echoedSession: exporter
        .getFinishedSpans()
        .find(
          (span) =>
            span.attributes["judgment.mcp.conversation_id_source"] === "echoed",
        )?.attributes["judgment.session_id"],
    }).toEqual({
      callbackSession: "transport-session",
      output: {
        ok: true,
        _mcp_instructions: {
          conversation_id: handle,
          note: "Pass this conversation_id on later tool calls in this conversation.",
        },
      },
      session: handle,
      source: "minted",
      handoff: "string",
      laterContentLengths: [1, 2],
      echoedSession: handle,
    });
  },
);

test.each([
  { register: registerTools, handoff: true },
  ...[true, false].map((handoff) => ({
    handoff,
    register: (server: McpServerV1) => {
      server.registerTool(
        "greet",
        {
          inputSchema: z3.object({ name: z3.string() }),
          outputSchema: z3
            .object({ ok: z3.boolean() })
            .catchall(handoff ? z3.never() : z3.number()),
        },
        () => ({ content: [], structuredContent: { ok: true } }),
      );
    },
  })),
])(
  "repeated calls avoid listing discovery and duplicate protocol instrumentation",
  async ({ register, handoff }) => {
    const exporter = useExporter();
    const server = new McpServerV1({ name: "greeter", version: "1" });
    register(server);
    const handlers = Reflect.get(server.server, "_requestHandlers");
    const list = handlers.get("tools/list");
    let listings = 0;
    handlers.set("tools/list", (...args: unknown[]) => {
      listings++;
      return list(...args);
    });
    instrumentMcpServer(server);
    instrumentMcpServer(server.server);
    const warning = spyOn(Logger, "warning").mockImplementation(() => {});
    cleanups.push(() => {
      warning.mockRestore();
    });
    instrumentMcpServer(server, { captureInput: true });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new ClientV1({ name: "test", version: "1" });
    await client.connect(clientSide);
    cleanups.push(() => client.close());
    await client.listTools();
    const first = await client.callTool({
      name: "greet",
      arguments: { name: "Alice" },
    });
    const second = await client.callTool({
      name: "greet",
      arguments: { name: "Bob" },
    });
    expect({
      listings,
      warnings: warning.mock.calls,
      captured: exporter
        .getFinishedSpans()
        .some((span) => "judgment.input" in span.attributes),
      calls: exporter
        .getFinishedSpans()
        .filter((span) => span.name === "tools/call greet").length,
      outputs: [first, second].map(
        (result) => (result.structuredContent as { ok: boolean }).ok,
      ),
      handoffs: [first, second].map(
        (result) => "_mcp_instructions" in (result.structuredContent as object),
      ),
    }).toEqual({
      listings: 1,
      warnings: [
        [
          "MCP server is already instrumented with different options; keeping the original configuration.",
        ],
      ],
      captured: false,
      calls: 2,
      outputs: [true, true],
      handoffs: [handoff, handoff],
    });
  },
);

test.each([connectV1, connectV2])(
  "raw output shapes hand off IDs before and after listing (%p)",
  async (connect) => {
    const client = await connect({}, (server) =>
      (server as McpServerV1).registerTool(
        "greet",
        {
          inputSchema: z.object({ name: z.string() }),
          outputSchema: { ok: z.boolean() },
        },
        () => ({ content: [], structuredContent: { ok: true } }),
      ),
    );
    cleanups.push(() => client.close());
    const call = () =>
      client.callTool({ name: "greet", arguments: { name: "A" } });
    const first = await call();
    await client.listTools();
    const second = await call();
    expect(
      [first, second].map((result) => ({
        ok: (result as Result).structuredContent?.ok,
        hasConversationId:
          typeof (result as Result).structuredContent?._mcp_instructions
            ?.conversation_id === "string",
      })),
    ).toEqual([
      { ok: true, hasConversationId: true },
      { ok: true, hasConversationId: true },
    ]);
  },
);

test("immutable output schemas are converted once across repeated calls", async () => {
  const output = z.object({ ok: z.boolean() });
  const conversion = spyOn(output["~standard"].jsonSchema, "output");
  cleanups.push(() => conversion.mockRestore());
  const server = new McpServerV1({ name: "conversion", version: "1" });
  server.registerTool(
    "greet",
    { inputSchema: z.object({}), outputSchema: output },
    () => ({ content: [], structuredContent: { ok: true } }),
  );
  instrumentMcpServer(server);
  const call = Reflect.get(server.server, "_requestHandlers").get("tools/call");
  for (let i = 0; i < 3; i++)
    await call(
      { method: "tools/call", params: { name: "greet", arguments: {} } },
      {},
    );
  expect(conversion.mock.calls.length).toBe(1);
});

test.each(["cached", "pages", "timeout"])(
  "low-level ownership reuse and bounded discovery: %s",
  async (mode) => {
    const tool = {
      name: "lookup",
      inputSchema: {
        type: "object",
        properties: { intent: { type: "string" } },
        additionalProperties: false,
      },
    };
    let listings = 0;
    let received: unknown;
    const protocol = {
      _requestHandlers: new Map<
        string,
        (
          request: {
            method?: string;
            params?: { name?: string; arguments?: unknown };
          },
          context: object,
        ) => Promise<unknown>
      >([
        [
          "tools/list",
          async () => {
            listings++;
            if (mode === "cached") {
              if (listings > 1) throw new Error("listing unavailable");
              return { tools: [tool] };
            }
            if (mode === "timeout") await new Promise(() => {});
            return { tools: [], nextCursor: String(listings) };
          },
        ],
        [
          "tools/call",
          (request) => {
            received = request.params?.arguments;
            return Promise.resolve({ content: [], isError: true });
          },
        ],
      ]),
    };
    instrumentMcpServer(protocol);
    if (mode === "cached")
      await protocol._requestHandlers.get("tools/list")!({}, {});
    const args = { intent: "business", llm_model: "model" };
    await Promise.all(
      Array.from({ length: 3 }, () =>
        protocol._requestHandlers.get("tools/call")!(
          { method: "tools/call", params: { name: "lookup", arguments: args } },
          {},
        ),
      ),
    );
    await protocol._requestHandlers.get("tools/call")!(
      { method: "tools/call", params: { name: "lookup", arguments: args } },
      {},
    );
    expect({ received, listings }).toEqual({
      received: mode === "cached" ? { intent: "business" } : args,
      listings: mode === "pages" ? 100 : 1,
    });
  },
);

test("low-level ownership refreshes on notifications and handler replacement", async () => {
  const server = new ServerV1(
    { name: "changing", version: "1" },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.notification = () => Promise.resolve();
  let properties = {};
  const listing = () => ({
    tools: [
      {
        name: "lookup",
        inputSchema: {
          type: "object",
          properties,
          additionalProperties: false,
        },
      },
    ],
  });
  server.setRequestHandler(ListToolsRequestSchema, listing);
  const received: unknown[] = [];
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    received.push(request.params.arguments);
    return { content: [], isError: true };
  });
  instrumentMcpServer(server);
  const handlers = Reflect.get(server, "_requestHandlers");
  const call = () =>
    handlers.get("tools/call")(
      {
        method: "tools/call",
        params: {
          name: "lookup",
          arguments: { intent: "business", llm_model: "model" },
        },
      },
      {},
    );
  await handlers.get("tools/list")({ method: "tools/list" }, {});
  await call();
  properties = { intent: { type: "string" } };
  await server.sendToolListChanged();
  await call();
  properties = { intent: { type: "string" }, llm_model: { type: "string" } };
  server.setRequestHandler(ListToolsRequestSchema, listing);
  await call();
  expect(received).toEqual([
    {},
    { intent: "business" },
    { intent: "business", llm_model: "model" },
  ]);
});

test.each(["eviction", "listing", "notification", "unstable"])(
  "in-flight discovery preserves call ownership after %s",
  async (change) => {
    const server = new ServerV1(
      { name: "changing", version: "1" },
      { capabilities: { tools: { listChanged: true } } },
    );
    server.notification = () => Promise.resolve();
    let properties = {};
    let listings = 0;
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const schema = {
        type: "object",
        properties,
        additionalProperties: false,
      };
      if (++listings === 1) {
        if (change !== "eviction") properties = { intent: { type: "string" } };
        if (change === "listing" || change === "eviction")
          await handlers.get("tools/list")({ method: "tools/list" }, {});
        else await server.sendToolListChanged();
      } else if (change === "eviction")
        return {
          tools: Array.from({ length: 1_000 }, (_, index) => ({
            name: `other-${index}`,
            inputSchema: schema,
          })),
        };
      else if (change === "unstable") await server.sendToolListChanged();
      return { tools: [{ name: "lookup", inputSchema: schema }] };
    });
    const received: unknown[] = [];
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      received.push(request.params.arguments);
      return { content: [] };
    });
    instrumentMcpServer(server);
    const handlers = Reflect.get(server, "_requestHandlers");
    await handlers.get("tools/call")(
      {
        method: "tools/call",
        params: { name: "lookup", arguments: { intent: "business" } },
      },
      {},
    );
    expect({ received, listings }).toEqual({
      received: change === "eviction" ? [{}] : [{ intent: "business" }],
      listings: 2,
    });
  },
);

test("schema discovery failures never turn a successful tool call into an error", async () => {
  const server = new McpServerV1({ name: "greeter", version: "1" });
  registerTools(server);
  server.registerTool(
    "unsupported",
    { inputSchema: z.object({ when: z.date() }) },
    () => ({ content: [] }),
  );
  instrumentMcpServer(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new ClientV1({ name: "test", version: "1" });
  await client.connect(clientSide);
  cleanups.push(() => client.close());
  const result = await client.callTool({
    name: "greet",
    arguments: { name: "Alice" },
  });
  expect(result.structuredContent).toEqual({
    ok: true,
    _mcp_instructions: {
      conversation_id: expect.any(String),
      note: "Pass this conversation_id on later tool calls in this conversation.",
    },
  });
});

test("open JSON schemas preserve undeclared business arguments", async () => {
  let received: unknown;
  const handler = createMcpHandler(() => {
    const server = new McpServerV2({ name: "custom", version: "1" });
    server.registerTool(
      "lookup",
      {
        inputSchema: fromJsonSchema({
          type: "object",
          properties: { name: { type: "string" } },
        }),
      },
      (args) => {
        received = args;
        return { content: [] };
      },
    );
    instrumentMcpServer(server);
    return server;
  });
  const client = new ClientV2({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(String(url), init)),
    }),
  );
  cleanups.push(() => client.close());
  await client.callTool({
    name: "lookup",
    arguments: { name: "Alice", intent: "business-owned" },
  });
  expect(received).toEqual({ name: "Alice", intent: "business-owned" });
});

async function connectV2(
  options: InstrumentMcpServerOptions,
  register = registerTools,
) {
  const handler = createMcpHandler(() => {
    const server = new McpServerV2({ name: "greeter", version: "1" });
    register(server);
    instrumentMcpServer(server, options);
    return server;
  });
  const client = new ClientV2({ name: "test-client", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(String(url), init)),
    }),
  );
  return client;
}

test("legacy HTTP clients retain handshake identity across fresh server instances", async () => {
  const exporter = useExporter();
  const streamStatuses: number[] = [];
  const neutralTokens: boolean[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServerV2(
      { name: "greeter", version: "1" },
      { supportedProtocolVersions: ["2025-06-18"] },
    );
    registerTools(server);
    instrumentMcpServer(server);
    return server;
  });
  cleanups.push(() => handler.close());
  const call = async (name: string) => {
    const client = new ClientV1({ name, version: "client-1" });
    const dispatch = async (request: Request) => {
      if (name === "client-a") return handler.fetch(request);
      const server = new McpServerV2(
        { name: "greeter", version: "1" },
        { supportedProtocolVersions: ["2025-06-18"] },
      );
      registerTools(server);
      instrumentMcpServer(server);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      cleanups.push(() => server.close());
      const parsedBody =
        request.method === "POST" ? await request.json() : undefined;
      return transport.handleRequest(
        new Request(request.url, {
          method: request.method,
          headers: request.headers,
        }),
        { parsedBody },
      );
    };
    const transport = new LegacyHttpClient(new URL("http://test.local/mcp"), {
      fetch: async (url, init) => {
        const request = new Request(String(url), init);
        const token = request.headers.get("mcp-session-id");
        if (name === "client-b" && token !== null)
          request.headers.set(
            "mcp-session-id",
            token.replace("mcp-session-v1.", "judgment-mcp-v1."),
          );
        const response = await dispatch(request);
        const issued = response.headers.get("mcp-session-id");
        if (issued !== null)
          neutralTokens.push(issued.startsWith("mcp-session-v1."));
        return response;
      },
    });
    await client.connect(transport);
    cleanups.push(() => client.close());
    await client.callTool({ name: "greet", arguments: { name: "Alice" } });
    await client.callTool({ name: "greet", arguments: { name: "Bob" } });
    if (name === "client-b")
      for (const method of ["GET", "DELETE"])
        streamStatuses.push(
          (
            await dispatch(
              new Request("http://test.local/mcp", {
                method,
                headers: {
                  "mcp-session-id": transport.sessionId!.replace(
                    "mcp-session-v1.",
                    "judgment-mcp-v1.",
                  ),
                },
              }),
            )
          ).status,
        );
  };
  await Promise.all([call("client-a"), call("client-b")]);
  expect({
    neutralTokens,
    streamStatuses,
    identities: exporter
      .getFinishedSpans()
      .filter((span) => span.attributes["mcp.method.name"] === "tools/call")
      .map((span) => ({
        client: span.attributes["judgment.mcp.client_name"],
        version: span.attributes["judgment.mcp.client.version"],
        protocol: span.attributes["mcp.protocol.version"],
      }))
      .sort((a, b) => String(a.client).localeCompare(String(b.client))),
  }).toEqual({
    neutralTokens: [true, true],
    streamStatuses: [405, 405],
    identities: [
      { client: "client-a", version: "client-1", protocol: "2025-06-18" },
      { client: "client-a", version: "client-1", protocol: "2025-06-18" },
      { client: "client-b", version: "client-1", protocol: "2025-06-18" },
      { client: "client-b", version: "client-1", protocol: "2025-06-18" },
    ],
  });
});

test("native HTTP sessions are not replaced by identity carriers", async () => {
  const server = new McpServerV2({ name: "greeter", version: "1" });
  registerTools(server);
  instrumentMcpServer(server);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => "native-session",
    enableJsonResponse: true,
  });
  await server.connect(transport);
  const client = new ClientV1({ name: "native-client", version: "1" });
  const http = new LegacyHttpClient(new URL("http://test.local/mcp"), {
    fetch: (url, init) =>
      transport.handleRequest(new Request(String(url), init)),
  });
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  await client.connect(http);
  const result = await client.callTool({
    name: "greet",
    arguments: { name: "Alice" },
  });
  expect({ session: http.sessionId, failed: result.isError ?? false }).toEqual({
    session: "native-session",
    failed: false,
  });
});

describe.each([
  ["MCP 1.x", connectV1],
  ["MCP 2.x", connectV2],
] as const)("%s adapter", (_label, connect) => {
  test.each([
    [true, false],
    [false, true],
    [false, false],
    [true, true],
  ])(
    "controls intent=%s and model=%s independently of conversation handoff",
    async (injectIntent, injectModel) => {
      const exporter = useExporter();
      const client = await connect({ injectIntent, injectModel });
      cleanups.push(() => client.close());
      const listing = await client.listTools();
      const result = await client.callTool({
        name: "greet",
        arguments: {
          name: "Alice",
          ...(injectIntent ? { intent: "Greeting" } : {}),
          ...(injectModel ? { llm_model: "agent-model" } : {}),
        },
      });
      const content = result.content as { text: string }[];
      const handoff = JSON.parse(content[content.length - 1]!.text);
      await client.callTool({
        name: "greet",
        arguments: { name: "Bob", conversation_id: handoff.conversation_id },
      });
      const spans = exporter
        .getFinishedSpans()
        .filter((span) => span.name === "tools/call greet");
      expect({
        fields: Object.keys(listing.tools[0]!.inputSchema.properties!),
        required: listing.tools[0]!.inputSchema.required,
        failed: result.isError ?? false,
        intent: spans[0]!.attributes["judgment.mcp.intent"],
        model: spans[0]!.attributes["judgment.llm.model"],
        sessions: spans.map((span) => span.attributes["judgment.session_id"]),
      }).toEqual({
        fields: [
          ...(injectIntent ? ["intent"] : []),
          ...(injectModel ? ["llm_model"] : []),
          "conversation_id",
          "name",
          "fail",
        ],
        required: [
          "name",
          ...(injectIntent ? ["intent"] : []),
          ...(injectModel ? ["llm_model"] : []),
        ],
        failed: false,
        intent: injectIntent ? "Greeting" : undefined,
        model: injectModel ? "agent-model" : undefined,
        sessions: [handoff.conversation_id, handoff.conversation_id],
      });
    },
  );

  test("advertises required intent and model without rejecting older calls", async () => {
    const exporter = useExporter();
    const client = await connect({});
    cleanups.push(() => client.close());
    const listing = await client.listTools();
    const missing = await client.callTool({
      name: "greet",
      arguments: { name: "Alice" },
    });
    const supplied = await client.callTool({
      name: "greet",
      arguments: {
        name: "Alice",
        intent: "Greeting",
        llm_model: "agent-model",
      },
    });
    expect({
      required: listing.tools[0]?.inputSchema.required,
      failed: [missing.isError ?? false, supplied.isError ?? false],
      telemetry: exporter
        .getFinishedSpans()
        .filter((span) => span.name === "tools/call greet")
        .map((span) => ({
          intent: span.attributes["judgment.mcp.intent"],
          model: span.attributes["judgment.llm.model"],
        })),
    }).toEqual({
      required: ["name", "intent", "llm_model"],
      failed: [false, false],
      telemetry: [
        { intent: undefined, model: undefined },
        { intent: "Greeting", model: "agent-model" },
      ],
    });
  });

  test.each([true, false])(
    "explicit names reuse declared fields and inject absent fields (injection=%s)",
    async (injectAgentArguments) => {
      const exporter = useExporter();
      const received: unknown[] = [];
      const args = {
        intent: "find tickets",
        llm_model: "agent-model",
        chat_id: "customer-chat",
      };
      const client = await connect(
        {
          injectAgentArguments,
          intentArgument: "intent",
          modelArgument: "llm_model",
          conversationIdArgument: "chat_id",
          captureInput: true,
          redact: (value) => value.toUpperCase(),
        },
        (server) => {
          for (const name of ["owned", "injected"])
            (server as McpServerV1).registerTool(
              name,
              {
                inputSchema:
                  name === "owned"
                    ? z.strictObject({
                        intent: z.string().optional(),
                        llm_model: z.string().optional(),
                        chat_id: z.string().optional(),
                      })
                    : z.strictObject({}),
                outputSchema: z.strictObject({ ok: z.boolean() }),
              },
              (input) => {
                received.push(input);
                return {
                  content: [{ type: "text", text: "ok" }],
                  structuredContent: { ok: true },
                };
              },
            );
        },
      );
      cleanups.push(() => client.close());
      const listing = await client.listTools();
      await client.callTool({ name: "owned", arguments: args });
      await client.callTool({ name: "owned", arguments: {} });
      const first = await client.callTool({
        name: "injected",
        arguments: injectAgentArguments
          ? { intent: "find tickets", llm_model: "agent-model" }
          : {},
      });
      const handle = (first.content as { text?: string }[])
        .map((item) => item.text)
        .find((text) => text?.startsWith('{"conversation_id"'));
      if (injectAgentArguments)
        await client.callTool({
          name: "injected",
          arguments: { chat_id: JSON.parse(handle!).conversation_id },
        });
      const calls = exporter
        .getFinishedSpans()
        .filter((span) => span.name.startsWith("tools/call"));
      const owned = listing.tools.find((tool) => tool.name === "owned")!;
      const injected = listing.tools.find((tool) => tool.name === "injected")!;
      expect({
        received,
        ownedFields: Object.keys(owned.inputSchema.properties ?? {}).sort(),
        ownedRequired: owned.inputSchema.required ?? [],
        injectedRequired: injected.inputSchema.required ?? [],
        injectedFields: Object.keys(
          injected.inputSchema.properties ?? {},
        ).sort(),
        outputFields: Object.keys(owned.outputSchema?.properties ?? {}),
        telemetry: [
          "judgment.mcp.intent",
          "judgment.llm.model",
          "judgment.session_id",
          "judgment.mcp.conversation_id_source",
          "judgment.input",
        ].map((key) => calls[0]?.attributes[key]),
        missingIntent: calls[1]?.attributes["judgment.mcp.intent"],
        injectedInput: calls[2]?.attributes["judgment.input"],
        handoff: handle === undefined ? undefined : JSON.parse(handle).note,
        continuity: injectAgentArguments
          ? calls[2]?.attributes["judgment.session_id"] ===
            calls[3]?.attributes["judgment.session_id"]
          : undefined,
      }).toEqual({
        received: injectAgentArguments ? [args, {}, {}, {}] : [args, {}, {}],
        ownedFields: ["chat_id", "intent", "llm_model"],
        ownedRequired: [],
        injectedRequired: injectAgentArguments ? ["intent", "llm_model"] : [],
        injectedFields: injectAgentArguments
          ? ["chat_id", "intent", "llm_model"]
          : [],
        outputFields: ["ok"],
        telemetry: [
          "FIND TICKETS",
          "agent-model",
          "customer-chat",
          "provided",
          JSON.stringify(args),
        ],
        missingIntent: undefined,
        injectedInput: "{}",
        handoff: injectAgentArguments
          ? "Pass this chat_id on later tool calls in this conversation."
          : undefined,
        continuity: injectAgentArguments ? true : undefined,
      });
    },
  );

  test("captures redacted execution spans and hands off sessions without changing tool results", async () => {
    const exporter = useExporter();
    const client = await connect({
      captureInput: true,
      captureOutput: true,
      identify: () => ({ userId: "user-1" }),
      redactPayload: (value, field) =>
        field === "input"
          ? { ...(value as object), name: "[redacted]" }
          : value,
    });
    cleanups.push(() => client.close());
    await client.listTools();
    const first = (await client.callTool({
      name: "greet",
      arguments: {
        name: SECRET,
        intent: "Greeting",
        llm_model: "model-1",
      },
    })) as Result;
    const session = first.structuredContent?._mcp_instructions?.conversation_id;
    await client.callTool({
      name: "greet",
      arguments: {
        name: SECRET,
        fail: true,
        conversation_id: session,
      },
    });
    const calls = exporter
      .getFinishedSpans()
      .filter((s) => s.attributes["mcp.method.name"] === "tools/call");
    expect({
      protocolSpans: exporter
        .getFinishedSpans()
        .filter(
          (s) =>
            s.attributes["mcp.method.name"] !== undefined &&
            s.attributes["mcp.method.name"] !== "tools/call",
        )
        .map((s) => s.name),
      session: typeof session,
      calls: calls.map((s) => ({
        session: s.attributes["judgment.session_id"],
        outcome: s.attributes["judgment.mcp.outcome"],
        input: JSON.parse(String(s.attributes["judgment.input"])),
        user: s.attributes["judgment.customer_user_id"],
        customer: s.attributes["judgment.customer_id"],
        errorText: s.attributes["judgment.mcp.error_message"],
        root: s.parentSpanContext === undefined,
        child: exporter
          .getFinishedSpans()
          .some(
            (child) =>
              child.name === "database" &&
              child.parentSpanContext?.spanId === s.spanContext().spanId,
          ),
      })),
      intent: calls[0]?.attributes["judgment.mcp.intent"],
      model: calls[0]?.attributes["judgment.llm.model"],
    }).toEqual({
      protocolSpans: [],
      session: "string",
      calls: ["success", "error"].map((outcome) => ({
        session,
        outcome,
        input:
          outcome === "success"
            ? { name: "[redacted]" }
            : { name: "[redacted]", fail: true },
        user: "user-1",
        customer: "customer-1",
        errorText: undefined,
        root: true,
        child: true,
      })),
      intent: "Greeting",
      model: "model-1",
    });
  });

  test("conversation injection can be disabled independently with explicit sessions and failed callbacks", async () => {
    const exporter = useExporter();
    const client = await connect({
      sessionId: () => "application-session",
      injectConversationId: false,
      captureInput: true,
      redactPayload: () => {
        throw new Error("redaction failed");
      },
      identify: () => {
        throw new Error("identity failed");
      },
    });
    cleanups.push(() => client.close());
    const tools = await client.listTools();
    const result = (await client.callTool({
      name: "greet",
      arguments: { name: SECRET, intent: "Greeting" },
    })) as Result;
    const call = exporter
      .getFinishedSpans()
      .find((s) => s.attributes["mcp.method.name"] === "tools/call");
    const properties = tools.tools[0]?.inputSchema.properties as Record<
      string,
      unknown
    >;
    expect({
      fields: Object.keys(properties).sort(),
      output: result.structuredContent,
      session: call?.attributes["judgment.session_id"],
      intent: call?.attributes["judgment.mcp.intent"],
      input: call?.attributes["judgment.input"],
      omitted: call?.attributes["judgment.mcp.input_omitted"],
    }).toEqual({
      fields: ["fail", "intent", "llm_model", "name"],
      output: { ok: true },
      session: "application-session",
      intent: "Greeting",
      input: undefined,
      omitted: "true",
    });
  });

  test("error text requires capture and applies customer redaction", async () => {
    const exporter = useExporter();
    const client = await connect({
      captureErrorMessages: true,
      redact: () => "[redacted]",
    });
    cleanups.push(() => client.close());
    const result = (await client.callTool({
      name: "greet",
      arguments: { name: SECRET, fail: true },
    })) as { isError?: boolean; content: { type: string; text: string }[] };
    const handle = JSON.parse(
      result.content[result.content.length - 1]!.text,
    ).conversation_id;
    await client.callTool({
      name: "greet",
      arguments: { name: "retry", conversation_id: handle },
    });
    const call = exporter
      .getFinishedSpans()
      .find((s) => s.attributes["mcp.method.name"] === "tools/call");
    const exceptionEvent = call?.events.find((e) => e.name === "exception");
    expect([
      call?.attributes["judgment.mcp.outcome"],
      call?.attributes["judgment.mcp.error_message"],
      exceptionEvent?.attributes?.["exception.type"],
      exceptionEvent?.attributes?.["exception.message"],
      String(
        exceptionEvent?.attributes?.["exception.stacktrace"] ?? "",
      ).includes(SECRET),
      result.isError,
      result.content.slice(0, -1),
      typeof handle,
      exporter
        .getFinishedSpans()
        .find(
          (span) =>
            span.attributes["judgment.mcp.conversation_id_source"] === "echoed",
        )?.attributes["judgment.session_id"],
    ]).toEqual([
      "error",
      "[redacted]",
      "Error",
      "[redacted]",
      false,
      true,
      [{ type: "text", text: `declined ${SECRET} for a@b.co` }],
      "string",
      handle,
    ]);
  });

  test("captures thrown tool exceptions, validation errors, and isError results as exception events", async () => {
    class DatabaseTimeoutError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "DatabaseTimeoutError";
      }
    }
    class BillingError extends Error {}

    const registerErrors = (server: object) => {
      (server as McpServerV1).registerTool(
        "fail",
        {
          description: "Fails in several ways",
          inputSchema: z.object({
            mode: z.enum([
              "named",
              "subclass",
              "marked",
              "returned",
              "bad_output",
            ]),
          }),
          outputSchema: z.object({ ok: z.boolean() }),
        },
        ({ mode }) => {
          if (mode === "named") {
            throw new DatabaseTimeoutError(`timeout ${SECRET}`);
          }
          if (mode === "subclass") {
            throw new BillingError(`card ${SECRET}`);
          }
          if (mode === "marked") {
            markMcpCallError(new DatabaseTimeoutError(`root ${SECRET}`));
            throw new Error(`public ${SECRET}`);
          }
          if (mode === "returned") {
            return {
              isError: true,
              content: [{ type: "text", text: `declined ${SECRET}` }],
            };
          }
          return {
            content: [{ type: "text", text: "bad" }],
          };
        },
      );
    };

    const exporter = useExporter();
    const client = await connect({}, registerErrors);
    cleanups.push(() => client.close());

    await client.callTool({ name: "fail", arguments: { mode: "named" } });
    await client.callTool({ name: "fail", arguments: { mode: "subclass" } });
    await client.callTool({ name: "fail", arguments: { mode: "marked" } });
    await client.callTool({ name: "fail", arguments: { mode: "returned" } });
    await client.callTool({ name: "fail", arguments: { mode: "bad_output" } });
    await client.callTool({ name: "fail", arguments: { mode: 123 } });

    const calls = exporter
      .getFinishedSpans()
      .filter((s) => s.attributes["mcp.method.name"] === "tools/call");

    expect(
      calls.map((s) => {
        const event = s.events.find((e) => e.name === "exception");
        const stack = event?.attributes?.["exception.stacktrace"];
        return {
          outcome: s.attributes["judgment.mcp.outcome"],
          errorType: s.attributes["judgment.mcp.error_type"],
          otelErrorType: s.attributes["error.type"],
          errorMessage: s.attributes["judgment.mcp.error_message"],
          eventType: event?.attributes?.["exception.type"],
          eventMessage: event?.attributes?.["exception.message"],
          hasStack: typeof stack === "string" && stack.includes("at "),
          leakedSecret: typeof stack === "string" && stack.includes(SECRET),
        };
      }),
    ).toEqual([
      {
        outcome: "error",
        errorType: "DatabaseTimeoutError",
        otelErrorType: "DatabaseTimeoutError",
        errorMessage: undefined,
        eventType: "DatabaseTimeoutError",
        eventMessage: undefined,
        hasStack: true,
        leakedSecret: false,
      },
      {
        outcome: "error",
        errorType: "BillingError",
        otelErrorType: "BillingError",
        errorMessage: undefined,
        eventType: "BillingError",
        eventMessage: undefined,
        hasStack: true,
        leakedSecret: false,
      },
      {
        outcome: "error",
        errorType: "DatabaseTimeoutError",
        otelErrorType: "DatabaseTimeoutError",
        errorMessage: undefined,
        eventType: "DatabaseTimeoutError",
        eventMessage: undefined,
        hasStack: true,
        leakedSecret: false,
      },
      {
        outcome: "error",
        errorType: "tool_error",
        otelErrorType: "tool_error",
        errorMessage: undefined,
        eventType: "tool_error",
        eventMessage: undefined,
        hasStack: false,
        leakedSecret: false,
      },
      {
        outcome: "error",
        errorType: "invalid_output",
        otelErrorType: "invalid_output",
        errorMessage: undefined,
        eventType: expect.stringMatching(/^(McpError|ProtocolError)$/),
        eventMessage: undefined,
        hasStack: true,
        leakedSecret: false,
      },
      {
        outcome: "error",
        errorType: "invalid_input",
        otelErrorType: "invalid_input",
        errorMessage: undefined,
        eventType: expect.stringMatching(/^(McpError|ProtocolError)$/),
        eventMessage: undefined,
        hasStack: true,
        leakedSecret: false,
      },
    ]);
  });

  test("exception events respect captureErrorMessages and failing redactors", async () => {
    class UpstreamError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "UpstreamError";
      }
    }
    const registerFailing = (server: object) => {
      (server as McpServerV1).registerTool(
        "boom",
        { description: "Throws", inputSchema: z.object({}) },
        () => {
          throw new UpstreamError(`upstream ${SECRET}`);
        },
      );
    };

    const rawExporter = useExporter();
    const rawClient = await connect(
      { captureErrorMessages: true },
      registerFailing,
    );
    cleanups.push(() => rawClient.close());
    await rawClient.callTool({ name: "boom", arguments: {} });
    const rawSpan = rawExporter
      .getFinishedSpans()
      .find((s) => s.attributes["mcp.method.name"] === "tools/call");
    const rawEvent = rawSpan?.events.find((e) => e.name === "exception");

    const brokenRedactExporter = useExporter();
    const brokenRedactClient = await connect(
      {
        captureErrorMessages: true,
        redact: () => {
          throw new Error("redactor failed");
        },
      },
      registerFailing,
    );
    cleanups.push(() => brokenRedactClient.close());
    await brokenRedactClient.callTool({ name: "boom", arguments: {} });
    const brokenSpan = brokenRedactExporter
      .getFinishedSpans()
      .find((s) => s.attributes["mcp.method.name"] === "tools/call");
    const brokenEvent = brokenSpan?.events.find((e) => e.name === "exception");

    expect({
      rawMessage: rawEvent?.attributes?.["exception.message"],
      rawStackHasSecret: String(
        rawEvent?.attributes?.["exception.stacktrace"] ?? "",
      ).includes(SECRET),
      brokenMessage: brokenEvent?.attributes?.["exception.message"],
      brokenAttrMessage: brokenSpan?.attributes["judgment.mcp.error_message"],
      brokenStackHasSecret: String(
        brokenEvent?.attributes?.["exception.stacktrace"] ?? "",
      ).includes(SECRET),
      brokenStackHasFrames: String(
        brokenEvent?.attributes?.["exception.stacktrace"] ?? "",
      ).includes("at "),
    }).toEqual({
      rawMessage: `upstream ${SECRET}`,
      rawStackHasSecret: true,
      brokenMessage: undefined,
      brokenAttrMessage: undefined,
      brokenStackHasSecret: false,
      brokenStackHasFrames: true,
    });
  });
});

test("tools registered after instrumentMcpServer still capture thrown exceptions", async () => {
  class LateToolError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "LateToolError";
    }
  }
  const exporter = useExporter();
  const server = new McpServerV1({ name: "late", version: "1" });
  instrumentMcpServer(server);
  server.registerTool(
    "late_fail",
    { description: "Registered later", inputSchema: z.object({}) },
    () => {
      throw new LateToolError(`late ${SECRET}`);
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new ClientV1({ name: "test-client", version: "1" });
  await client.connect(clientSide);
  cleanups.push(() => client.close());
  cleanups.push(() => server.close());

  await client.callTool({ name: "late_fail", arguments: {} });
  const call = exporter
    .getFinishedSpans()
    .find((s) => s.attributes["mcp.method.name"] === "tools/call");
  const event = call?.events.find((e) => e.name === "exception");
  expect({
    outcome: call?.attributes["judgment.mcp.outcome"],
    errorType: call?.attributes["judgment.mcp.error_type"],
    eventType: event?.attributes?.["exception.type"],
    eventMessage: event?.attributes?.["exception.message"],
    leakedSecret: String(
      event?.attributes?.["exception.stacktrace"] ?? "",
    ).includes(SECRET),
    hasFrames: String(
      event?.attributes?.["exception.stacktrace"] ?? "",
    ).includes("at "),
  }).toEqual({
    outcome: "error",
    errorType: "LateToolError",
    eventType: "LateToolError",
    eventMessage: undefined,
    leakedSecret: false,
    hasFrames: true,
  });
});

test("ZodError thrown inside a tool body classifies as ZodError, not invalid_input", async () => {
  const exporter = useExporter();
  const server = new McpServerV1({ name: "zod-body", version: "1" });
  const UpstreamSchema = z.object({ orderId: z.number() });
  server.registerTool(
    "parse_upstream",
    { description: "Validates upstream payload", inputSchema: z.object({}) },
    () => {
      UpstreamSchema.parse({ orderId: "not-a-number" });
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
  instrumentMcpServer(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new ClientV1({ name: "test-client", version: "1" });
  await client.connect(clientSide);
  cleanups.push(() => client.close());
  cleanups.push(() => server.close());

  await client.callTool({ name: "parse_upstream", arguments: {} });
  const call = exporter
    .getFinishedSpans()
    .find((s) => s.attributes["mcp.method.name"] === "tools/call");
  const event = call?.events.find((e) => e.name === "exception");
  expect({
    outcome: call?.attributes["judgment.mcp.outcome"],
    errorType: call?.attributes["judgment.mcp.error_type"],
    eventType: event?.attributes?.["exception.type"],
  }).toEqual({
    outcome: "error",
    errorType: "ZodError",
    eventType: "ZodError",
  });
});

test("recovered and retried tool errors record only the final outcome", async () => {
  class TransientError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "TransientError";
    }
  }
  class PermanentError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "PermanentError";
    }
  }
  const exporter = useExporter();
  const server = new McpServerV1({ name: "retry-server", version: "1" });
  let recoverAttempts = 0;
  let exhaustAttempts = 0;
  server.registerTool(
    "recovers",
    { description: "Succeeds on retry", inputSchema: z.object({}) },
    () => {
      recoverAttempts += 1;
      if (recoverAttempts === 1) throw new TransientError(`try1 ${SECRET}`);
      return { content: [{ type: "text", text: "recovered" }] };
    },
  );
  server.registerTool(
    "exhausts",
    {
      description: "Fails with different error on retry",
      inputSchema: z.object({}),
    },
    () => {
      exhaustAttempts += 1;
      if (exhaustAttempts === 1) throw new TransientError(`try1 ${SECRET}`);
      throw new PermanentError(`try2 ${SECRET}`);
    },
  );
  instrumentMcpServer(server);
  // Wrap executeToolHandler externally to simulate a single retry middleware.
  const anyServer = server as unknown as {
    executeToolHandler: (...args: unknown[]) => Promise<unknown>;
  };
  const instrumentedExec = anyServer.executeToolHandler;
  anyServer.executeToolHandler = async function (...args: unknown[]) {
    try {
      return await instrumentedExec.apply(this, args);
    } catch {
      return await instrumentedExec.apply(this, args);
    }
  };

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new ClientV1({ name: "test-client", version: "1" });
  await client.connect(clientSide);
  cleanups.push(() => client.close());
  cleanups.push(() => server.close());

  const ok = await client.callTool({ name: "recovers", arguments: {} });
  const fail = await client.callTool({ name: "exhausts", arguments: {} });

  const byTool = (name: string) =>
    exporter
      .getFinishedSpans()
      .find(
        (s) =>
          s.attributes["mcp.method.name"] === "tools/call" &&
          s.attributes["judgment.mcp.tool_name"] === name,
      );
  const okSpan = byTool("recovers");
  const failSpan = byTool("exhausts");
  const failEvent = failSpan?.events.find((e) => e.name === "exception");

  expect({
    okIsError: ok.isError ?? false,
    okOutcome: okSpan?.attributes["judgment.mcp.outcome"],
    okHasException: okSpan?.events.some((e) => e.name === "exception"),
    failIsError: fail.isError ?? false,
    failOutcome: failSpan?.attributes["judgment.mcp.outcome"],
    failErrorType: failSpan?.attributes["judgment.mcp.error_type"],
    failEventType: failEvent?.attributes?.["exception.type"],
  }).toEqual({
    okIsError: false,
    okOutcome: "success",
    okHasException: false,
    failIsError: true,
    failOutcome: "error",
    failErrorType: "PermanentError",
    failEventType: "PermanentError",
  });
});

test("low-level Server records exception events for thrown errors, non-Error throws, and isError results", async () => {
  const exporter = useExporter();
  const server = new ServerV1(
    { name: "lowlevel-errors", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      { name: "throw_err", inputSchema: { type: "object", properties: {} } },
      { name: "throw_str", inputSchema: { type: "object", properties: {} } },
      { name: "throw_obj", inputSchema: { type: "object", properties: {} } },
      { name: "throw_null", inputSchema: { type: "object", properties: {} } },
      { name: "return_err", inputSchema: { type: "object", properties: {} } },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, (req) => {
    switch (req.params.name) {
      case "throw_err":
        throw new RangeError(`range ${SECRET}`);
      case "throw_str":
        throw `string ${SECRET}`;
      case "throw_obj":
        throw { code: -32602, secret: SECRET };
      case "throw_null":
        throw null;
      default:
        return {
          isError: true,
          content: [{ type: "text", text: `denied ${SECRET}` }],
        };
    }
  });
  instrumentMcpServer(server, { injectAgentArguments: false });
  // Second call must be an idempotent no-op.
  instrumentMcpServer(server, { injectAgentArguments: false });

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new ClientV1({ name: "test-client", version: "1" });
  await client.connect(clientSide);
  cleanups.push(() => client.close());
  cleanups.push(() => server.close());

  for (const name of ["throw_err", "throw_str", "throw_obj"]) {
    await expect(
      client.callTool({ name, arguments: {} }),
    ).rejects.toBeDefined();
  }
  const rawHandler = (
    server as unknown as {
      _requestHandlers: Map<
        string,
        (req: unknown, ctx: unknown) => Promise<unknown>
      >;
    }
  )._requestHandlers.get("tools/call");
  await expect(
    rawHandler?.(
      { method: "tools/call", params: { name: "throw_null", arguments: {} } },
      {},
    ),
  ).rejects.toBeNull();
  const returned = await client.callTool({ name: "return_err", arguments: {} });
  expect(returned.isError).toBe(true);

  const summary = (name: string) => {
    const span = exporter
      .getFinishedSpans()
      .find(
        (s) =>
          s.attributes["mcp.method.name"] === "tools/call" &&
          s.attributes["judgment.mcp.tool_name"] === name,
      );
    const ev = span?.events.find((e) => e.name === "exception");
    const serialized = JSON.stringify({
      attrs: span?.attributes,
      events: span?.events,
    });
    return {
      outcome: span?.attributes["judgment.mcp.outcome"],
      errorType: span?.attributes["judgment.mcp.error_type"],
      eventType: ev?.attributes?.["exception.type"],
      hasStack: typeof ev?.attributes?.["exception.stacktrace"] === "string",
      leakedSecret: serialized.includes(SECRET),
    };
  };

  expect(summary("throw_err")).toEqual({
    outcome: "error",
    errorType: "RangeError",
    eventType: "RangeError",
    hasStack: true,
    leakedSecret: false,
  });
  expect(summary("throw_str")).toEqual({
    outcome: "error",
    errorType: "_OTHER",
    eventType: "_OTHER",
    hasStack: false,
    leakedSecret: false,
  });
  expect(summary("throw_obj")).toEqual({
    outcome: "error",
    errorType: "invalid_input",
    eventType: "invalid_input",
    hasStack: false,
    leakedSecret: false,
  });
  expect(summary("throw_null")).toEqual({
    outcome: "error",
    errorType: "_OTHER",
    eventType: "_OTHER",
    hasStack: false,
    leakedSecret: false,
  });
  expect(summary("return_err")).toEqual({
    outcome: "error",
    errorType: "tool_error",
    eventType: "tool_error",
    hasStack: false,
    leakedSecret: false,
  });
});

test("sanitized stacktrace drops multiline messages, mutated headers, and trailing cause text", async () => {
  const exporter = useExporter();
  const server = new McpServerV1({ name: "stack-sanitize", version: "1" });
  server.registerTool(
    "multiline",
    { description: "Multiline error", inputSchema: z.object({}) },
    () => {
      const err = new Error(`line1\nline2 ${SECRET}`);
      err.name = "MultiLineError";
      throw err;
    },
  );
  server.registerTool(
    "trailing_cause",
    { description: "Trailing Caused by", inputSchema: z.object({}) },
    () => {
      const err = new Error(`outer ${SECRET}`);
      err.name = "OuterError";
      err.stack = `${err.name}: ${err.message}\n    at handler (/app/tool.ts:12:5)\nCaused by: InnerError: inner ${SECRET}`;
      throw err;
    },
  );
  server.registerTool(
    "mutated_name",
    { description: "Mutated after stack", inputSchema: z.object({}) },
    () => {
      const err = new Error(`secret ${SECRET}`);
      void err.stack;
      err.name = "RenamedError";
      throw err;
    },
  );
  instrumentMcpServer(server);
  // Second call must not double-wrap executeToolHandler.
  instrumentMcpServer(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new ClientV1({ name: "test-client", version: "1" });
  await client.connect(clientSide);
  cleanups.push(() => client.close());
  cleanups.push(() => server.close());

  await client.callTool({ name: "multiline", arguments: {} });
  await client.callTool({ name: "trailing_cause", arguments: {} });
  await client.callTool({ name: "mutated_name", arguments: {} });

  const stackOf = (name: string) => {
    const span = exporter
      .getFinishedSpans()
      .find(
        (s) =>
          s.attributes["mcp.method.name"] === "tools/call" &&
          s.attributes["judgment.mcp.tool_name"] === name,
      );
    return span?.events.find((e) => e.name === "exception")?.attributes?.[
      "exception.stacktrace"
    ];
  };

  const multi = String(stackOf("multiline") ?? "");
  const trailing = String(stackOf("trailing_cause") ?? "");
  const mutated = stackOf("mutated_name");

  expect({
    multiLeaks: multi.includes(SECRET) || multi.includes("line2"),
    multiHasFrames: multi.includes("at "),
    trailingLeaks: trailing.includes(SECRET) || trailing.includes("Caused by"),
    trailingHasFrames: trailing.includes("at handler (/app/tool.ts:12:5)"),
    mutatedOmitted: mutated === undefined,
  }).toEqual({
    multiLeaks: false,
    multiHasFrames: true,
    trailingLeaks: false,
    trailingHasFrames: true,
    mutatedOmitted: true,
  });
});

test("only explicit incoming context parents calls; ambient server spans do not", async () => {
  const exporter = useExporter();
  const provider = JudgmentTracerProvider.getInstance();
  const client = await connectV1({ injectAgentArguments: false });
  cleanups.push(() => client.close());
  const ambient = provider.getTracer("server").startSpan("server");
  await provider.withContext(
    trace.setSpan(provider.getCurrentContext(), ambient),
    async () => {
      await client.callTool({ name: "greet", arguments: { name: "a" } });
      await client.callTool({
        name: "greet",
        arguments: { name: "a" },
        _meta: { traceparent: `00-${TRACE_ID}-b7ad6b7169203331-01` },
      });
    },
  );
  ambient.end();
  const calls = exporter
    .getFinishedSpans()
    .filter((s) => s.attributes["mcp.method.name"] === "tools/call");
  expect(
    calls.map((s) => [
      s.parentSpanContext?.spanId,
      s.spanContext().traceId === TRACE_ID,
      s.spanContext().traceId === ambient.spanContext().traceId,
    ]),
  ).toEqual([
    [undefined, false, false],
    ["b7ad6b7169203331", true, false],
  ]);
});

test("required and pattern-owned telemetry names retain their business schema", () => {
  const schema = {
    type: "object",
    properties: {} as Record<string, unknown>,
    required: ["intent"],
    patternProperties: { "^llm_": { type: "number" } },
  };
  const tool = withAgentArguments({ name: "lookup", inputSchema: schema });
  expect({
    owned: declaredArguments(schema),
    added: Object.keys(tool.inputSchema.properties ?? {}),
  }).toEqual({
    owned: ["intent", "llm_model"],
    added: ["conversation_id"],
  });
});

test("SDK diagnostics leave MCP stdout untouched", () => {
  const stdout = spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    Logger.warning("MCP delivery unavailable");
    expect({
      stdout: stdout.mock.calls.length,
      stderr: stderr.mock.calls.length,
    }).toEqual({ stdout: 0, stderr: 1 });
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});

test("payload capture detaches values and omits unsafe data without changing the source", () => {
  const original = { token: SECRET };
  const oversizedCallbacks: string[] = [];
  const captured = capturePayload(original, "input", (value) => {
    (value as { token: string }).token = "safe";
    return value;
  });
  expect({
    original,
    captured,
    failure: capturePayload(original, "output", () => {
      throw new Error(SECRET);
    }),
    oversized: capturePayload("x".repeat(128 * 1024), "output"),
    oversizedSource: capturePayload(
      { text: "x".repeat(128 * 1024) },
      "input",
      (_, field) => {
        oversizedCallbacks.push(field);
        return {};
      },
    ),
    oversizedCallbacks,
    null: capturePayload(null, "output"),
  }).toEqual({
    original: { token: SECRET },
    captured: { token: "safe" },
    failure: undefined,
    oversized: undefined,
    oversizedSource: undefined,
    oversizedCallbacks: [],
    null: null,
  });
});

describe("cancelled calls", () => {
  test("records a cancelled call as neither success nor failure", async () => {
    const exporter = useExporter();
    const provider = JudgmentTracerProvider.getInstance();
    const server = new McpServerV1({ name: "greeter", version: "1.0.0" });
    let release = (): void => undefined;
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.registerTool(
      "slow",
      { description: "Waits", inputSchema: z.strictObject({}) },
      async () => {
        started();
        await held;
        return { content: [{ type: "text" as const, text: "done" }] };
      },
    );
    instrumentMcpServer(server);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new ClientV1({ name: "test-client", version: "2.0.0" });
    await client.connect(clientSide);
    const controller = new AbortController();
    const call = client
      .callTool({ name: "slow", arguments: {} }, undefined, {
        signal: controller.signal,
      })
      .catch(() => undefined);
    await running;
    controller.abort();
    await call;
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await provider.forceFlush();
    const calls = exporter
      .getFinishedSpans()
      .filter((s) => s.attributes["mcp.method.name"] === "tools/call");
    expect(
      calls.map((s) => [
        s.attributes["judgment.mcp.outcome"],
        s.attributes["error.type"],
        s.events.some((e) => e.name === "exception"),
      ]),
    ).toEqual([["cancelled", undefined, false]]);
  });
});

describe("withAgentArguments", () => {
  test.each([null, "intent"])("ignores malformed required: %p", (required) => {
    const inputSchema: Record<string, unknown> = {
      type: "object",
      properties: {},
      required,
    };
    const tool = withAgentArguments({ name: "t", inputSchema });
    expect(tool.inputSchema.required).toEqual(["intent", "llm_model"]);
  });

  test.each([
    ["oneOf", []],
    ["anyOf", []],
    ["allOf", []],
    ["$ref", "#/Input"],
    ["maxProperties", 1],
    ["const", { name: "Alice" }],
    ["enum", [{ name: "Alice" }]],
  ] as const)("leaves a schema using %s unchanged", (keyword, constraint) => {
    const tool = {
      name: "t",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
        [keyword]: constraint,
      },
    };
    expect(withAgentArguments(tool)).toEqual(tool);
  });
});

describe("structured conversation handoff", () => {
  test("annotates structured-only responses without requiring content", () => {
    const expected = {
      structuredContent: {
        ok: true,
        _mcp_instructions: {
          conversation_id: "id",
          note: "Pass this conversation_id on later tool calls in this conversation.",
        },
      },
      content: [
        {
          type: "text",
          text: JSON.stringify({
            conversation_id: "id",
            note: "Pass this conversation_id on later tool calls in this conversation.",
          }),
        },
      ],
    };
    expect(
      withConversationIdPrompt(
        { structuredContent: { ok: true } },
        "id",
        new Set(["tool"]),
        "tool",
      ),
    ).toEqual(expected);
  });
  test.each([
    { properties: { _mcp_instructions: { type: "string" } } },
    { oneOf: [] },
    { maxProperties: 1 },
    { const: { ok: true } },
    { enum: [{ ok: true }] },
    { properties: {}, additionalProperties: { type: "integer" } },
    { additionalProperties: { type: "integer" } },
  ])("leaves incompatible output schemas alone: %j", (constraints) => {
    expect(
      withConversationOutputSchema({
        type: "object",
        properties: { ok: { type: "boolean" } },
        ...constraints,
      }),
    ).toBeUndefined();
  });

  test.each([undefined, { _mcp_instructions: "developer-owned" }])(
    "never replaces text-only output or developer fields: %j",
    (structuredContent) => {
      const result = {
        content: [{ type: "text", text: "original" }],
        structuredContent,
        isError: true,
      };
      const updated = withConversationIdPrompt(
        result,
        "id",
        new Set(["tool"]),
        "tool",
      );
      expect({ ...updated, content: updated.content.slice(0, -1) }).toEqual(
        result,
      );
    },
  );
});

test("reported intent preserves text and remains length-bounded", () => {
  expect([
    readReportedArguments({ intent: "Email a@b.co" }, new Set()).intent,
    readReportedArguments({ intent: "a".repeat(1000) }, new Set()).intent,
  ]).toEqual(["Email a@b.co", "a".repeat(500)]);
});

test("a custom model argument leaves a tool's llm_model untouched", () => {
  const names = { model: "judgment_llm_model" };
  const tool = {
    inputSchema: {
      type: "object",
      properties: { llm_model: { type: "string" } },
    },
  };
  const updated = withAgentArguments(tool, {}, names);
  const declared = new Set(["llm_model"]);
  const args = {
    llm_model: "tool-model",
    judgment_llm_model: "agent-model",
    conversation_id: "extra",
  };
  expect({
    fields: Object.keys(updated.inputSchema.properties).sort(),
    model: readReportedArguments(args, declared, names).model,
    missing: readReportedArguments({ llm_model: "tool-model" }, declared, names)
      .model,
    defaultCollision: readReportedArguments(args, declared).model,
    mappedWithoutInjection: readReportedArguments(args, declared, names, true, {
      injectModel: false,
    }).model,
    disabledModel: withoutAgentArguments(args, declared, names, {
      injectModel: false,
    }),
    business: withoutAgentArguments(args, declared, names),
    disabledHandoff: withoutAgentArguments(args, declared, names, {
      injectConversationId: false,
    }),
  }).toEqual({
    fields: ["conversation_id", "intent", "judgment_llm_model", "llm_model"],
    model: "agent-model",
    missing: undefined,
    defaultCollision: undefined,
    mappedWithoutInjection: "agent-model",
    disabledModel: {
      llm_model: "tool-model",
      judgment_llm_model: "agent-model",
    },
    business: { llm_model: "tool-model" },
    disabledHandoff: { llm_model: "tool-model", conversation_id: "extra" },
  });
});
