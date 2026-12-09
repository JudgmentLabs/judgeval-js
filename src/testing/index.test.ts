import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { JudgmentTracerProvider } from "../trace/JudgmentTracerProvider";
import { Tracer } from "../trace/Tracer";
import type { JudgmentApiClient } from "../internal/api/client";
import { Logger } from "../utils/logger";
import {
  NO_MATCH,
  TestEnvironmentsFactory,
  TestRunsFactory,
  TestSuitesFactory,
  cannedToolResult,
  currentEnvironment,
  mockable,
  useEnvironment,
} from "./index";

const client = {
  getBaseUrl: () => "https://api.example.com",
  getApiKey: () => "key",
  getOrganizationId: () => "org",
} as unknown as JudgmentApiClient;

function stubFetch(body: unknown) {
  const calls: { url: string; method: string; body?: string }[] = [];
  globalThis.fetch = mock((url: URL | string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      body: init?.body as string | undefined,
    });
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as unknown as typeof fetch;
  return calls;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("TestRunsFactory", () => {
  test("a read whose request fails is sent again; a write is not", async () => {
    let requests = 0;
    globalThis.fetch = mock(() => {
      if (++requests === 1)
        return Promise.reject(new TypeError("fetch failed"));
      return Promise.resolve(new Response('{"results":[]}', { status: 200 }));
    }) as unknown as typeof fetch;
    const runs = new TestRunsFactory(client, "p1", "proj");
    expect(await runs.results("r1")).toEqual({ results: [] } as never);

    requests = 0;
    await expect(runs.score("r1")).rejects.toThrow("fetch failed");
    expect(requests).toBe(1);
  });

  test("start posts the options to the test's runs", async () => {
    const calls = stubFetch({ run_id: "r1", test_suite_version: 2, cases: [] });
    await new TestRunsFactory(client, "p1", "proj").start("t1", {
      candidate: "abc123",
      stored_traces: true,
    });
    expect(calls).toEqual([
      {
        url: "https://api.example.com/v1/projects/p1/test-suites/t1/runs",
        method: "POST",
        body: JSON.stringify({ candidate: "abc123", stored_traces: true }),
      },
    ]);
  });

  test("start sends the baseline the run is compared against", async () => {
    const calls = stubFetch({ run_id: "r1", test_suite_version: 2, cases: [] });
    await new TestRunsFactory(client, "p1", "proj").start("t1", {
      candidate: "abc123",
      baseline: { candidate_prefix: "main-" },
    });
    expect(calls.map((call) => call.body)).toEqual([
      JSON.stringify({
        candidate: "abc123",
        baseline: { candidate_prefix: "main-" },
      }),
    ]);
  });

  test("compare reads the run's comparison, against another run when named", async () => {
    const calls = stubFetch({ run_id: "r2", baseline_run_id: "r1" });
    const runs = new TestRunsFactory(client, "p1", "proj");
    expect(await runs.compare("r2")).toEqual({
      run_id: "r2",
      baseline_run_id: "r1",
    } as never);
    await runs.compare("r2", "r0");
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.example.com/v1/projects/p1/test-suites/runs/r2/compare",
      "https://api.example.com/v1/projects/p1/test-suites/runs/r2/compare?baseline_run_id=r0",
    ]);
  });
});

test("cannedToolResult returns the first matching rule", () => {
  const definition = {
    tools: {
      lookup_order: [
        { match: { order_id: "A1", fields: ["status"] }, return: null },
        { match: { order_id: "A1" }, return: { status: "shipped" } },
        { match: { filter: { a: 1, b: [2] } }, return: "filtered" },
        { match: { note: null }, return: "noted" },
        { return: { error: "not found" } },
      ],
    },
  };
  const result = (toolName: string, args: Record<string, unknown>) =>
    cannedToolResult(definition, toolName, args);

  expect([
    result("lookup_order", { order_id: "A1", fields: ["status"] }),
    result("lookup_order", { order_id: "A1", fields: [] }),
    result("lookup_order", { filter: { b: [2], a: 1 } }),
    result("lookup_order", { filter: { a: 1, b: [2], c: 3 } }),
    result("lookup_order", { order_id: "B2" }),
    result("create_ticket", { order_id: "A1" }),
    result("toString", {}),
  ]).toEqual([
    null,
    { status: "shipped" },
    "filtered",
    { error: "not found" },
    { error: "not found" },
    NO_MATCH,
    NO_MATCH,
  ]);
});

test("cannedToolResult returns a copy that does not share the rule's objects", () => {
  const canned = { orders: [{ id: "A1" }] };
  const definition = { tools: { list_orders: [{ return: canned }] } };
  const result = cannedToolResult(definition, "list_orders", {});
  canned.orders[0].id = "changed";
  expect(result).toEqual({ orders: [{ id: "A1" }] });
});

describe("TestEnvironmentsFactory", () => {
  test("get reads one version from the test environments route", async () => {
    const calls = stubFetch({});
    await new TestEnvironmentsFactory(client, "p1", "proj").get("refunds", 2);
    expect(calls).toEqual([
      {
        url: "https://api.example.com/v1/projects/p1/test-environments/refunds/versions/2",
        method: "GET",
        body: undefined,
      },
    ]);
  });
});

describe("TestSuitesFactory", () => {
  test("repinChecks posts the judge and target version", async () => {
    const calls = stubFetch({ case_ids: [], skipped_case_ids: [] });
    await new TestSuitesFactory(client, "p1", "proj").repinChecks(
      "t1",
      "j1",
      2,
      1,
    );
    expect(calls).toEqual([
      {
        url: "https://api.example.com/v1/projects/p1/test-suites/t1/repin",
        method: "POST",
        body: JSON.stringify({
          judge_id: "j1",
          judge_major_version: 2,
          judge_minor_version: 1,
        }),
      },
    ]);
  });

  test("a missing project fails before calling the API", async () => {
    const calls = stubFetch({});
    const error = await new TestSuitesFactory(client, null, "proj")
      .list()
      .catch((e: Error) => e.message);
    expect({ error, calls }).toEqual({
      error: "Project 'proj' not found",
      calls: [],
    });
  });

  test("an id that leaves the test suites route is rejected", async () => {
    const calls = stubFetch({});
    const error = await new TestSuitesFactory(client, "p1", "proj")
      .delete("../../projects/p2")
      .catch((e: Error) => e.message);
    expect({ error, calls }).toEqual({
      error: "Invalid id in API path: /../../projects/p2",
      calls: [],
    });
  });
});

test("the offline-tests deprecation is logged once", async () => {
  // A fresh module copy, since other tests may already have logged it.
  const freshModule: string = "../offline-tests/deprecation?fresh";
  const { OFFLINE_TESTS_DEPRECATION, warnOfflineTestsDeprecated } =
    (await import(
      freshModule
    )) as typeof import("../offline-tests/deprecation");
  const warning = spyOn(Logger, "warning").mockImplementation(() => {});
  warnOfflineTestsDeprecated();
  warnOfflineTestsDeprecated();
  expect(warning.mock.calls).toEqual([[OFFLINE_TESTS_DEPRECATION]]);
  warning.mockRestore();
});

/** Answer each request by the first route whose text the URL ends with. */
function routeFetch(routes: Record<string, unknown>) {
  globalThis.fetch = mock((url: URL | string) => {
    const path = String(url).split("?")[0];
    const route = Object.keys(routes).find((key) => path.endsWith(key));
    return Promise.resolve(
      new Response(JSON.stringify(route ? routes[route] : {}), { status: 200 }),
    );
  }) as unknown as typeof fetch;
}

const environment = {
  tools: { lookup: [{ match: { q: "hi" }, return: { error: "down" } }] },
};

describe("TestRunsFactory.run", () => {
  const scored = { cases_total: 2, cases_scored: 2, cases_with_output: 2 };
  const started = {
    run_id: "r1",
    test_suite_version: 1,
    cases: [
      { case_id: "c1", input: "hi", headers: {}, environment: "env@1" },
      { case_id: "c2", input: "yo", headers: {}, environment: null },
    ],
    environments: { "env@1": { description: null, definition: environment } },
  };

  // run refuses to start without a tracer, so every test here has one. It has
  // no project, so it exports nothing but the spans the tests read.
  const provider = JudgmentTracerProvider.getInstance();
  const exporter = new InMemorySpanExporter();
  let tracer: Tracer;
  beforeAll(async () => {
    tracer = await Tracer.init({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
  });
  afterAll(async () => {
    provider.deregister(tracer);
    provider.restoreActive(null);
    await tracer._tracerProvider.shutdown();
  });

  test("refuses to start a run before a tracer is active", async () => {
    const calls = stubFetch({});
    provider.restoreActive(null);
    try {
      await expect(
        new TestRunsFactory(client, "p1", "proj").run("t1", () => {}),
      ).rejects.toThrow("Call Tracer.init before testRuns.run");
      expect(calls).toEqual([]);
    } finally {
      tracer.setActive();
    }
  });

  test("an observed mockable tool is traced with every argument", () => {
    const createTicket = Tracer.observe(
      mockable(function create_ticket(details: object, priority: string) {
        return [details, priority];
      }),
    );
    createTicket({ summary: "Refund" }, "high");
    const span = exporter.getFinishedSpans().slice(-1)[0];
    expect(span?.name).toBe("create_ticket");
    expect(JSON.parse(String(span?.attributes["judgment.input"]))).toEqual({
      details: { summary: "Refund" },
      priority: "high",
    });
  });

  test("plays each case in its environment and returns the scored results", async () => {
    const results = [{ case_id: "c1", passed: true, checks: [] }];
    routeFetch({
      "/t1/runs": started,
      "/runs/r1": scored,
      "/runs/r1/results": { results },
    });
    const seen: unknown[] = [];
    const progress: unknown[] = [];

    const finished = await new TestRunsFactory(client, "p1", "proj").run(
      "t1",
      (testCase, definition) => {
        seen.push([testCase.case_id, definition, currentEnvironment()]);
      },
      { onProgress: (...step) => progress.push(step) },
    );

    expect(seen).toEqual([
      ["c1", environment, environment],
      ["c2", null, null],
    ]);
    expect(progress).toEqual([
      ["ran", 0, 2],
      ["ran", 1, 2],
      ["ran", 2, 2],
      ["scored", 2, 2],
    ]);
    expect(finished).toEqual({
      run_id: "r1",
      summary: scored,
      results,
    } as never);
  });

  test("plays every case, then throws naming the first case that threw", async () => {
    routeFetch({ "/t1/runs": started });
    const played: string[] = [];
    const boom = new Error("boom");

    const run = new TestRunsFactory(client, "p1", "proj").run(
      "t1",
      (testCase) => {
        played.push(testCase.case_id);
        if (testCase.case_id === "c1") throw boom;
      },
    );

    await expect(run).rejects.toMatchObject({
      message: "runCase threw on 1 of 2 cases in run r1, first on case c1",
      cause: boom,
    });
    expect(played).toEqual(["c1", "c2"]);
  });

  test("url swaps the API host for the app's", () => {
    const runs = new TestRunsFactory(client, "p1", "proj");
    expect(runs.url("t1", "r1")).toBe(
      "https://app.example.com/org/org/project/p1/offline-tests/t1/runs/r1",
    );
  });
});

describe("mockable", () => {
  class ToolError extends Error {}
  const lookup = mockable(
    async function lookup(args: { q: string }) {
      return await Promise.resolve(`real:${args.q}`);
    },
    { raises: (message) => new ToolError(message) },
  );

  test("runs the tool outside a test environment and when no rule matches", async () => {
    expect(await lookup({ q: "hi" })).toBe("real:hi");
    expect(await useEnvironment(environment, () => lookup({ q: "yo" }))).toBe(
      "real:yo",
    );
    expect(lookup.name).toBe("lookup");
  });

  test("answers from the environment, throwing a canned error through raises", async () => {
    const canned = { tools: { lookup: [{ return: "canned" }] } };
    expect(await useEnvironment(canned, () => lookup({ q: "hi" }))).toBe(
      "canned",
    );
    await expect(
      useEnvironment(environment, () => lookup({ q: "hi" })),
    ).rejects.toEqual(new ToolError("down"));
  });
});
