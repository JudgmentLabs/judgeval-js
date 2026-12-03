/** The `judgeval` command: `judgeval test ...`, as the Python SDK has it. */

import { relative } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { JUDGMENT_API_KEY, JUDGMENT_API_URL, JUDGMENT_ORG_ID } from "../env";
import { JudgmentApiClient } from "../internal/api";
import { JudgmentApi } from "../internal/api/operations";
import { Judgeval } from "../Judgeval";
import { VERSION } from "../version";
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
              --harbor             Play each case in its own container with Harbor, from the Dockerfile here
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
Also: judgeval version`;

/** A mistake in how the command was called; shown with exit code 2. */
class UsageError extends Error {}

const OPTIONS = {
  project: { type: "string", short: "p" },
  suite: { type: "string", short: "s", multiple: true },
  candidate: { type: "string" },
  "retry-failures": { type: "boolean" },
  concurrency: { type: "string" },
  harbor: { type: "boolean" },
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
  const suites = await runner.pages<{ name: string }>(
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

/** Run one `judgeval test` command. Returns its exit code. */
async function test(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: OPTIONS,
    allowPositionals: true,
  });
  const [command, ...rest] = positionals;
  const root = process.cwd();
  const suites = values.suite ?? [];
  if (values.help || !command) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }

  switch (command) {
    case "init":
      await testInit(values.project, suites);
      return 0;
    case "run": {
      const retry = values["retry-failures"] ?? false;
      if (values.harbor && retry) {
        throw new UsageError(
          "--retry-failures does not work with --harbor yet.",
        );
      }
      const concurrency = positiveNumber(
        "concurrency",
        values.concurrency ?? "4",
        true,
      );
      const failures = values.harbor
        ? await harbor.runSuites(root, suites, values.candidate, concurrency)
        : await runner.runSuites(
            root,
            suites,
            values.candidate,
            retry,
            concurrency,
          );
      if (failures > 0) console.error(`${failures} test case(s) failed`);
      return failures > 0 ? 1 : 0;
    }
    case "start": {
      if (!values.out)
        throw new UsageError("Pass --out: a new or empty folder.");
      const lines = await runner.startSuites(
        root,
        suites,
        values.candidate,
        values.out,
      );
      lines.forEach((line) => console.log(line));
      return 0;
    }
    case "play":
      await runner.play(root, caseFile(rest));
      return 0;
    case "result": {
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
    case "env": {
      const [action, ...names] = rest;
      if (action === "push") {
        const print = (line: string) => console.log(line);
        await environments.push(await projectClient(), root, names, print);
      } else if (action === "pull") {
        const lines = await environments.pull(
          await projectClient(),
          root,
          names,
          values.force,
        );
        lines.forEach((line) => console.log(line));
      } else if (action === "status") {
        const lines = await environments.status(await projectClient(), root);
        lines.forEach((line) => console.log(line));
      } else {
        throw new UsageError("`judgeval test env` takes push, pull or status.");
      }
      return 0;
    }
    default:
      throw new UsageError(`No such command: judgeval test ${command}`);
  }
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
    console.log(USAGE);
    return argv.length === 0 || argv.includes("--help") ? 0 : 2;
  } catch (error) {
    const fixable =
      error instanceof UsageError ||
      error instanceof runner.RunnerError ||
      error instanceof TestRunTimeoutError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
    // Anything else is the agent's own error, or a bug: the stack and its
    // cause are what the user needs.
    console.error(fixable ? `Error: ${(error as Error).message}` : error);
    return 2;
  }
}
