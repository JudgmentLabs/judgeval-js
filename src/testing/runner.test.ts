import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Judgeval } from "../Judgeval";
import { runCli } from "./cli";
import { pull, push, status } from "./environments";
import { taskToml } from "./harbor";
import type {
  CaseFilter,
  CaseResult,
  EnvironmentDefinition,
  StartRunOptions,
} from "./index";
import {
  RunnerError,
  failedCheckLines,
  init,
  loadConfig,
  loadRun,
  report,
  runSuite,
  selectCases,
  selectSuites,
  summary,
} from "./runner";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "judgeval-test-"));
});
afterEach(() => rmSync(root, { recursive: true }));

const failedCase = {
  case_id: "c2",
  passed: false,
  checks: [
    {
      judge_id: "j1",
      judge_name: "Replied",
      op: "eq",
      expected: "Replied",
      judge_output: "Silent",
      passed: false,
      reason: "The agent said nothing",
      error_message: null,
    },
    { judge_id: "j2", op: "eq", expected: 1, passed: true },
    {
      judge_id: "j3",
      op: null,
      expected: null,
      judge_output: 0.4,
      passed: null,
    },
  ],
} as unknown as CaseResult;
const results = [
  { case_id: "c1", passed: true, checks: [] },
  failedCase,
  { case_id: "c3", passed: null, checks: [] },
] as unknown as CaseResult[];
const caseNames = new Map([["c2", "Greets back"]]);

describe("a suite's result", () => {
  test("summary lists counts, each failed check with its reason, and the links", () => {
    expect(
      summary("Baseline", results, caseNames, [["run", "https://app/r1"]]),
    ).toBe(
      [
        "Baseline: 1 passed, 1 failed, 1 with no pass condition, 3 total",
        "  FAILED Greets back",
        "    Replied: expected eq Replied, got Silent",
        "      The agent said nothing",
        "  Run: https://app/r1",
      ].join("\n"),
    );
  });

  test("report is the same as Markdown, linking a URL and quoting a bare ID", () => {
    expect(
      report("Baseline", results, caseNames, [
        ["run", "https://app/r1"],
        ["retry of failed cases", "r2"],
      ]),
    ).toBe(
      [
        "### Baseline: 1/3 passed ([run](https://app/r1), retry of failed cases `r2`)",
        "- **Greets back**",
        "  - Replied: expected eq `Replied`, got `Silent`",
        "    - The agent said nothing",
      ].join("\n"),
    );
  });

  test("failedCheckLines gives one case's failed checks as plain text", () => {
    expect(failedCheckLines(failedCase)).toEqual([
      "Replied: expected eq Replied, got Silent",
      "  The agent said nothing",
    ]);
  });

  test("a judge without a pass condition is listed only when it errored", () => {
    const errored = {
      ...failedCase,
      checks: [
        {
          judge_id: "j3",
          op: null,
          expected: null,
          passed: false,
          error_message: "Timed out",
        },
      ],
    } as unknown as CaseResult;

    expect(failedCheckLines(errored)).toEqual([
      "j3: expected a result, got Timed out",
    ]);
  });
});

describe(".judgment folder", () => {
  test("init writes both files and refuses to replace them", () => {
    init(root, "Demo", ["Baseline"]);

    expect(loadConfig(root)).toEqual({ project: "Demo", suites: ["Baseline"] });
    expect(existsSync(join(root, ".judgment/run.ts"))).toBe(true);
    expect(() => init(root, "Demo", [])).toThrow(RunnerError);
  });

  test("loadConfig says what is wrong with judgment.json", () => {
    expect(() => loadConfig(root)).toThrow(/Run `judgeval test init`/);
    mkdirSync(join(root, ".judgment"));
    writeFileSync(join(root, ".judgment/judgment.json"), '{"suites": "x"}');
    expect(() => loadConfig(root)).toThrow(/needs "project"/);
  });

  test("loadRun returns the exported run function, or says it is missing", async () => {
    mkdirSync(join(root, ".judgment"));
    await expect(loadRun(root)).rejects.toThrow(/No .judgment\/run.ts/);
    writeFileSync(
      join(root, ".judgment/run.mjs"),
      "export const run = (testCase) => testCase.input;",
    );
    const run = await loadRun(root);
    expect(run({ case_id: "c1", input: "hi", headers: {} }, null)).toBe("hi");
  });

  test("the command exits 2 with the reason when the folder is not set up", async () => {
    const cwd = process.cwd();
    process.chdir(root);
    try {
      expect(await runCli(["test", "run"])).toBe(2);
      expect(await runCli(["test", "nonsense"])).toBe(2);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("environment files", () => {
  /** A client whose test environments are held in memory, by name then version. */
  function fakeClient(published: Record<string, EnvironmentDefinition[]>) {
    const version = (name: string, number: number) => ({
      name,
      version: number,
      description: null,
      definition: published[name][number - 1],
    });
    return {
      testEnvironments: {
        list: () =>
          Promise.resolve({
            test_environments: Object.keys(published).map((name) =>
              version(name, published[name].length),
            ),
          }),
        get: (name: string, number: number) =>
          Promise.resolve(version(name, number)),
        create: (env: { name: string; definition: EnvironmentDefinition }) => {
          published[env.name] = [env.definition];
          return Promise.resolve(version(env.name, 1));
        },
        addVersion: (
          name: string,
          next: { definition: EnvironmentDefinition },
        ) => {
          published[name].push(next.definition);
          return Promise.resolve(version(name, published[name].length));
        },
      },
    } as unknown as Judgeval;
  }

  function writeEnvironment(name: string, data: unknown) {
    mkdirSync(join(root, ".judgment/environments"), { recursive: true });
    writeFileSync(
      join(root, `.judgment/environments/${name}.json`),
      JSON.stringify(data),
    );
  }

  test("push creates, adds a version, or leaves a file's environment unchanged", async () => {
    const published = {
      same: [{ seed: { a: 1, b: 2 } }],
      changed: [{ seed: { a: 1 } }],
    };
    writeEnvironment("same", { seed: { b: 2, a: 1 } });
    writeEnvironment("changed", { seed: { a: true } });
    writeEnvironment("new", { description: "New.", tools: {} });
    const lines: string[] = [];

    await push(fakeClient(published), root, [], (line) => lines.push(line));

    expect(lines).toEqual([
      "changed@2 added; cases that name changed@1 stay on it until you change them",
      "new@1 created",
      "same@1 unchanged",
    ]);
    expect(published).toEqual({
      same: [{ seed: { a: 1, b: 2 } }],
      changed: [{ seed: { a: 1 } }, { seed: { a: true } }],
      new: [{ tools: {} }],
    } as never);
  });

  test("push sends nothing when a file cannot be published", async () => {
    const published = {};
    writeEnvironment("good", { seed: {} });
    writeEnvironment("bad", { seeds: {} });

    await expect(
      push(fakeClient(published), root, [], () => {}),
    ).rejects.toThrow(/keys a test environment does not take: seeds/);
    expect(published).toEqual({});
  });

  test("status compares files with every published version", async () => {
    const client = fakeClient({
      behind: [{ seed: { v: 1 } }, { seed: { v: 2 } }],
      remote: [{ seed: {} }],
    });
    writeEnvironment("behind", { seed: { v: 1 } });
    writeEnvironment("local", { seed: {} });

    expect(await status(client, root)).toEqual([
      "behind: same as @1; Judgment has @2",
      "local: only local; push creates @1",
      "remote: only in Judgment (@1); pull writes it",
    ]);
  });

  test("pull writes the latest version and keeps a file that exists", async () => {
    const client = fakeClient({
      kept: [{ seed: { v: 2 } }],
      fresh: [{ tools: {} }],
    });
    writeEnvironment("kept", { seed: { v: 1 } });

    expect(await pull(client, root, [])).toEqual([
      "kept@1 skipped: .judgment/environments/kept.json exists (run `judgeval test env status` to compare)",
      "fresh@1 written to .judgment/environments/fresh.json",
    ]);
    const read = (name: string) =>
      JSON.parse(
        readFileSync(join(root, `.judgment/environments/${name}.json`), "utf8"),
      );
    expect(read("kept")).toEqual({ seed: { v: 1 } });
    expect(read("fresh")).toEqual({ tools: {} });
  });
});

test("a Harbor task passes credentials on by name, never by value", () => {
  expect(taskToml("c1", "judgment-test-demo", ["JUDGMENT_API_KEY"])).toContain(
    'JUDGMENT_API_KEY = "${JUDGMENT_API_KEY:-}"',
  );
});

test("a retry reruns only the failed cases, and a case that then passes counts as passed", async () => {
  const filters: unknown[] = [];
  const passed = (case_id: string) => ({ case_id, passed: true, checks: [] });
  const client = {
    testRuns: {
      url: () => null,
      run: (
        _suite: string,
        _runCase: unknown,
        options: { case_filter?: unknown },
      ) => {
        filters.push(options.case_filter);
        const retry = options.case_filter !== undefined;
        return Promise.resolve({
          run_id: retry ? "r2" : "r1",
          results: retry
            ? [passed("c2")]
            : [passed("c1"), failedCase, { ...failedCase, case_id: "c4" }],
        });
      },
    },
    testSuites: {
      listCases: () => Promise.resolve({ cases: [], next_offset: null }),
    },
  } as unknown as Judgeval;

  const result = await runSuite(
    client,
    "s1",
    "Baseline",
    (suiteId, _label, options) =>
      client.testRuns.run(suiteId, () => {}, options),
    true,
    {},
  );

  expect(filters).toEqual([
    undefined,
    { kind: "case_ids", case_ids: ["c2", "c4"] },
  ]);
  expect(result.failures).toBe(1);
  expect(result.text.split("\n")[0]).toBe(
    "Baseline: 2 passed, 1 failed, 3 total",
  );
});

test("with a baseline, the report compares each metric with it, or says there is none", async () => {
  const comparison = {
    run_id: "r1",
    baseline_run_id: "r0",
    cases_compared: 2,
    pass_rate: { value: 0.625, baseline_value: 0.5 },
    metrics: [
      {
        name: "judgment.cost_usd",
        rollup: "sum",
        cases_compared: 2,
        value: 0.0123,
        baseline_value: 0.01,
        delta: 0.0023,
        delta_pct: 0.125,
      },
      {
        name: "cost_usd",
        rollup: "sum",
        cases_compared: 2,
        value: 0.0123,
        baseline_value: 0.01,
        delta: 0.0023,
        delta_pct: 0.125,
      },
      {
        name: "judgment.tool_calls",
        rollup: "mean",
        cases_compared: 2,
        value: 5,
        baseline_value: 4,
        delta: 1,
        delta_pct: 0.25,
      },
      {
        name: "tool_calls",
        rollup: "mean",
        cases_compared: 2,
        value: 6,
        baseline_value: 4,
        delta: 2,
        delta_pct: 0.5,
      },
      {
        name: "P(success | retry)",
        rollup: "mean",
        cases_compared: 2,
        value: 2.5,
        baseline_value: 0,
        delta: 2.5,
        delta_pct: null,
      },
    ],
    newly_failing: ["c2"],
    newly_passing: [],
    cases: [],
  };
  const suite = (baselineRunId: string | null) =>
    ({
      testRuns: {
        url: (_suite: string, runId: string) => `https://app/runs/${runId}`,
        get: () => {
          lookups++;
          return Promise.resolve({ baseline_run_id: baselineRunId });
        },
        compare: (runId: string) =>
          Promise.resolve(runId === "r1" ? comparison : undefined),
      },
      testSuites: {
        listCases: () =>
          Promise.resolve({
            cases: [{ case_id: "c2", name: "Greets back" }],
            next_offset: null,
          }),
      },
    }) as unknown as Judgeval;
  let lookups = 0;
  const playRun = () =>
    Promise.resolve({
      run_id: "r1",
      results: [{ case_id: "c1", passed: true, checks: [] }, failedCase],
    });
  const options = { baseline: { candidate_prefix: "main-" } };

  const compared = await runSuite(
    suite("r0"),
    "s1",
    "Baseline",
    playRun as never,
    false,
    options,
  );
  const none = await runSuite(
    suite(null),
    "s1",
    "Baseline",
    playRun as never,
    false,
    options,
  );

  expect(compared.markdown).toBe(
    [
      "### Baseline: 1/2 passed ([run](https://app/runs/r1))",
      "- **Greets back**",
      "  - Replied: expected eq `Replied`, got `Silent`",
      "    - The agent said nothing",
      "",
      "Compared with the [baseline run](https://app/runs/r0) over 2 cases:",
      "",
      "| Metric | This run | Baseline | Change |",
      "|---|---|---|---|",
      "| Pass rate | 63% | 50% | +13 pts |",
      "| judgment.cost_usd (sum) | 0.0123 | 0.01 | +13% |",
      "| judgment.tool_calls (mean) | 5 | 4 | +25% |",
      "| tool_calls (mean) | 6 | 4 | +50% |",
      "| P(success \\| retry) (mean) | 2.5 | 0 | +2.5 |",
      "",
      "Newly failing: Greets back",
    ].join("\n"),
  );
  expect(none.markdown).toBe(
    [
      "### Baseline: 1/2 passed ([run](https://app/runs/r1))",
      "- **Greets back**",
      "  - Replied: expected eq `Replied`, got `Silent`",
      "    - The agent said nothing",
      "",
      "No baseline run to compare with yet.",
    ].join("\n"),
  );
  const head = [
    "Baseline: 1 passed, 1 failed, 2 total",
    "  FAILED Greets back",
    "    Replied: expected eq Replied, got Silent",
    "      The agent said nothing",
    "  Run: https://app/runs/r1",
  ];
  expect(compared.text).toBe(
    [
      ...head,
      "  Compared with the baseline run over 2 cases: https://app/runs/r0",
      "    Pass rate: 63% (baseline 50%, +13 pts)",
      "    judgment.cost_usd (sum): 0.0123 (baseline 0.01, +13%)",
      "    judgment.tool_calls (mean): 5 (baseline 4, +25%)",
      "    tool_calls (mean): 6 (baseline 4, +50%)",
      "    P(success | retry) (mean): 2.5 (baseline 0, +2.5)",
      "    Newly failing: Greets back",
    ].join("\n"),
  );
  expect(none.text).toBe(
    [...head, "  No baseline run to compare with yet."].join("\n"),
  );

  lookups = 0;
  await runSuite(suite("r0"), "s1", "Baseline", playRun as never, false, {
    baseline: undefined,
  });
  expect(lookups).toBe(0);
});

/** A client whose suites each have these [ID, name] cases, a page each. */
function suiteCases(...cases: [string, string][]): Judgeval {
  return {
    testSuites: {
      list: () =>
        Promise.resolve({
          test_suites: [
            { test_suite_id: "t1", name: "Baseline" },
            { test_suite_id: "t2", name: "Other" },
          ],
          next_offset: null,
        }),
      listCases: (_suite: string, { offset }: { offset: number }) =>
        Promise.resolve({
          cases: cases.slice(offset, offset + 1).map(([case_id, name]) => ({
            case_id,
            name,
          })),
          next_offset: offset + 1 < cases.length ? offset + 1 : null,
        }),
    },
  } as unknown as Judgeval;
}

const caseIds = (case_ids: string[]): CaseFilter => ({
  kind: "case_ids",
  case_ids,
});

describe("--case and --limit", () => {
  test("pick cases by ID or name in the suite's order, then the first limit", async () => {
    const client = suiteCases(
      ["c1", "Refund"],
      ["c2", "Exchange"],
      ["c3", "Refund late"],
    );
    const select = (wanted: string[], limit?: number) =>
      selectCases(client, "t1", "Baseline", wanted, limit);

    expect(await select([])).toBeUndefined();
    expect(await select(["Refund late", "c1"])).toEqual(caseIds(["c1", "c3"]));
    expect(await select([], 2)).toEqual(caseIds(["c1", "c2"]));
    expect(await select(["c3", "Exchange", "c1"], 2)).toEqual(
      caseIds(["c1", "c2"]),
    );
    expect(
      await selectCases(suiteCases(), "t1", "Baseline", [], 3),
    ).toBeUndefined();
  });

  test("refuse an unknown case and a name two cases share", async () => {
    const client = suiteCases(["c1", "Refund"], ["c2", "Refund"]);

    await expect(
      selectCases(client, "t1", "Baseline", ["c1", "Nope"], undefined),
    ).rejects.toThrow(
      new RunnerError(
        'No case with the name or ID "Nope" in the test suite "Baseline".',
      ),
    );
    await expect(
      selectCases(client, "t1", "Baseline", ["Refund"], undefined),
    ).rejects.toThrow(
      new RunnerError(
        '2 cases are named "Refund" in the test suite "Baseline". Pass one by its ID: c1, c2.',
      ),
    );
  });

  test("apply to every suite, as each one's run options", async () => {
    const client = suiteCases(["c1", "Refund"], ["c2", "Exchange"]);

    expect(await selectSuites(client, ["t1", "Other"], ["c2"], 1)).toEqual([
      ["t1", "Baseline", caseIds(["c2"])],
      ["t2", "Other", caseIds(["c2"])],
    ]);
    expect(await selectSuites(client, ["t1"], [], undefined)).toEqual([
      ["t1", "Baseline", undefined],
    ]);
  });

  test("a retry stays among the picked cases", async () => {
    const filters: unknown[] = [];
    const client = {
      testRuns: { url: () => null },
      testSuites: {
        listCases: () => Promise.resolve({ cases: [], next_offset: null }),
      },
    } as unknown as Judgeval;

    const result = await runSuite(
      client,
      "t1",
      "Baseline",
      (_suiteId, _label, options) => {
        filters.push(options.case_filter);
        const retry = filters.length > 1;
        return Promise.resolve({
          run_id: retry ? "r2" : "r1",
          results: (retry
            ? [{ case_id: "c2", passed: true, checks: [] }]
            : [
                { case_id: "c1", passed: true, checks: [] },
                failedCase,
              ]) as CaseResult[],
        });
      },
      true,
      { case_filter: { kind: "case_ids", case_ids: ["c1", "c2"] } },
    );

    expect(filters).toEqual([caseIds(["c1", "c2"]), caseIds(["c2"])]);
    expect(result.failures).toBe(0);
  });

  test("the command starts the run with only the picked cases and the baseline", async () => {
    init(root, "support-agent", ["Baseline"]);
    writeFileSync(
      join(root, ".judgment", "run.ts"),
      "export function run() {}\n",
    );
    const started: StartRunOptions[] = [];
    const client = suiteCases(["c1", "Refund"], ["c2", "Exchange"]);
    Object.assign(client, {
      testRuns: {
        url: () => null,
        get: () => Promise.resolve({ baseline_run_id: null }),
        run: (_suite: string, _runCase: unknown, options: StartRunOptions) => {
          started.push(options);
          return Promise.resolve({ run_id: "r1", results: [] });
        },
      },
    });
    const create = spyOn(Judgeval, "create").mockResolvedValue(client);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const picked = ["--case", "Exchange", "--case", "c1", "--limit", "1"];
      picked.push("--baseline", "main-");
      expect(await runCli(["test", "run", ...picked])).toBe(0);
      expect(await runCli(["test", "run", "--case", "Nope"])).toBe(2);
    } finally {
      process.chdir(cwd);
      create.mockRestore();
      log.mockRestore();
    }

    expect(
      started.map((options) => [options.case_filter, options.baseline]),
    ).toEqual([[caseIds(["c1"]), { candidate_prefix: "main-" }]]);
  });
});
