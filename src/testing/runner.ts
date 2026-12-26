/**
 * The `judgeval test` commands: run test suites against the agent in this folder.
 *
 * An agent keeps what Judgment runs in a `.judgment/` folder at its root:
 *
 *     .judgment/
 *       judgment.json   # {"project": "...", "suites": ["<test suite ID or name>"]}
 *       run.ts          # export function run(testCase, environment)
 *
 * `judgeval test run` plays every suite in `judgment.json`, or the ones named
 * with `--suite`, and fails when a case fails. For anything this does not
 * cover, call `judgeval.testRuns.run` from your own script.
 *
 * To play each case in a process of its own, such as a container, hand the
 * cases over as files. `judgeval test start --out DIR` starts the runs and
 * writes one file per case. Where a file is delivered, `judgeval test play
 * FILE` runs the agent on its case and `judgeval test result FILE` waits for
 * the score.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Judgeval } from "../Judgeval";
import { sleep } from "../utils/sleep";
import {
  POLL_MS,
  TestRunTimeoutError,
  agentTracer,
  hasActiveTracer,
  playCase,
  type CaseFilter,
  type CaseResult,
  type EnvironmentDefinition,
  type RunCase,
  type RunOptions,
  type RunStage,
  type StartRunOptions,
  type StartedCase,
  type TestCase,
  comparisonReport,
  comparisonSummary,
} from "./index";

export const CONFIG_DIR = ".judgment";

/** The names `.judgment/run` may have, in the order they are looked for. */
const RUN_FILES = ["run.ts", "run.mts", "run.js", "run.mjs"];

export const RUN_TEMPLATE = `/**
 * How Judgment's test suites run this agent.
 *
 * \`judgeval test run\` calls run() below once per test case, and Judgment
 * grades the trace each call produces.
 */
import type { EnvironmentDefinition, StartedCase } from "judgeval";

// Your agent's entry point, already traced with judgeval.
import { runAgent } from "../src/agent";

/**
 * Run the agent on one case. May be async.
 *
 * \`testCase.input\` is what the case sends the agent and \`testCase.case_id\`
 * identifies it.
 *
 * \`environment\` is the definition of the test environment the case names in
 * its \`metadata.environment\`, as \`{ seed, tools }\` with either key optional,
 * or null when it names none. \`currentEnvironment()\` from judgeval returns
 * this same object anywhere inside this call: that is how tools wrapped in
 * \`mockable\` find their canned results under "tools".
 *
 * Cases run several at a time, so keep per-case state out of module
 * variables, or pass --concurrency 1.
 */
export async function run(
  testCase: StartedCase,
  environment: EnvironmentDefinition | null,
) {
  // Put the data this case expects in place before the agent runs, e.g.:
  // if (environment?.seed) await myDatabase.load(environment.seed);
  return runAgent(testCase.input);
}
`;

/** Something the person running the command can fix; shown without a stack trace. */
export class RunnerError extends Error {}

/** A JSON file's contents, or a `RunnerError` naming the file. */
export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RunnerError(`${path} is not valid JSON: ${String(error)}`);
  }
}

function runFile(root: string): string | undefined {
  return RUN_FILES.map((name) => join(root, CONFIG_DIR, name)).find((path) =>
    existsSync(path),
  );
}

/** Throw if `init` would replace a file, before anything is asked or created. */
export function refuseExisting(root: string): void {
  const existing = [join(root, CONFIG_DIR, "judgment.json"), runFile(root)]
    .filter((path): path is string => path !== undefined)
    .filter((path) => existsSync(path));
  if (existing.length > 0) {
    throw new RunnerError(`Already exists: ${existing.join(", ")}`);
  }
}

/** Write the `.judgment/` folder's two files. Refuses to replace either. */
export function init(
  root: string,
  project: string,
  suites: string[],
): string[] {
  refuseExisting(root);
  const folder = join(root, CONFIG_DIR);
  const files = {
    [join(folder, "judgment.json")]:
      JSON.stringify({ project, suites }, null, 2) + "\n",
    [join(folder, "run.ts")]: RUN_TEMPLATE,
  };
  mkdirSync(folder, { recursive: true });
  for (const [path, text] of Object.entries(files)) writeFileSync(path, text);
  return Object.keys(files);
}

/** The project name and the default test suites from `.judgment/judgment.json`. */
export function loadConfig(root: string): {
  project: string;
  suites: string[];
} {
  const path = join(root, CONFIG_DIR, "judgment.json");
  if (!existsSync(path)) {
    throw new RunnerError(
      `No ${CONFIG_DIR}/judgment.json in ${root}. Run \`judgeval test init\` here first.`,
    );
  }
  const config = readJson(path) as { project?: unknown; suites?: unknown };
  const project = config?.project;
  const suites = config?.suites ?? [];
  if (typeof project !== "string" || !project) {
    throw new RunnerError(
      `${path} needs "project": your Judgment project's name.`,
    );
  }
  if (!Array.isArray(suites) || !suites.every((s) => typeof s === "string")) {
    throw new RunnerError(
      `${path}: "suites" must be a list of test suite IDs or names.`,
    );
  }
  return { project, suites };
}

/**
 * Let Node import the project's TypeScript the way the project does. Returns
 * whether something that runs any TypeScript took it on.
 */
async function registerTypeScript(root: string): Promise<boolean> {
  // Bun runs TypeScript itself. On Node, tsx handles everything a project's
  // TypeScript may use; without it, Node 22.18+ still runs files that only
  // need their types removed and that import with full file names.
  if ("Bun" in globalThis) return true;
  const projectRequire = createRequire(join(root, "package.json"));
  let registered = false;
  for (const api of ["tsx/esm/api", "tsx/cjs/api"]) {
    try {
      const tsx = await import(pathToFileURL(projectRequire.resolve(api)).href);
      tsx.register();
      registered = true;
    } catch {
      // The project has no tsx.
    }
  }
  return registered;
}

/** What Node reports when it cannot run a TypeScript file, or resolve its imports, by itself. */
const NEEDS_TSX = ["ERR_UNKNOWN_FILE_EXTENSION", "ERR_MODULE_NOT_FOUND"];

/** The `run` function that `.judgment/run.ts` exports. */
export async function loadRun(root: string): Promise<RunCase> {
  const path = runFile(root);
  if (!path) {
    throw new RunnerError(
      `No ${CONFIG_DIR}/run.ts in ${root}. Run \`judgeval test init\` here first.`,
    );
  }
  const isTypeScript = /\.m?ts$/.test(path);
  const handled = isTypeScript && (await registerTypeScript(root));
  let module: { run?: unknown; default?: { run?: unknown } };
  try {
    module = await import(pathToFileURL(path).href);
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    if (!isTypeScript || handled || !NEEDS_TSX.includes(code ?? "")) {
      throw error;
    }
    throw new RunnerError(
      `Node cannot load ${path}: ${message}\n` +
        "Add tsx to the project (`npm install -D tsx`), or run the command with Bun.",
    );
  }
  // A file loaded as CommonJS has its exports under `default`.
  const run = module.run ?? module.default?.run;
  if (typeof run !== "function") {
    throw new RunnerError(`${path} must export run(testCase, environment).`);
  }
  return run as RunCase;
}

/** Where a GitHub Actions job came from: the keys the run page links from, and the commit. */
export function ciMetadata(): Record<string, unknown> {
  const env = process.env;
  if (env.GITHUB_ACTIONS !== "true") return {};
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
  const pull = event.pull_request ?? {};
  const repo = env.GITHUB_REPOSITORY;
  const meta = {
    repo,
    // On a pull request GITHUB_SHA is a temporary merge commit, not the branch's head.
    sha: pull.head?.sha || env.GITHUB_SHA,
    job_url: `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`,
    pr: pull.number,
    pr_url: pull.html_url,
  };
  return Object.fromEntries(Object.entries(meta).filter(([, value]) => value));
}

/** Every item of a paged listing. */
export async function pages<K extends string, T>(
  fetchPage: (
    offset: number,
  ) => Promise<{ [key in K]: T[] } & { next_offset: number | null }>,
  key: K,
): Promise<T[]> {
  const items: T[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await fetchPage(offset);
    items.push(...page[key]);
    offset = page.next_offset;
  }
  return items;
}

/** Map each wanted test suite, given by ID or exact name, to its name by ID. */
export async function resolveSuites(
  client: Judgeval,
  wanted: string[],
): Promise<Map<string, string>> {
  const suites = await pages(
    (offset) => client.testSuites.list(offset),
    "test_suites",
  );
  const found = new Map<string, string>();
  for (const want of wanted) {
    const suite =
      suites.find((s) => s.test_suite_id === want) ??
      suites.find((s) => s.name === want);
    if (!suite) {
      throw new RunnerError(
        `No test suite with the name or ID ${JSON.stringify(want)} in this project.`,
      );
    }
    found.set(suite.test_suite_id, suite.name);
  }
  return found;
}

/** The ID of the one case that `want` is the ID or exact name of. */
function caseId(cases: TestCase[], want: string, suiteName: string): string {
  if (cases.some((c) => c.case_id === want)) return want;
  const matches = cases.filter((c) => c.name === want).map((c) => c.case_id);
  const suite = `in the test suite ${JSON.stringify(suiteName)}`;
  if (matches.length === 0) {
    throw new RunnerError(
      `No case with the name or ID ${JSON.stringify(want)} ${suite}.`,
    );
  }
  if (matches.length > 1) {
    throw new RunnerError(
      `${matches.length} cases are named ${JSON.stringify(want)} ${suite}. ` +
        `Pass one by its ID: ${matches.join(", ")}.`,
    );
  }
  return matches[0];
}

/**
 * The `case_filter` for the cases `--case` and `--limit` pick, or undefined
 * for every case.
 *
 * The wanted cases, each given by ID or exact name, in the suite's order;
 * then the first `limit` of them.
 */
export async function selectCases(
  client: Judgeval,
  suiteId: string,
  suiteName: string,
  wantedCases: string[],
  limit: number | undefined,
): Promise<CaseFilter | undefined> {
  if (wantedCases.length === 0 && limit === undefined) return undefined;
  const cases = await pages(
    (offset) => client.testSuites.listCases(suiteId, { offset }),
    "cases",
  );
  let ids = cases.map((c) => c.case_id);
  if (wantedCases.length > 0) {
    const chosen = new Set(
      wantedCases.map((want) => caseId(cases, want, suiteName)),
    );
    ids = ids.filter((id) => chosen.has(id));
  }
  // An empty suite has nothing to pick from, and no filter plays nothing too.
  return ids.length > 0
    ? { kind: "case_ids", case_ids: ids.slice(0, limit) }
    : undefined;
}

/**
 * Each wanted suite's ID, name and `case_filter`.
 *
 * Every suite is checked before any is played, so a mistyped case spends nothing.
 */
export async function selectSuites(
  client: Judgeval,
  wantedSuites: string[],
  wantedCases: string[],
  limit: number | undefined,
): Promise<
  [suiteId: string, suiteName: string, filter: CaseFilter | undefined][]
> {
  const selected: [string, string, CaseFilter | undefined][] = [];
  for (const [suiteId, suiteName] of await resolveSuites(
    client,
    wantedSuites,
  )) {
    selected.push([
      suiteId,
      suiteName,
      await selectCases(client, suiteId, suiteName, wantedCases, limit),
    ]);
  }
  return selected;
}

/** A link's label, and the run's page or, when the app's address is unknown, its ID. */
export type Link = [label: string, target: string];

export function link(
  client: Judgeval,
  suiteId: string,
  label: string,
  runId: string,
): Link {
  return [label, client.testRuns.url(suiteId, runId) ?? runId];
}

/** A failed case's name with, per failed check, what was expected and the judge's reason. */
interface FailedCase {
  name: string;
  checks: { expected: string; reason: string }[];
}

const shown = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value);

function failedCases(
  results: CaseResult[],
  caseNames: Map<string, string>,
): FailedCase[] {
  return results
    .filter((result) => result.passed === false)
    .map((result) => ({
      name: caseNames.get(result.case_id) ?? result.case_id,
      checks: result.checks
        .filter((check) => check.passed === false)
        .map((check) => {
          const judge = check.judge_name || check.judge_id;
          const got = check.error_message || shown(check.judge_output);
          const wanted = check.op
            ? `${check.op} \`${shown(check.expected)}\``
            : "a result";
          return {
            expected: `${judge}: expected ${wanted}, got \`${got}\``,
            reason: check.reason ?? "",
          };
        }),
    }));
}

/** One suite's result as Markdown: the pass count, then each failed check. */
export function report(
  name: string,
  results: CaseResult[],
  caseNames: Map<string, string>,
  links: Link[],
): string {
  // A case with no pass condition has passed null: it neither passed nor failed.
  const passed = results.filter((result) => result.passed === true).length;
  const linked = links
    .map(([label, target]) =>
      target.includes("://")
        ? `[${label}](${target})`
        : `${label} \`${target}\``,
    )
    .join(", ");
  const lines = [`### ${name}: ${passed}/${results.length} passed (${linked})`];
  for (const failed of failedCases(results, caseNames)) {
    lines.push(`- **${failed.name}**`);
    for (const { expected, reason } of failed.checks) {
      lines.push(`  - ${expected}`);
      if (reason) lines.push(`    - ${reason}`);
    }
  }
  return lines.join("\n");
}

/** One suite's result as plain text for a terminal or a CI log. */
export function summary(
  name: string,
  results: CaseResult[],
  caseNames: Map<string, string>,
  links: Link[],
): string {
  const passed = results.filter((result) => result.passed === true).length;
  const failed = results.filter((result) => result.passed === false).length;
  const unchecked = results.length - passed - failed;
  const counts =
    `${passed} passed, ${failed} failed` +
    (unchecked ? `, ${unchecked} with no pass condition` : "");
  const lines = [`${name}: ${counts}, ${results.length} total`];
  for (const failedCase of failedCases(results, caseNames)) {
    lines.push(`  FAILED ${failedCase.name}`);
    for (const { expected, reason } of failedCase.checks) {
      lines.push(`    ${expected.replace(/`/g, "")}`);
      if (reason) lines.push(`      ${reason}`);
    }
  }
  for (const [label, target] of links) {
    lines.push(`  ${label[0].toUpperCase()}${label.slice(1)}: ${target}`);
  }
  return lines.join("\n");
}

/**
 * Show a suite's progress on stderr as its cases are run and scored.
 *
 * On a terminal one line is rewritten in place and cleared by `done`, where
 * the summary takes over. Anywhere else each change is its own plain line.
 */
function progress(name: string) {
  const stream = process.stderr;
  let last = "";
  return {
    show(stage: RunStage, done: number, total: number): void {
      const line = `${name}: ${done}/${total} cases ${stage}`;
      if (line === last) return;
      last = line;
      stream.write(stream.isTTY ? `\r\x1b[K${line}` : `${line}\n`);
    },
    done(): void {
      if (stream.isTTY && last) stream.write("\r\x1b[K");
    },
  };
}

async function runWithProgress(
  client: Judgeval,
  suiteId: string,
  label: string,
  runCase: RunCase,
  options: RunOptions,
) {
  const bar = progress(label);
  try {
    return await client.testRuns.run(suiteId, runCase, {
      ...options,
      onProgress: bar.show,
    });
  } finally {
    bar.done();
  }
}

/** The names of a suite's cases by ID, fetched only when `needed`, such as when a case failed. */
export async function caseNamesIfFailed(
  client: Judgeval,
  suiteId: string,
  needed: number,
): Promise<Map<string, string>> {
  if (!needed) return new Map();
  const cases = await pages(
    (offset) => client.testSuites.listCases(suiteId, { offset }),
    "cases",
  );
  return new Map(
    cases.flatMap((c) => (c.name ? [[c.case_id, c.name] as const] : [])),
  );
}

/**
 * Start one run of a suite, play its cases and return the scored results:
 * in this process, or with Harbor. `label` names the run in what is printed.
 */
export type PlayRun = (
  suiteId: string,
  label: string,
  options: StartRunOptions,
) => Promise<{ run_id: string; results: CaseResult[] }>;

/**
 * Run one suite. Returns its Markdown report, its plain summary and how many cases failed.
 *
 * With `options.baseline`, the report also compares the first run with the
 * baseline it started with.
 */
export async function runSuite(
  client: Judgeval,
  suiteId: string,
  name: string,
  playRun: PlayRun,
  retryFailures: boolean,
  options: StartRunOptions,
): Promise<{ markdown: string; text: string; failures: number }> {
  const finished = await playRun(suiteId, name, options);
  let results = finished.results;
  const links = [link(client, suiteId, "run", finished.run_id)];
  const failedIds = results
    .filter((result) => result.passed === false)
    .map((result) => result.case_id);
  if (retryFailures && failedIds.length > 0) {
    // The agent and the judges are both models, so one retry of the failed
    // cases separates a flaky case from a real failure. Only cases that
    // failed: the server's last_failures also matches cases with no checks.
    const retry = await playRun(suiteId, `${name}, retry of failed cases`, {
      ...options,
      case_filter: { kind: "case_ids", case_ids: failedIds },
    });
    links.push(link(client, suiteId, "retry of failed cases", retry.run_id));
    const retried = new Map(retry.results.map((r) => [r.case_id, r]));
    results = results.map((result) => retried.get(result.case_id) ?? result);
  }
  const failures = results.filter((result) => result.passed === false).length;
  // The retry runs only the failed cases, so the first run is the one to compare.
  const comparison =
    options.baseline &&
    (await client.testRuns.get(finished.run_id)).baseline_run_id !== null
      ? await client.testRuns.compare(finished.run_id)
      : undefined;
  const changed =
    (comparison?.newly_failing.length ?? 0) +
    (comparison?.newly_passing.length ?? 0);
  const caseNames = await caseNamesIfFailed(
    client,
    suiteId,
    failures + changed,
  );
  let markdown = report(name, results, caseNames, links);
  let text = summary(name, results, caseNames, links);
  if (comparison) {
    const baselineUrl = client.testRuns.url(
      suiteId,
      comparison.baseline_run_id,
    );
    markdown += `\n\n${comparisonReport(comparison, baselineUrl, caseNames)}`;
    const compared = comparisonSummary(comparison, baselineUrl, caseNames);
    text += `\n${compared.replace(/^/gm, "  ")}`;
  } else if (options.baseline) {
    markdown += "\n\nNo baseline run to compare with yet.";
    text += "\n  No baseline run to compare with yet.";
  }
  return { markdown, text, failures };
}

/** Print a suite's summary and add its report to the GitHub Actions job summary. */
export function emit(markdown: string, text: string): void {
  console.log(`${text}\n`);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) appendFileSync(summaryPath, `${markdown}\n\n`);
}

/** The project name, and the suites named or else the ones in `judgment.json`. */
export function wantedSuites(
  root: string,
  suites: string[],
): { project: string; wanted: string[] } {
  const config = loadConfig(root);
  const wanted = suites.length > 0 ? suites : config.suites;
  if (wanted.length === 0) {
    throw new RunnerError(
      `No test suites to run: list them under "suites" in ${CONFIG_DIR}/judgment.json ` +
        "or pass --suite.",
    );
  }
  return { project: config.project, wanted };
}

/** `.judgment/run.ts`'s `run`, with a tracer active for the traces it produces. */
async function loadTracedRun(root: string, project: string): Promise<RunCase> {
  const runCase = await loadRun(root);
  // An agent that sets up its own tracer keeps it. Otherwise test traces go
  // to a development environment, apart from production traffic. The agent's
  // `Tracer.init` may still be running, so ours becomes active only if the
  // agent's has not by then; one that finishes later replaces ours.
  if (!hasActiveTracer()) {
    const tracer = await agentTracer().init({
      projectName: project,
      environment: "development",
      setActive: false,
    });
    if (!hasActiveTracer()) tracer.setActive();
  }
  return runCase;
}

/** What a run records about what is being tested, what started it and what to compare it with. */
export function runOptions(
  candidate: string | undefined,
  baseline?: string,
): StartRunOptions {
  const meta = ciMetadata();
  const sha = typeof meta.sha === "string" ? meta.sha : undefined;
  const inCi = ["true", "1"].includes((process.env.CI ?? "").toLowerCase());
  return {
    ...((candidate || sha) && { candidate: candidate || sha }),
    candidate_meta: meta,
    trigger: inCi ? "ci" : "manual",
    ...(baseline && { baseline: { candidate_prefix: baseline } }),
  };
}

/**
 * Run the named suites, or every suite in `judgment.json`. Returns how many cases failed.
 *
 * `cases` and `limit` play only some of each suite's cases: see `selectCases`.
 * `baseline` compares each run with the newest run whose candidate starts with it.
 */
export async function runSuites(
  root: string,
  suites: string[],
  candidate: string | undefined,
  retryFailures: boolean,
  concurrency: number,
  cases: string[] = [],
  limit?: number,
  baseline?: string,
): Promise<number> {
  const { project, wanted } = wantedSuites(root, suites);
  const runCase = await loadTracedRun(root, project);
  const client = await Judgeval.create({ projectName: project });
  let failures = 0;
  const selected = await selectSuites(client, wanted, cases, limit);
  for (const [suiteId, name, picked] of selected) {
    // Reported as each suite finishes, so a later suite's error loses nothing.
    const result = await runSuite(
      client,
      suiteId,
      name,
      (id, label, options) =>
        runWithProgress(client, id, label, runCase, {
          ...options,
          maxConcurrency: concurrency,
        }),
      retryFailures,
      { ...runOptions(candidate, baseline), case_filter: picked },
    );
    emit(result.markdown, result.text);
    failures += result.failures;
  }
  return failures;
}

/** One case of a started run, as the file another process plays it from. */
export interface HandedOverCase {
  run_id: string;
  case: StartedCase;
  /** The definition of the test environment the case names, or `null`. */
  environment: EnvironmentDefinition | null;
}

/**
 * Start a run of one suite and write `<case ID>.json` per case into `out`.
 *
 * Returns the run's ID and a line saying how many cases were written and
 * where the run is.
 */
export async function handOver(
  client: Judgeval,
  suiteId: string,
  name: string,
  out: string,
  options: StartRunOptions,
): Promise<{ runId: string; cases: number; line: string }> {
  const run = await client.testRuns.start(suiteId, options);
  const environments = run.environments ?? {};
  mkdirSync(out, { recursive: true });
  for (const testCase of run.cases) {
    const handedOver: HandedOverCase = {
      run_id: run.run_id,
      case: testCase,
      environment: testCase.environment
        ? environments[testCase.environment].definition
        : null,
    };
    // "wx": never replace a case file that another run wrote.
    writeFileSync(
      join(out, `${testCase.case_id}.json`),
      JSON.stringify(handedOver),
      { flag: "wx" },
    );
  }
  const [, where] = link(client, suiteId, "run", run.run_id);
  return {
    runId: run.run_id,
    cases: run.cases.length,
    line: `${name}: ${run.cases.length} cases in ${out}, run ${where}`,
  };
}

/** Hand over the named suites, or every suite in `judgment.json`. Returns a line per suite. */
export async function startSuites(
  root: string,
  suites: string[],
  candidate: string | undefined,
  out: string,
): Promise<string[]> {
  if (existsSync(out) && readdirSync(out).length > 0) {
    throw new RunnerError(
      `${out} is not empty. Give \`--out\` a new or empty folder, so no case ` +
        "file from another run is played.",
    );
  }
  const { project, wanted } = wantedSuites(root, suites);
  const client = await Judgeval.create({ projectName: project });
  const lines: string[] = [];
  for (const [suiteId, name] of await resolveSuites(client, wanted)) {
    const options = runOptions(candidate);
    lines.push((await handOver(client, suiteId, name, out, options)).line);
  }
  return lines;
}

/** The case in a file that `handOver` wrote. */
export function readCase(path: string): HandedOverCase {
  if (!existsSync(path)) {
    throw new RunnerError(
      `No test case file at ${path}. \`judgeval test start --out\` writes them.`,
    );
  }
  return readJson(path) as HandedOverCase;
}

/** Run the agent on the case in a handed-over file, through `.judgment/run.ts`. */
export async function play(root: string, path: string): Promise<void> {
  const { project } = loadConfig(root);
  const handedOver = readCase(path);
  const runCase = await loadTracedRun(root, project);
  await playCase(
    handedOver.run_id,
    handedOver.case,
    handedOver.environment,
    runCase,
  );
  await agentTracer().forceFlush();
}

/** The handed-over case's result, once Judgment has scored its trace. */
export async function waitForResult(
  client: Judgeval,
  handedOver: HandedOverCase,
  timeoutSeconds: number,
): Promise<CaseResult> {
  const runId = handedOver.run_id;
  const caseId = handedOver.case.case_id;
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    // ponytail: fetches every case's result to read one, so N waiting
    // processes make N requests of N rows per poll. Filter by case on the
    // results route once suites are large enough for that to matter.
    const { results } = await client.testRuns.results(runId);
    const result = results.find((r) => r.case_id === caseId);
    if (!result) {
      throw new RunnerError(`Run ${runId} has no case ${caseId}.`);
    }
    if (result.scored_at) return result;
    if (Date.now() > deadline) {
      throw new TestRunTimeoutError(
        `Case ${caseId} of run ${runId} is unscored after ${timeoutSeconds}s, ` +
          "which usually means it was not played or produced no trace.",
      );
    }
    await sleep(POLL_MS);
  }
}

/** One failed case as plain text: per failed check, what was expected, then the judge's reason. */
export function failedCheckLines(result: CaseResult): string[] {
  return failedCases([result], new Map()).flatMap((failed) =>
    failed.checks.flatMap(({ expected, reason }) => [
      expected.replace(/`/g, ""),
      ...(reason ? [`  ${reason}`] : []),
    ]),
  );
}
