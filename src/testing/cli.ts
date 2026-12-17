/** The `judgeval` command: `judgeval test ...`, as the Python SDK has it. */

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
// Not a named import: `parseArgs` is missing before Node 18.3, and a missing
// named export would stop the whole SDK from loading there.
import * as util from "node:util";
import type { ParseArgsConfig } from "node:util";
import { JUDGMENT_API_KEY, JUDGMENT_API_URL, JUDGMENT_ORG_ID } from "../env";
import { JudgmentApiClient } from "../internal/api";
import { JudgmentApi } from "../internal/api/operations";
import { Judgeval } from "../Judgeval";
import { JudgevalAPIError } from "../sql/client";
import { VERSION } from "../version";
import { datasetCli, DatasetUsageError } from "../datasets/cli";
import * as environments from "./environments";
import * as harbor from "./harbor";
import { TestRunTimeoutError } from "./index";
import * as runner from "./runner";

const USAGE = `Usage: judgeval test COMMAND [OPTIONS]

Run test suites against the agent in this folder.

  init      Create .judgment/ here: judgment.json and a run.ts to fill in
              -p, --project NAME   Project name; asked for on a terminal when not given
              -s, --suite NAME     A test suite \`judgeval test run\` runs by default; repeat for each
  run       Run test suites through .judgment/run.ts
              -s, --suite NAME     A test suite, by ID or name, to use instead of the ones in judgment.json
              --candidate TEXT     What is being tested, such as a git SHA or a model name
              --retry-failures     Run failed cases once more and count a case that then passes as passed
              --concurrency N      How many cases to run at a time (default 4)
              --case NAME          Play only this case, by ID or name, of each suite; repeat for each
              --limit N            Play only the first N cases of each suite, or of the ones --case names
                                   Each suite must contain every case that --case names
              --baseline PREFIX    Compare each run with the newest fully scored run whose candidate starts with PREFIX, such as main-
              --harbor             Play each case in its own container with Harbor, from the Dockerfile here
              --env NAME           With --harbor: a variable to pass to the containers, besides Judgment's and .env's; repeat for each
              --docker-context DIR With --harbor: the folder Docker builds from, when the Dockerfile needs files above this one
  start     Start test runs and write each case to a file, to be played elsewhere
              -o, --out DIR        A new or empty folder to write one <case ID>.json per case into
              -s, --suite NAME, --candidate TEXT
  play FILE     Run the agent on one handed-over case (FILE defaults to $JUDGMENT_TEST_CASE)
  result FILE   Wait for one handed-over case's score
              --timeout SECONDS    Seconds to wait for the case to be scored (default 900)
  env push [NAME...]    Publish the test environments in .judgment/environments/
  env pull [NAME...]    Write a file for each of the project's test environments
              --force              Replace files that exist, losing their local changes
  env status            Compare the files with the project's test environments

Exit codes: 1 if a test case fails, 2 if the command could not do its job.
Also: judgeval version
      judgeval keys claim CODE [--env-file .env]   Write the API key a claim code reserved to an env file
      judgeval dataset import SOURCE --name NAME   Create a dataset from a table and the files it names (--help for options)`;

/** A mistake in how the command was called; shown with exit code 2. */
class UsageError extends Error {}

const OPTIONS = {
  project: { type: "string", short: "p" },
  suite: { type: "string", short: "s", multiple: true },
  candidate: { type: "string" },
  "retry-failures": { type: "boolean" },
  concurrency: { type: "string" },
  harbor: { type: "boolean" },
  case: { type: "string", multiple: true },
  limit: { type: "string" },
  baseline: { type: "string" },
  env: { type: "string", multiple: true },
  "docker-context": { type: "string" },
  out: { type: "string", short: "o" },
  timeout: { type: "string" },
  force: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} satisfies ParseArgsConfig["options"];

function positiveNumber(name: string, text: string, integer: boolean): number {
  const value = Number(text);
  if (!(value > 0) || (integer && !Number.isInteger(value))) {
    throw new UsageError(`--${name} must be a positive number, not ${text}.`);
  }
  return value;
}

/** Show the options numbered from 1 and ask for one; returns its index. */
async function choose(label: string, options: string[]): Promise<number> {
  options.forEach((option, index) => console.log(`  ${index + 1}. ${option}`));
  const terminal = createInterface(process.stdin, process.stdout);
  try {
    for (;;) {
      const chosen = Number(await terminal.question(`${label}: `));
      if (Number.isInteger(chosen) && chosen >= 1 && chosen <= options.length) {
        return chosen - 1;
      }
    }
  } finally {
    terminal.close();
  }
}

async function ask(label: string, fallback: string): Promise<string> {
  const terminal = createInterface(process.stdin, process.stdout);
  try {
    return (await terminal.question(`${label} [${fallback}]: `)) || fallback;
  } finally {
    terminal.close();
  }
}

/** Ask which of the organization's projects this agent belongs to. */
async function chooseProject(): Promise<string> {
  const client = new JudgmentApiClient(
    JUDGMENT_API_URL,
    JUDGMENT_API_KEY!,
    JUDGMENT_ORG_ID!,
  );
  const { projects } = await new JudgmentApi(client.api).listProjects();
  const names = projects.map((project) => project.project_name).sort();
  if (names.length === 0) {
    throw new runner.RunnerError(
      "This organization has no projects. Create one in Judgment first.",
    );
  }
  return names[await choose("Project", names)];
}

/** Ask which of the project's test suites is the baseline, or create one. */
async function chooseBaselineSuite(client: Judgeval): Promise<string> {
  const suites = await runner.pages(
    (offset) => client.testSuites.list(offset),
    "test_suites",
  );
  const names = suites.map((suite) => suite.name);
  const chosen = await choose("Baseline test suite", [
    ...names,
    "Create a new test suite",
  ]);
  if (chosen < names.length) return names[chosen];
  const name = await ask("Name for the new test suite", "Baseline");
  await client.testSuites.create({ name });
  return name;
}

async function testInit(project: string | undefined, suites: string[]) {
  if (!JUDGMENT_API_KEY || !JUDGMENT_ORG_ID) {
    throw new UsageError(
      "Set JUDGMENT_API_KEY and JUDGMENT_ORG_ID, in the environment or a .env file.",
    );
  }
  // A coding agent or CI has no terminal, and must never be left waiting on a prompt.
  const interactive = process.stdin.isTTY === true;
  if (!project && !interactive) {
    throw new UsageError("Pass --project: there is no terminal to ask on.");
  }
  const root = process.cwd();
  runner.refuseExisting(root);
  project ||= await chooseProject();
  if (suites.length === 0 && interactive) {
    const client = await Judgeval.create({ projectName: project });
    suites = [await chooseBaselineSuite(client)];
  }
  for (const path of runner.init(root, project, suites)) {
    console.log(`Wrote ${relative(root, path)}`);
  }
  if (suites.length === 0) {
    console.log(
      'No test suite set: add its name or ID to "suites" in ' +
        ".judgment/judgment.json, or pass --suite to `judgeval test run`.",
    );
  }
}

/** A client for the project that .judgment/judgment.json names. */
function projectClient(): Promise<Judgeval> {
  const { project } = runner.loadConfig(process.cwd());
  return Judgeval.create({ projectName: project });
}

function caseFile(positionals: string[]): string {
  const file = positionals[0] ?? process.env.JUDGMENT_TEST_CASE;
  if (!file) {
    throw new UsageError(
      "Give a test case file that `judgeval test start --out` wrote.",
    );
  }
  return file;
}

function parseTestArgs(argv: string[]) {
  return util.parseArgs({
    args: argv,
    options: OPTIONS,
    allowPositionals: true,
  });
}

/** One `judgeval test` command as it was called. */
interface Invocation {
  root: string;
  suites: string[];
  values: ReturnType<typeof parseTestArgs>["values"];
  /** The arguments after the command's name. */
  rest: string[];
}

const printLines = (lines: string[]) =>
  lines.forEach((line) => console.log(line));

async function runCommand(invocation: Invocation): Promise<number> {
  const { root, suites, values } = invocation;
  const retry = values["retry-failures"] ?? false;
  if (!values.harbor && (values.env || values["docker-context"])) {
    throw new UsageError("--env and --docker-context need --harbor.");
  }
  const concurrency = positiveNumber(
    "concurrency",
    values.concurrency ?? "4",
    true,
  );
  const cases = values.case ?? [];
  const limit =
    values.limit === undefined
      ? undefined
      : positiveNumber("limit", values.limit, true);
  const failures = values.harbor
    ? await harbor.runSuites(root, suites, {
        candidate: values.candidate,
        retryFailures: retry,
        concurrency,
        cases,
        limit,
        baseline: values.baseline,
        variables: values.env ?? [],
        context: values["docker-context"]
          ? resolve(values["docker-context"])
          : undefined,
      })
    : await runner.runSuites(
        root,
        suites,
        values.candidate,
        retry,
        concurrency,
        cases,
        limit,
        values.baseline,
      );
  if (failures > 0) console.error(`${failures} test case(s) failed`);
  return failures > 0 ? 1 : 0;
}

async function startCommand(invocation: Invocation): Promise<number> {
  const { root, suites, values } = invocation;
  if (!values.out) throw new UsageError("Pass --out: a new or empty folder.");
  printLines(
    await runner.startSuites(root, suites, values.candidate, values.out),
  );
  return 0;
}

async function resultCommand(invocation: Invocation): Promise<number> {
  const { values, rest } = invocation;
  const timeout = positiveNumber("timeout", values.timeout ?? "900", false);
  const result = await runner.waitForResult(
    await projectClient(),
    runner.readCase(caseFile(rest)),
    timeout,
  );
  if (result.passed !== false) return 0;
  runner.failedCheckLines(result).forEach((line) => console.error(line));
  return 1;
}

/** `judgeval test env ACTION [NAME...]`, by action. */
const ENV_ACTIONS = new Map<
  string,
  (client: Judgeval, names: string[], invocation: Invocation) => Promise<void>
>([
  // Printed as each is published, so a failure part-way shows what was sent.
  [
    "push",
    (client, names, { root }) =>
      environments.push(client, root, names, (line) => console.log(line)),
  ],
  [
    "pull",
    async (client, names, { root, values }) =>
      printLines(await environments.pull(client, root, names, values.force)),
  ],
  [
    "status",
    async (client, _names, { root }) =>
      printLines(await environments.status(client, root)),
  ],
]);

async function envCommand(invocation: Invocation): Promise<number> {
  const [name, ...names] = invocation.rest;
  const action = ENV_ACTIONS.get(name);
  if (!action) {
    throw new UsageError("`judgeval test env` takes push, pull or status.");
  }
  await action(await projectClient(), names, invocation);
  return 0;
}

/** Each `judgeval test` command, returning its exit code. */
const COMMANDS = new Map<string, (invocation: Invocation) => Promise<number>>([
  [
    "init",
    async ({ values, suites }) => (await testInit(values.project, suites), 0),
  ],
  ["run", runCommand],
  ["start", startCommand],
  [
    "play",
    async ({ root, rest }) => (await runner.play(root, caseFile(rest)), 0),
  ],
  ["result", resultCommand],
  ["env", envCommand],
]);

/** Run one `judgeval test` command. Returns its exit code. */
async function test(argv: string[]): Promise<number> {
  const { values, positionals } = parseTestArgs(argv);
  const [name, ...rest] = positionals;
  if (values.help || !name) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const command = COMMANDS.get(name);
  if (!command) throw new UsageError(`No such command: judgeval test ${name}`);
  return await command({
    root: process.cwd(),
    suites: values.suite ?? [],
    values,
    rest,
  });
}

/** An env file's text with NAME=value lines set, replacing lines that set the same names. */
function withEnvVars(text: string, vars: Record<string, string>): string {
  const names = Object.keys(vars).map((name) => `${name}=`);
  const lines = text
    .split("\n")
    .filter((line) => !names.some((name) => line.startsWith(name)));
  if (lines[lines.length - 1] === "") lines.pop();
  for (const [name, value] of Object.entries(vars)) {
    lines.push(`${name}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * By the claim code's prefix: the route that redeems it, and the variable its
 * key belongs in. An ingest key goes to the tracer, a personal key to the SDK.
 */
const CLAIMS = new Map([
  [
    "jkc_",
    { route: "/v1/ingest-api-keys/claim", variable: "JUDGMENT_INGEST_KEY" },
  ],
  ["jpc_", { route: "/v1/api-keys/claim", variable: "JUDGMENT_API_KEY" }],
]);

/**
 * `judgeval keys claim CODE`: swap a claim code from the create_ingest_api_key
 * or create_personal_api_key tool for the key it reserved, and write it to an
 * env file. Prints only the variable names, so the key never reaches a terminal
 * or a coding agent.
 */
async function keys(argv: string[]): Promise<number> {
  const { values, positionals } = util.parseArgs({
    args: argv,
    options: { "env-file": { type: "string" } },
    allowPositionals: true,
  });
  const [action, code] = positionals;
  if (action !== "claim" || !code) {
    throw new UsageError("Usage: judgeval keys claim CODE [--env-file .env]");
  }
  const claim = CLAIMS.get(code.slice(0, 4));
  if (!claim) {
    throw new UsageError("Not a claim code. One starts with jkc_ or jpc_.");
  }
  const file = values["env-file"] ?? ".env";
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new UsageError(`${file} is a symlink. Pass the file itself.`);
  }
  // Exit 1: git would commit the file, as it is tracked or not ignored.
  // Exit 128, or no git: the file is outside a repository.
  const ignored = spawnSync(
    "git",
    ["check-ignore", "-q", "--", basename(file)],
    {
      cwd: dirname(resolve(file)),
    },
  );
  if (ignored.status === 1) {
    throw new UsageError(`git would commit ${file}. Ignore it first.`);
  }
  // Before redeeming, so a file that cannot be written or read does not spend
  // the code.
  appendFileSync(file, "", { mode: 0o600 });
  readFileSync(file);
  const response = await fetch(new URL(claim.route, JUDGMENT_API_URL), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (!response.ok) {
    throw new UsageError(`${response.status} ${await response.text()}`);
  }
  const key = (await response.json()) as {
    organization_id: string;
    name: string;
    api_key: string;
  };
  // Read again: the file may have changed while the request was out.
  const before = readFileSync(file, "utf8");
  writeFileSync(
    file,
    withEnvVars(before, {
      [claim.variable]: key.api_key,
      JUDGMENT_ORG_ID: key.organization_id,
    }),
  );
  const replaced = /^JUDGMENT_ORG_ID=(.*)$/m.exec(before)?.[1];
  if (replaced && replaced !== key.organization_id) {
    console.error(
      `Warning: ${file} had JUDGMENT_ORG_ID=${replaced}. Other keys in it may belong to that organization.`,
    );
  }
  console.log(
    `Wrote ${claim.variable} and JUDGMENT_ORG_ID for key '${key.name}' to ${file}.`,
  );
  return 0;
}

/**
 * Run the `judgeval` command with these arguments. Returns its exit code.
 *
 * @internal The `judgeval` executable calls this; it is not part of the SDK's API.
 */
export async function runCli(argv: string[]): Promise<number> {
  try {
    if (argv[0] === "version") {
      console.log(`Judgeval CLI v${VERSION}`);
      return 0;
    }
    if (argv[0] === "test") return await test(argv.slice(1));
    if (argv[0] === "keys") return await keys(argv.slice(1));
    if (argv[0] === "dataset") return await datasetCli(argv.slice(1));
    console.log(USAGE);
    return argv.includes("--help") || argv.includes("-h") ? 0 : 2;
  } catch (error) {
    const fixable =
      error instanceof UsageError ||
      error instanceof DatasetUsageError ||
      error instanceof runner.RunnerError ||
      error instanceof TestRunTimeoutError ||
      error instanceof JudgevalAPIError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
    // Anything else is the agent's own error, or a bug: the stack and its
    // cause are what the user needs.
    console.error(fixable ? `Error: ${(error as Error).message}` : error);
    return 2;
  }
}
