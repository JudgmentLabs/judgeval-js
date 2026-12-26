import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type { JudgmentApiClient } from "../internal/api/client";
import type { components } from "../internal/api/schema";
import { JudgevalAPIError } from "../sql/client";
import { getTraceRuntime } from "../trace/runtime";
import { Tracer } from "../trace/Tracer";
import { Logger } from "../utils/logger";
import { pLimit } from "../utils/p-limit";
import { retry } from "../utils/retry";
import { sleep } from "../utils/sleep";

/** How a judge's output must compare to `expected` for the check to pass. */
export type CheckOp =
  | "eq"
  | "ne"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "in"
  | "not_in";

/** One judge to run on a case's trace, keyed by judge id in `expected`. */
export interface CaseCheck {
  judge_major_version: number;
  judge_minor_version: number;
  op: CheckOp;
  /** The golden value; a list for `in` and `not_in`. */
  expected: unknown;
  /** Why the check expects this value, shown next to its verdict. Judges never read it. */
  rationale?: string;
}

export interface TestCaseInput {
  /** What the agent gets. */
  input: unknown;
  /** The case's checks, keyed by lowercase judge id. */
  expected?: Record<string, CaseCheck>;
  name?: string | null;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface TestCase extends Required<TestCaseInput> {
  case_id: string;
  version_added: number;
}

export interface TestSuite {
  test_suite_id: string;
  name: string;
  description: string | null;
  labels: string[];
  /** The latest published version; 0 before the first publish. */
  version: number;
  created_at: string;
  updated_at: string;
}

export type CaseFilter =
  | { kind: "all" }
  | { kind: "tags"; tags: string[] }
  | { kind: "case_ids"; case_ids: string[] }
  | { kind: "last_failures"; run_id: string };

/** One canned tool result: `return` answers a call whose arguments include `match`. */
export interface EnvironmentToolRule {
  /** Arguments a call must have for the rule to answer it; omit to answer every call. */
  match?: Record<string, unknown>;
  /** What the tool returns in place of running. */
  return: unknown;
}

/** What a test environment holds: data only, never code. */
export interface EnvironmentDefinition {
  /** Canned results by tool name; the first rule that matches a call answers it. */
  tools?: Record<string, EnvironmentToolRule[]>;
  /** Starting data, in whatever shape your test runner applies before a case. */
  seed?: Record<string, unknown>;
}

export interface StartedEnvironment {
  description: string | null;
  definition: EnvironmentDefinition;
}

export interface StartedCase {
  case_id: string;
  input: unknown;
  /** Headers that tag a deployed agent's trace with this run and case. */
  headers: Record<string, string>;
  /**
   * The test environment the case names in `metadata.environment`, as
   * `name@version` and a key of the run's `environments`; `null` when it names
   * none. Present only when test environments are enabled.
   */
  environment?: string | null;
}

export interface StartedRun {
  run_id: string;
  test_suite_version: number;
  /** Run the agent once per case, with `headers` (or `Tracer.testCase`) tagging its trace. */
  cases: StartedCase[];
  /**
   * The test environments the run's cases name, by `name@version`. Present
   * only when test environments are enabled.
   */
  environments?: Record<string, StartedEnvironment>;
}

export interface TestEnvironment {
  name: string;
  version: number;
  description: string | null;
  created_at: string;
  definition: EnvironmentDefinition;
}

/** What `cannedToolResult` returns when no rule answers the call. */
export const NO_MATCH: unique symbol = Symbol("NO_MATCH");

const hasOwn = (object: object, key: string) =>
  Object.prototype.hasOwnProperty.call(object, key);

/**
 * Return what a test environment says a tool call returns, or `NO_MATCH`.
 *
 * The first rule for `toolName` whose `match` is a subset of `args` answers
 * the call with its `return`; a rule with no `match` answers every call.
 * Nested values must be equal: arrays in order, objects key by key. Compare
 * the result to `NO_MATCH` with `===`, since a rule may return `null`.
 * Each call returns a fresh copy, so callers may mutate it.
 *
 * @example
 * ```typescript
 * let result = cannedToolResult(definition, name, args);
 * if (result === NO_MATCH) result = await realTools[name](args);
 * ```
 */
export function cannedToolResult(
  definition: EnvironmentDefinition,
  toolName: string,
  args: Record<string, unknown>,
): unknown {
  const tools = definition.tools ?? {};
  const rules = hasOwn(tools, toolName) ? tools[toolName] : [];
  const rule = rules.find((rule) =>
    Object.entries(rule.match ?? {}).every(
      ([key, value]) =>
        hasOwn(args, key) && isDeepStrictEqual(args[key], value),
    ),
  );
  return rule ? structuredClone(rule.return) : NO_MATCH;
}

/**
 * Runs your agent on one case. Receives the case and the definition of the
 * test environment it names, or `null` when it names none. May be async.
 */
export type RunCase = (
  testCase: StartedCase,
  environment: EnvironmentDefinition | null,
) => unknown;

/** What `testRuns.run` reports progress on: cases played, then cases scored. */
export type RunStage = "ran" | "scored";

/** Thrown by `testRuns.run` when cases are still unscored after `timeoutSeconds`. */
export class TestRunTimeoutError extends Error {}

/**
 * State every loaded copy of judgeval shares. The package's ESM and CommonJS
 * builds are separate copies, and `judgeval test run` (ESM) may load an agent
 * that uses the other one.
 */
interface SharedTesting {
  environment: AsyncLocalStorage<EnvironmentDefinition | null>;
  copies: { Tracer: typeof Tracer; hasActiveTracer: () => boolean }[];
}

const SHARED = Symbol.for("judgeval.testing");
const globals = globalThis as { [SHARED]?: SharedTesting };
const shared = (globals[SHARED] ??= {
  environment: new AsyncLocalStorage(),
  copies: [],
});
shared.copies.push({
  Tracer,
  hasActiveTracer: () => getTraceRuntime().getActiveTracer() !== null,
});

/** Whether any loaded copy of judgeval has an active tracer. */
export function hasActiveTracer(): boolean {
  return shared.copies.some((copy) => copy.hasActiveTracer());
}

/**
 * The `Tracer` of the judgeval copy the agent traces with: the copy that has
 * an active tracer, or the one loaded last when none has. The agent's copy
 * loads after the command's own, so it comes first.
 */
export function agentTracer(): typeof Tracer {
  const copies = [...shared.copies].reverse();
  return (copies.find((copy) => copy.hasActiveTracer()) ?? copies[0]).Tracer;
}

/**
 * The test environment of the case being run, or `null`.
 *
 * `null` outside a test run, and for a case that names no environment. Read
 * its `seed` to set up the data the case starts from.
 */
export function currentEnvironment(): EnvironmentDefinition | null {
  return shared.environment.getStore() ?? null;
}

/**
 * Run `fn` in a test environment.
 *
 * `judgeval.testRuns.run` does this around each case. To play a case
 * yourself, call `playCase`, which also tags the trace with the case.
 */
export function useEnvironment<T>(
  definition: EnvironmentDefinition | null,
  fn: () => T,
): T {
  return shared.environment.run(definition, fn);
}

/**
 * Run your agent on one case of a started run.
 *
 * Tags the trace with the run and the case, and runs `runCase` in the case's
 * test environment. `judgeval.testRuns.run` does this for each case; call it
 * yourself to play a case somewhere that method cannot reach, such as a
 * container that was handed one case.
 */
export async function playCase(
  runId: string,
  testCase: StartedCase,
  definition: EnvironmentDefinition | null,
  runCase: RunCase,
): Promise<void> {
  await agentTracer().testCase(runId, testCase.case_id, () =>
    useEnvironment(definition, () => runCase(testCase, definition)),
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Let a test environment answer this tool instead of running it.
 *
 * While a test case runs in an environment that has a matching rule for the
 * tool, a call returns the rule's canned result and the function does not
 * run. Every other call runs the function: in production, in a case with no
 * environment, and when no rule matches. Rules are matched as in
 * `cannedToolResult`, against the call's first argument when it is an object;
 * a tool that takes anything else is matched only by rules with no `match`.
 * The tool's name is the function's name unless `name` is given.
 *
 * A tool that fails by throwing takes `raises`: a canned `{ error: message }`
 * then throws `raises(message)` instead of being returned.
 *
 * Declare the tool `async` if its callers use the promise it returns: a
 * canned result is wrapped in a promise only for an `async` function.
 *
 * @example
 * ```typescript
 * const createTicket = Tracer.observe(
 *   mockable(async function create_ticket(args: { summary: string }) {
 *     return ticketService.create(args.summary);
 *   }),
 *   { spanType: "tool" },
 * );
 * ```
 *
 * Wrap it in `Tracer.observe` so a canned result is traced like a real one.
 * It reaches tool functions called in the agent's own process, not tools
 * served by another process.
 */
export function mockable<A extends unknown[], R>(
  tool: (...args: A) => R,
  options: { name?: string; raises?: (message: string) => Error } = {},
): (...args: A) => R {
  const toolName = options.name ?? tool.name;

  function canned(args: A): unknown {
    const definition = currentEnvironment();
    if (!definition) return NO_MATCH;
    const result = cannedToolResult(
      definition,
      toolName,
      isRecord(args[0]) ? args[0] : {},
    );
    const isError = isRecord(result) && Object.keys(result).join() === "error";
    if (options.raises && isError) throw options.raises(String(result.error));
    return result;
  }

  // Only an `async` function is known to return a promise, so only its
  // canned results and errors are wrapped in one.
  // ponytail: read off the constructor's name, which compiling below ES2017
  // loses; take an `async` option if that target ever matters.
  const isAsync = tool.constructor.name === "AsyncFunction";
  const wrapper = function (this: unknown, ...args: A): unknown {
    let result: unknown;
    try {
      result = canned(args);
    } catch (error) {
      if (!isAsync) throw error;
      return Promise.reject(error);
    }
    if (result === NO_MATCH) return tool.apply(this, args);
    return isAsync ? Promise.resolve(result) : result;
  };
  // The name Tracer.observe gives the tool's span, and the source it reads
  // the argument names from: the wrapper's own would be one `args`.
  Object.defineProperty(wrapper, "name", { value: tool.name });
  wrapper.toString = () => tool.toString();
  return wrapper as (...args: A) => R;
}

export interface TestRun {
  run_id: string;
  test_suite_id: string;
  test_suite_version: number;
  scored_from_run_id: string | null;
  /** The run `compare` compares this run against unless told otherwise. */
  baseline_run_id: string | null;
  candidate: string | null;
  candidate_meta: Record<string, unknown>;
  trigger: string;
  case_filter: CaseFilter;
  cases_total: number;
  cases_with_output: number;
  cases_scored: number;
  cases_passed: number;
  created_at: string;
}

export interface TestResults {
  results: {
    case_id: string;
    trace_id: string | null;
    scored_at: string | null;
    passed: boolean | null;
    checks: (Omit<CaseCheck, "op" | "rationale"> & {
      judge_id: string;
      /** `null` when the check has no pass condition, so its judge only scores. */
      op: CheckOp | null;
      /** The case check's rationale at the run's test suite version. */
      rationale: string | null;
      judge_output: unknown;
      /** `null` when the check has no pass condition. */
      passed: boolean | null;
      reason: string | null;
      error_message: string | null;
      /** The judge's name, or `null` if the judge was deleted. */
      judge_name?: string | null;
      /** Numbers a Code judge recorded with `Judge.metric()`, by metric name. */
      metrics: Record<string, number>;
      /** How long the judge ran on the case, in milliseconds; `null` for judges that do not report it. */
      duration_ms: number | null;
    })[];
    /**
     * Numbers measured for the case, by name: `judgment.duration_ms`,
     * `judgment.cost_usd`, `judgment.total_tokens`, `judgment.llm_calls` and
     * `judgment.tool_calls` where the platform could measure them, and what its
     * Code judges recorded.
     */
    metrics: Record<string, number>;
  }[];
  /** Milliseconds from the first check being queued to the last check finishing; `null` until a check finishes. */
  run_duration_ms: number | null;
  /** Each metric across every case of the run that has it, by name. */
  metrics: Record<string, MetricSummary>;
}

/** A metric across a run's cases: count, mean, sum, min, p50, p95 and max. */
export type MetricSummary =
  components["schemas"]["TestResultsResponse"]["metrics"][string];

/** A run compared with its baseline; see `TestRunsFactory.compare`. */
export type TestRunComparison = components["schemas"]["TestRunComparison"];

/** A metric value rounded to 4 decimals, without trailing zeros. */
const metricValue = (value: number): string =>
  String(Math.round(value * 1e4) / 1e4);

const signed = (text: string): string =>
  text.startsWith("-") ? text : `+${text}`;

/** One row of a comparison: what is compared, its value, the baseline's, and the change. */
type ComparisonRow = [
  label: string,
  value: string,
  baseline: string,
  change: string,
];

/** The rows of a comparison, and each outcome change with the cases' names. */
function comparisonParts(
  comparison: TestRunComparison,
  caseNames?: ReadonlyMap<string, string>,
): { rows: ComparisonRow[]; changed: [heading: string, listed: string][] } {
  const rows: ComparisonRow[] = [];
  const { value, baseline_value } = comparison.pass_rate;
  if (value !== null && baseline_value !== null) {
    const points = Math.round((value - baseline_value) * 100);
    rows.push([
      "Pass rate",
      `${Math.round(value * 100)}%`,
      `${Math.round(baseline_value * 100)}%`,
      `${signed(String(points))} pts`,
    ]);
  }
  const byName = new Map(comparison.metrics.map((m) => [m.name, m]));
  for (const metric of comparison.metrics) {
    // The API also lists built-in metrics under their earlier, unprefixed
    // names. A judge's own metric of that name has other values, so it stays.
    const prefixed = byName.get(`judgment.${metric.name}`);
    if (
      prefixed &&
      metric.rollup === prefixed.rollup &&
      metric.cases_compared === prefixed.cases_compared &&
      metric.value === prefixed.value &&
      metric.baseline_value === prefixed.baseline_value
    )
      continue;
    const change =
      metric.delta_pct === null
        ? signed(metricValue(metric.delta))
        : `${signed(String(Math.round(metric.delta_pct * 100)))}%`;
    rows.push([
      `${metric.name} (${metric.rollup})`,
      metricValue(metric.value),
      metricValue(metric.baseline_value),
      change,
    ]);
  }
  const changed = (
    [
      ["Newly failing", comparison.newly_failing],
      ["Newly passing", comparison.newly_passing],
    ] as const
  )
    .filter(([, caseIds]) => caseIds.length > 0)
    .map(([heading, caseIds]): [string, string] => [
      heading,
      caseIds.map((id) => caseNames?.get(id) ?? id).join(", "),
    ]);
  return { rows, changed };
}

/** Keeps text inside one Markdown table cell. */
const cell = (text: string): string =>
  text.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|");

/**
 * A run against its baseline, from `testRuns.compare`, as Markdown: a table of
 * the pass rate and each metric in both runs with the change, then the cases
 * whose outcome changed, by name where `caseNames` has it.
 *
 * @example
 * ```typescript
 * const comparison = await judgeval.testRuns.compare(runId);
 * console.log(comparisonReport(comparison));
 * ```
 */
export function comparisonReport(
  comparison: TestRunComparison,
  baselineUrl?: string | null,
  caseNames?: ReadonlyMap<string, string>,
): string {
  const linked = baselineUrl
    ? `[baseline run](${baselineUrl})`
    : `baseline run \`${comparison.baseline_run_id}\``;
  const { rows, changed } = comparisonParts(comparison, caseNames);
  const lines = [
    `Compared with the ${linked} over ${comparison.cases_compared} cases:`,
    "",
    "| Metric | This run | Baseline | Change |",
    "|---|---|---|---|",
    ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ];
  for (const [heading, listed] of changed) {
    lines.push("", `${heading}: ${listed}`);
  }
  return lines.join("\n");
}

/** The same comparison as `comparisonReport`, as plain text for a terminal or a CI log. */
export function comparisonSummary(
  comparison: TestRunComparison,
  baselineUrl?: string | null,
  caseNames?: ReadonlyMap<string, string>,
): string {
  const where = baselineUrl || comparison.baseline_run_id;
  const { rows, changed } = comparisonParts(comparison, caseNames);
  return [
    `Compared with the baseline run over ${comparison.cases_compared} cases: ${where}`,
    ...rows.map(
      ([label, value, baseline, change]) =>
        `  ${label}: ${value} (baseline ${baseline}, ${change})`,
    ),
    ...changed.map(([heading, listed]) => `  ${heading}: ${listed}`),
  ].join("\n");
}

export type CaseResult = TestResults["results"][number];

/** A run whose cases have all been played and scored. */
export interface FinishedRun {
  run_id: string;
  summary: TestRun;
  results: CaseResult[];
}

export interface StartRunOptions {
  case_filter?: CaseFilter;
  candidate?: string;
  candidate_meta?: Record<string, unknown>;
  trigger?: "manual" | "ci" | "schedule" | "api";
  /**
   * The run `compare` compares this run against: `{ run_id }` names a run of
   * the suite, and `{ candidate_prefix: "main-" }` picks the newest fully
   * scored run of every case whose candidate starts with the prefix. A prefix
   * no run matches leaves the run without a baseline.
   */
  baseline?: { run_id: string } | { candidate_prefix: string };
}

export interface RunOptions extends StartRunOptions {
  /** How many cases to run at a time. Default 4. */
  maxConcurrency?: number;
  /** Seconds to wait for scores after the last case was played. Default 900. */
  timeoutSeconds?: number;
  /**
   * Called as the run moves along: with `"ran"` when the run starts and after
   * each case is played, and with `"scored"` each time the scores are checked.
   */
  onProgress?: (stage: RunStage, done: number, total: number) => void;
}

/** Milliseconds between checks on whether a run's cases are scored. */
export const POLL_MS = 5000;

type Page<K extends string, T> = { [key in K]: T[] } & {
  next_offset: number | null;
};

class ProjectTestSuitesClient {
  protected readonly _resource: string = "test-suites";

  constructor(
    protected readonly _client: JudgmentApiClient,
    protected readonly _projectId: string | null,
    protected readonly _projectName: string,
  ) {}

  // TODO: switch to the generated client once it covers these routes (#94).
  protected async call<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    options: { body?: unknown; query?: Record<string, string | number> } = {},
  ): Promise<T> {
    // Ids land in the path, so "..", "?" or "#" could reach another route.
    if (!/^(\/[\w-]+)*$/.test(path)) {
      throw new Error(`Invalid id in API path: ${path}`);
    }
    if (!this._projectId) {
      throw new JudgevalAPIError(
        404,
        "project_not_found",
        `Project '${this._projectName}' not found`,
      );
    }
    const url = new URL(
      `${this._client.getBaseUrl()}/v1/projects/${this._projectId}/${this._resource}${path}`,
    );
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, String(value));
    }
    const send = () =>
      fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this._client.getApiKey()}`,
          "X-Organization-Id": this._client.getOrganizationId(),
        },
        body: method === "GET" ? undefined : JSON.stringify(options.body ?? {}),
      });
    // fetch rejects only when the request itself fails, such as on a
    // connection the server closed while a long agent run kept this process
    // busy. A read is safe to send again.
    // The reason is in the error's cause: its message is only "fetch failed".
    const onRetry = (attempt: number, error: unknown) =>
      Logger.warning(
        `GET ${url.pathname} failed (attempt ${attempt}), sending it again: ` +
          String((error as { cause?: unknown }).cause ?? error),
      );
    const response = await (method === "GET"
      ? retry(send, { onRetry })
      : send());
    if (!response.ok) {
      throw new JudgevalAPIError(
        response.status,
        "http_error",
        `HTTP ${response.status}: ${await response.text()}`,
      );
    }
    return (await response.json()) as T;
  }
}

/**
 * Create test suites and edit their cases. Access via `judgeval.testSuites`.
 *
 * Cases change only in a suite's draft (version + 1). New cases go straight
 * into the draft; to edit or remove published cases, call `createDraft` first.
 * `publish` freezes the draft as the next version.
 */
export class TestSuitesFactory extends ProjectTestSuitesClient {
  create(testSuite: {
    name: string;
    description?: string;
    labels?: string[];
  }): Promise<TestSuite> {
    return this.call("POST", "", { body: testSuite });
  }

  list(offset = 0, limit = 50): Promise<Page<"test_suites", TestSuite>> {
    return this.call("GET", "", { query: { offset, limit } });
  }

  delete(testSuiteId: string): Promise<{ test_suite_id: string }> {
    return this.call("DELETE", `/${testSuiteId}`);
  }

  /** Cases in a published version (default: the latest) or the draft. */
  listCases(
    testSuiteId: string,
    options: {
      version?: number | "draft";
      offset?: number;
      limit?: number;
    } = {},
  ): Promise<Page<"cases", TestCase> & { version: number }> {
    const { version, offset = 0, limit = 100 } = options;
    return this.call("GET", `/${testSuiteId}/cases`, {
      query: { offset, limit, ...(version !== undefined && { version }) },
    });
  }

  /** Add cases to the draft. Returns their ids in order. */
  addCases(
    testSuiteId: string,
    cases: TestCaseInput[],
  ): Promise<{ case_ids: string[] }> {
    return this.call("POST", `/${testSuiteId}/cases`, { body: { cases } });
  }

  /** Replace a case in the draft. Call `createDraft` first for published cases. */
  updateCase(
    testSuiteId: string,
    caseId: string,
    testCase: TestCaseInput,
  ): Promise<{ case_id: string }> {
    return this.call("PUT", `/${testSuiteId}/cases/${caseId}`, {
      body: testCase,
    });
  }

  /** Remove a case from the draft. Call `createDraft` first for published cases. */
  removeCase(
    testSuiteId: string,
    caseId: string,
  ): Promise<{ case_id: string }> {
    return this.call("DELETE", `/${testSuiteId}/cases/${caseId}`);
  }

  /** Copy the published cases into the draft so they can be edited. */
  createDraft(testSuiteId: string): Promise<{ version: number }> {
    return this.call("POST", `/${testSuiteId}/draft`);
  }

  /** Freeze the draft as the next version. */
  publish(testSuiteId: string): Promise<{ version: number }> {
    return this.call("POST", `/${testSuiteId}/publish`);
  }

  /** Throw away the draft's changes. */
  discard(testSuiteId: string): Promise<{ discarded: boolean }> {
    return this.call("POST", `/${testSuiteId}/discard`);
  }

  /**
   * Move every check by one judge to another version of that judge, in the
   * draft. Moves nothing if the version doesn't exist or never returns a
   * case's expected value.
   */
  repinChecks(
    testSuiteId: string,
    judgeId: string,
    judgeMajorVersion: number,
    judgeMinorVersion: number,
  ): Promise<{ case_ids: string[]; skipped_case_ids: string[] }> {
    return this.call("POST", `/${testSuiteId}/repin`, {
      body: {
        judge_id: judgeId,
        judge_major_version: judgeMajorVersion,
        judge_minor_version: judgeMinorVersion,
      },
    });
  }
}

/**
 * Create and read test environments. Access via `judgeval.testEnvironments`.
 *
 * A test environment is the world a test case runs in: canned tool results
 * and starting data, stored as an immutable `name@version`. A case names one
 * in its `metadata.environment`; `judgeval.testRuns.start` then returns the
 * definition for your test runner to apply.
 *
 * Test environments must be enabled for your organization.
 *
 * @example
 * ```typescript
 * await judgeval.testEnvironments.create({
 *   name: "ticket-service-down",
 *   definition: {
 *     tools: {
 *       create_ticket: [{ return: { error: "service unavailable" } }],
 *       lookup_order: [
 *         { match: { order_id: "A1" }, return: { status: "shipped" } },
 *       ],
 *     },
 *     seed: { orders: [{ order_id: "A1" }] },
 *   },
 * });
 * await judgeval.testSuites.addCases(testSuiteId, [
 *   {
 *     input: { prompt: "Where is order A1?" },
 *     metadata: { environment: "ticket-service-down@1" },
 *   },
 * ]);
 * ```
 */
export class TestEnvironmentsFactory extends ProjectTestSuitesClient {
  protected override readonly _resource = "test-environments";

  /**
   * Create a test environment as its version 1.
   *
   * `name` takes lowercase letters, digits, `-` and `_`. Do not store
   * credentials in `definition`.
   */
  create(environment: {
    name: string;
    definition: EnvironmentDefinition;
    description?: string;
  }): Promise<TestEnvironment> {
    return this.call("POST", "", { body: environment });
  }

  /** Add the next version. Earlier versions never change. */
  addVersion(
    name: string,
    version: { definition: EnvironmentDefinition; description?: string },
  ): Promise<TestEnvironment> {
    return this.call("POST", `/${name}/versions`, { body: version });
  }

  /** List the latest version of each environment, without definitions. */
  list(): Promise<{
    test_environments: Omit<TestEnvironment, "definition">[];
  }> {
    return this.call("GET", "");
  }

  /** Get one version of an environment with its `definition`. */
  get(name: string, version: number): Promise<TestEnvironment> {
    return this.call("GET", `/${name}/versions/${version}`);
  }
}

/**
 * Run test suites and read results. Access via `judgeval.testRuns`.
 *
 * A case that names a test environment carries it as `c.environment`, a key
 * of `run.environments`. Load that definition's `seed` before the case, and
 * answer its tool calls with `cannedToolResult`.
 *
 * @example
 * ```typescript
 * const run = await judgeval.testRuns.start(testSuiteId, { candidate: process.env.GIT_SHA });
 * await Promise.all(
 *   run.cases.map((c) => Tracer.testCase(run.run_id, c.case_id, () => agent(c.input))),
 * );
 * const { results } = await judgeval.testRuns.results(run.run_id);
 * ```
 */
export class TestRunsFactory extends ProjectTestSuitesClient {
  /**
   * Start a run of the test suite's latest published version.
   *
   * With `stored_traces: true` each case's stored trace, named by its
   * `metadata.trace_id`, is scored instead of running the agent. Every
   * published case needs a trace in this project.
   */
  start(
    testSuiteId: string,
    options: StartRunOptions & { stored_traces?: boolean } = {},
  ): Promise<StartedRun> {
    return this.call("POST", `/${testSuiteId}/runs`, { body: options });
  }

  /**
   * Start a run, play every case through your agent, and wait for the scores.
   *
   * `runCase(testCase, environment)` runs your agent on one case; it may be
   * async. It is called inside `Tracer.testCase`, so the trace it produces is
   * attached to the case. `environment` is the case's own copy of the test
   * environment definition it names, or `null`. Tools wrapped in `mockable`
   * answer from it without any code in `runCase`; load its `seed` yourself.
   *
   * Call this outside any active span: each case must be its own trace.
   *
   * Every case is played even if `runCase` throws on one; an error naming the
   * first such case is thrown afterwards, with the case's error as its
   * `cause`. Throws `TestRunTimeoutError` when cases are still unscored
   * `timeoutSeconds` after the last one was played, which usually means a
   * case produced no trace.
   *
   * A case with no pass condition has `passed` `null`: it neither passed nor failed.
   *
   * @example
   * ```typescript
   * const finished = await judgeval.testRuns.run(
   *   testSuiteId,
   *   (testCase) => supportAgent(testCase.input),
   *   { candidate: "sonnet" },
   * );
   * const failed = finished.results.filter((r) => r.passed === false);
   * ```
   */
  async run(
    testSuiteId: string,
    runCase: RunCase,
    options: RunOptions = {},
  ): Promise<FinishedRun> {
    const {
      maxConcurrency = 4,
      timeoutSeconds = 900,
      onProgress = () => {},
      ...startOptions
    } = options;
    // Cases are tagged through the tracer's context, which does not exist
    // before the tracer does: their traces would never be scored.
    if (!hasActiveTracer()) {
      throw new Error(
        "Call Tracer.init before testRuns.run, not inside runCase: a case " +
          "whose tracer starts later is never scored.",
      );
    }
    const limit = pLimit(maxConcurrency);
    const run = await this.start(testSuiteId, startOptions);
    const runId = run.run_id;
    const environments = run.environments ?? {};
    const total = run.cases.length;
    let played = 0;
    onProgress("ran", 0, total);

    const outcomes = await Promise.allSettled(
      run.cases.map((testCase) =>
        limit(async () => {
          const name = testCase.environment;
          // A copy, so a case that changes its environment cannot reach another.
          const definition = name
            ? structuredClone(environments[name].definition)
            : null;
          try {
            await playCase(runId, testCase, definition, runCase);
          } finally {
            onProgress("ran", ++played, total);
          }
        }),
      ),
    );
    await agentTracer().forceFlush();
    const failed = outcomes.flatMap((outcome, index) =>
      outcome.status === "rejected"
        ? [{ caseId: run.cases[index].case_id, cause: outcome.reason }]
        : [],
    );
    if (failed.length > 0) {
      throw Object.assign(
        new Error(
          `runCase threw on ${failed.length} of ${total} cases in run ` +
            `${runId}, first on case ${failed[0].caseId}`,
        ),
        { cause: failed[0].cause },
      );
    }

    const deadline = Date.now() + timeoutSeconds * 1000;
    let summary = await this.get(runId);
    while (summary.cases_scored < summary.cases_total) {
      onProgress("scored", summary.cases_scored, summary.cases_total);
      if (Date.now() > deadline) {
        throw new TestRunTimeoutError(
          `Run ${runId} is unfinished after ${timeoutSeconds}s: ` +
            `${summary.cases_with_output}/${summary.cases_total} traces arrived and ` +
            `${summary.cases_scored}/${summary.cases_total} cases are scored`,
        );
      }
      await sleep(POLL_MS);
      summary = await this.get(runId);
    }
    onProgress("scored", summary.cases_scored, summary.cases_total);
    return {
      run_id: runId,
      summary,
      results: (await this.results(runId)).results,
    };
  }

  /** The run's page in the Judgment app, or `null` when the app's address is unknown. */
  url(testSuiteId: string, runId: string): string | null {
    // ponytail: the app's host is the API's with "api." swapped for "app.";
    // take the address from the server once the start-run response returns it.
    const api = this._client.getBaseUrl();
    const app = api.replace(/\bapi\./, "app.");
    if (app === api || !this._projectId) return null;
    return (
      `${app.replace(/\/+$/, "")}/org/${this._client.getOrganizationId()}` +
      `/project/${this._projectId}/offline-tests/${testSuiteId}/runs/${runId}`
    );
  }

  list(
    testSuiteId: string,
    offset = 0,
    limit = 50,
  ): Promise<Page<"runs", TestRun>> {
    return this.call("GET", `/${testSuiteId}/runs`, {
      query: { offset, limit },
    });
  }

  get(runId: string): Promise<TestRun> {
    return this.call("GET", `/runs/${runId}`);
  }

  results(runId: string): Promise<TestResults> {
    return this.call("GET", `/runs/${runId}/results`);
  }

  /**
   * Compare a run with its baseline, over the cases scored in both: the pass
   * rate in each run, each metric's value in each run with its `delta` and
   * `delta_pct`, and the `newly_failing` and `newly_passing` cases. The
   * baseline is the one the run started with unless `baselineRunId` names
   * another run of the suite.
   *
   * @example
   * ```typescript
   * const finished = await judgeval.testRuns.run(testSuiteId, runCase, {
   *   candidate: sha,
   *   baseline: { candidate_prefix: "main-" },
   * });
   * const comparison = await judgeval.testRuns.compare(finished.run_id);
   * ```
   */
  compare(runId: string, baselineRunId?: string): Promise<TestRunComparison> {
    return this.call("GET", `/runs/${runId}/compare`, {
      query: baselineRunId ? { baseline_run_id: baselineRunId } : {},
    });
  }

  /**
   * Trigger scoring of an existing run's traces with the latest published
   * version. Returns the new run right away; its cases are scored in the
   * background, so poll `get`.
   */
  score(runId: string): Promise<{ run_id: string }> {
    return this.call("POST", `/runs/${runId}/score`);
  }
}
