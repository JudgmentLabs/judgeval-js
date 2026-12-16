/**
 * `judgeval test run --harbor`: play each case in its own container, with Harbor.
 *
 * Harbor (https://harborframework.com) runs a folder of tasks, each in a fresh
 * container, and scores each with a verifier. Here every test case becomes a
 * task. The container is the agent's own image, built from the `Dockerfile` at
 * its root. Harbor's `oracle` agent runs the task's `solve.sh`, which plays
 * the case with `judgeval test play`; the verifier waits for the case's score
 * with `judgeval test result` and writes it as Harbor's reward.
 *
 * Harbor and Docker are only needed on the machine that runs this. The image
 * needs judgeval installed, with Node and Bash to run it: Harbor's scripts
 * are Bash scripts, so an Alpine image has to add Bash. Credentials reach the containers as
 * environment variables, named in each `task.toml` but never written to it.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
// Not a named import: `parseEnv` is missing before Node 20.12, and a missing
// named export would stop the whole SDK from loading there.
import * as util from "node:util";
import { Judgeval } from "../Judgeval";
import type { StartRunOptions } from "./index";
import {
  CONFIG_DIR,
  RunnerError,
  emit,
  handOver,
  runOptions,
  runSuite,
  selectSuites,
  wantedSuites,
  type HandedOverCase,
  type PlayRun,
} from "./runner";

/**
 * The variables every container needs to reach Judgment. Those in the agent's
 * `.env`, and those named with `--env`, are passed on too.
 */
const JUDGMENT_VARIABLES = [
  "JUDGMENT_API_KEY",
  "JUDGMENT_ORG_ID",
  "JUDGMENT_API_URL",
];

/**
 * Seconds the verifier may wait for a score: `judgeval test result`'s own
 * 900-second wait, plus time to start.
 */
const VERIFIER_TIMEOUT_SECONDS = 960;

// Run from the image's WORKDIR, the agent's root, where the package manager
// puts the command in node_modules/.bin.
const WITH_BIN = 'PATH="$PWD/node_modules/.bin:$PATH"';
const JUDGEVAL = `${WITH_BIN} judgeval`;

const SOLVE_SH = `#!/bin/bash
${JUDGEVAL} test play /solution/case.json
`;

// `judgeval test result` exits 0 for a pass and 1 for a fail. On any other
// exit no reward is written, and Harbor reports the trial as an error.
const TEST_SH = `#!/bin/bash
${JUDGEVAL} test result /tests/case.json
code=$?
[ $code -le 1 ] && echo $((1 - code)) > /logs/verifier/reward.txt
exit 0
`;

const onPath = (command: string): boolean =>
  spawnSync(command, ["--version"], { stdio: "ignore" }).error === undefined;

/** How to start Harbor: installed, or else fetched by uv. */
function harborCommand(): string[] {
  if (onPath("harbor")) return ["harbor"];
  if (onPath("uvx")) return ["uvx", "--from", "harbor", "harbor"];
  throw new RunnerError(
    "--harbor needs Harbor: `uv tool install harbor`, or install uv so it can fetch it.",
  );
}

export function taskToml(
  caseId: string,
  image: string,
  variables: string[],
): string {
  // ${NAME:-} is read from the environment Harbor runs in.
  const passedOn = variables
    .map((name) => `${name} = "\${${name}:-}"`)
    .join("\n");
  return `schema_version = "1.4"

[task]
name = "judgment/${caseId}"

[environment]
docker_image = "${image}"

[environment.env]
${passedOn}

[verifier]
timeout_sec = ${VERIFIER_TIMEOUT_SECONDS}
`;
}

/** One Harbor task for the case in `caseFile`. */
export function writeTask(
  tasks: string,
  caseFile: string,
  image: string,
  variables: string[],
): void {
  const handedOver: HandedOverCase = JSON.parse(readFileSync(caseFile, "utf8"));
  const testCase = handedOver.case;
  const task = join(tasks, testCase.case_id);
  const scripts = [
    ["solution", "solve.sh", SOLVE_SH],
    ["tests", "test.sh", TEST_SH],
  ];
  for (const [folder, name, script] of scripts) {
    mkdirSync(join(task, folder), { recursive: true });
    copyFileSync(caseFile, join(task, folder, "case.json"));
    writeFileSync(join(task, folder, name), script);
  }
  writeFileSync(join(task, "instruction.md"), JSON.stringify(testCase.input));
  writeFileSync(
    join(task, "task.toml"),
    taskToml(testCase.case_id, image, variables),
  );
}

/**
 * Run a long command to its end with its output shown here, without blocking
 * this process. A blocked process cannot drop its idle API connection, and the
 * API's load balancer closes one after 60 s, so the next request would fail.
 * @returns The exit code, or null if the command did not start or was killed.
 */
function run(command: string, args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", (error) => {
      console.error(error.message);
      resolve(null);
    });
    child.on("close", resolve);
  });
}

/**
 * Build the agent's image from the `Dockerfile` at its root. Docker builds
 * from `context`: the root, or a folder above it when the image needs files
 * from the rest of a monorepo. Returns the image's name.
 */
async function buildImage(
  root: string,
  project: string,
  context: string,
): Promise<string> {
  if (!existsSync(join(root, "Dockerfile"))) {
    throw new RunnerError(
      `--harbor needs a Dockerfile in ${root} whose WORKDIR is the agent's root ` +
        "and that installs judgeval, Node and Bash.",
    );
  }
  if (!onPath("docker")) {
    throw new RunnerError("--harbor needs Docker to build the agent's image.");
  }
  if (relative(context, root).startsWith("..")) {
    throw new RunnerError(
      `--docker-context must be a folder that contains ${root}.`,
    );
  }
  // Each run leaves its cases, tasks and Harbor's logs in the work folder,
  // inside the build context. Unless Docker is told to skip it, the next
  // build sends it all and `COPY . .` puts it in the image.
  // The same goes for a .env: its credentials reach the containers as
  // environment variables and do not belong in the image.
  const ignoreFile = join(context, ".dockerignore");
  const ignored = existsSync(ignoreFile)
    ? readFileSync(ignoreFile, "utf8")
    : "";
  const notes = [
    [root, `${CONFIG_DIR}/harbor`, "earlier runs' logs stay"],
    [root, ".env", "its credentials stay"],
    // `COPY . .` takes the context's own .env as well as the agent's.
    ...(context === root ? [] : [[context, ".env", "its credentials stay"]]),
  ];
  for (const [folder, name, staysOut] of notes) {
    const path = relative(context, join(folder, name));
    // A monorepo's .dockerignore usually names it as a pattern for any folder.
    const covered = [path, `**/${name}`].some((pattern) =>
      ignored.includes(pattern),
    );
    if (existsSync(join(folder, name)) && !covered) {
      console.error(
        `Add ${path} to ${ignoreFile}, so ${staysOut} out of the image.`,
      );
    }
  }
  const slug = project
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const image = `judgment-test-${slug}`;
  const built = await run("docker", [
    "build",
    "-q",
    "-t",
    image,
    "-f",
    join(root, "Dockerfile"),
    context,
  ]);
  if (built !== 0) {
    throw new RunnerError(`docker build failed for ${root}.`);
  }
  // Harbor's scripts are Bash scripts that run judgeval with Node. Without
  // either, every case would only be reported as not scored.
  const runs = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--entrypoint",
      "bash",
      image,
      "-c",
      `${WITH_BIN} command -v node`,
    ],
    { stdio: "ignore" },
  );
  if (runs.status !== 0) {
    throw new RunnerError(
      `--harbor needs Bash and Node in the image built from ${root}/Dockerfile. ` +
        "An Alpine image has no Bash; add it with `apk add bash`.",
    );
  }
  return image;
}

/** What every run of a `--harbor` command plays with. */
interface HarborSetup {
  harbor: string[];
  image: string;
  /** The variables passed on to every container, by name. */
  variables: string[];
  /** The folder the runs' cases, tasks and Harbor's logs are kept in. */
  work: string;
  concurrency: number;
}

/** Start one run, play each of its cases in a container, and return the scored results. */
async function playWithHarbor(
  client: Judgeval,
  setup: HarborSetup,
  suiteId: string,
  label: string,
  options: StartRunOptions,
): ReturnType<PlayRun> {
  const { harbor, work } = setup;
  const cases = join(work, "cases");
  const tasks = join(work, "tasks");
  for (const folder of [cases, tasks]) {
    rmSync(folder, { recursive: true, force: true });
  }
  const handedOver = await handOver(client, suiteId, label, cases, options);
  console.log(handedOver.line);
  if (handedOver.cases > 0) {
    for (const file of readdirSync(cases).sort()) {
      writeTask(tasks, join(cases, file), setup.image, setup.variables);
    }
    await run(harbor[0], [
      ...harbor.slice(1),
      ...["run", "--yes", "--agent", "oracle", "--path", tasks],
      ...["--jobs-dir", join(work, "jobs")],
      ...["--n-concurrent", String(setup.concurrency)],
    ]);
  }
  const { results } = await client.testRuns.results(handedOver.runId);
  const unscored = results.filter((result) => !result.scored_at).length;
  if (unscored > 0) {
    throw new RunnerError(
      `${label}: ${unscored} of ${results.length} cases were not scored. ` +
        `Harbor's job log under ${CONFIG_DIR}/harbor/jobs says why.`,
    );
  }
  return { run_id: handedOver.runId, results };
}

/**
 * Run the named suites, or every suite in `judgment.json`, one container per
 * case. `cases` and `limit` play only some of each suite's cases, as they do
 * without Harbor. Returns how many cases failed.
 */
export async function runSuites(
  root: string,
  suites: string[],
  options: {
    candidate: string | undefined;
    retryFailures: boolean;
    concurrency: number;
    cases: string[];
    limit: number | undefined;
    /** Compare each run with the newest run whose candidate starts with this. */
    baseline?: string;
    /** More variables of this process to pass on to every container, by name. */
    variables: string[];
    /** The folder Docker builds from, when not the root. */
    context: string | undefined;
  },
): Promise<number> {
  const { project, wanted } = wantedSuites(root, suites);
  const harbor = harborCommand();
  const client = await Judgeval.create({ projectName: project });
  const selected = await selectSuites(
    client,
    wanted,
    options.cases,
    options.limit,
  );
  // Harbor reads each value from this process's environment. Only set values
  // are passed on: an empty JUDGMENT_API_URL would replace the default one.
  const envFile = join(root, ".env");
  if (existsSync(envFile) && !("parseEnv" in util)) {
    throw new RunnerError(
      "--harbor reads .env with Node 20.12 or later. Upgrade Node, or export its variables and move the file away.",
    );
  }
  const fromFile = existsSync(envFile)
    ? util.parseEnv(readFileSync(envFile, "utf8"))
    : {};
  for (const [name, value] of Object.entries(fromFile)) {
    process.env[name] ??= value;
  }
  const unset = options.variables.filter((name) => !process.env[name]);
  if (unset.length > 0) {
    throw new RunnerError(
      `--env ${unset.join(", ")}: not set here. Pass a variable's name, not NAME=value.`,
    );
  }
  const variables = [
    ...new Set([
      ...JUDGMENT_VARIABLES,
      ...Object.keys(fromFile),
      ...options.variables,
    ]),
  ]
    .filter((name) => process.env[name])
    .sort();
  const image = await buildImage(root, project, options.context ?? root);
  const work = join(root, CONFIG_DIR, "harbor");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, ".gitignore"), "*\n");

  const setup = {
    harbor,
    image,
    variables,
    work,
    concurrency: options.concurrency,
  };
  let failures = 0;
  for (const [suiteId, name, picked] of selected) {
    const result = await runSuite(
      client,
      suiteId,
      name,
      (id, label, startOptions) =>
        playWithHarbor(client, setup, id, label, startOptions),
      options.retryFailures,
      {
        ...runOptions(options.candidate, options.baseline),
        case_filter: picked,
      },
    );
    emit(result.markdown, result.text);
    failures += result.failures;
  }
  return failures;
}
