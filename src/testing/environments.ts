/**
 * Test environments kept as files: `.judgment/environments/<name>.json`.
 *
 * The file name is the environment's name. The file holds the definition's
 * `tools` and `seed`, and may hold a `description`:
 *
 *     {
 *       "description": "Ticket filing is down.",
 *       "tools": {"create_ticket": [{"return": {"error": "service unavailable"}}]},
 *       "seed": {"orders": []}
 *     }
 *
 * `judgeval test env push` publishes the files and `judgeval test env pull`
 * writes one for each environment the project has. A published version never
 * changes: pushing a definition that differs from the latest version adds the
 * next version, and cases keep the version they name until you change them.
 * `judgeval test env status` compares the files with what is published,
 * without changing either.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Judgeval } from "../Judgeval";
import type { EnvironmentDefinition, TestEnvironment } from "./index";
import { CONFIG_DIR, RunnerError } from "./runner";

export const ENVIRONMENTS_DIR = `${CONFIG_DIR}/environments`;
const DEFINITION_KEYS = ["tools", "seed"] as const;
// The names Judgment accepts for a test environment.
const NAME = /^[a-z0-9][a-z0-9_-]{0,99}$/;

interface EnvironmentFile {
  description: string | undefined;
  definition: EnvironmentDefinition;
}

/** An environment file's description and definition. */
function read(path: string): EnvironmentFile {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RunnerError(`${path} is not valid JSON: ${String(error)}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new RunnerError(`${path} must hold a JSON object.`);
  }
  const file = data as Record<string, unknown>;
  const known: string[] = ["description", ...DEFINITION_KEYS];
  const unknown = Object.keys(file)
    .filter((key) => !known.includes(key))
    .sort();
  if (unknown.length > 0) {
    throw new RunnerError(
      `${path} has keys a test environment does not take: ${unknown.join(", ")}. ` +
        'It takes "tools", "seed" and "description".',
    );
  }
  const description = file.description ?? undefined;
  if (description !== undefined && typeof description !== "string") {
    throw new RunnerError(`${path}: "description" must be text.`);
  }
  const definition = Object.fromEntries(
    DEFINITION_KEYS.filter((key) => key in file).map((key) => [key, file[key]]),
  );
  return { description, definition };
}

/** The environment files by name, in name order. */
function environmentFiles(root: string): Map<string, string> {
  const folder = join(root, ENVIRONMENTS_DIR);
  const names = existsSync(folder)
    ? readdirSync(folder).filter((file) => file.endsWith(".json"))
    : [];
  return new Map(
    names
      .sort()
      .map((file) => [file.slice(0, -".json".length), join(folder, file)]),
  );
}

async function latestVersions(client: Judgeval): Promise<Map<string, number>> {
  const { test_environments } = await client.testEnvironments.list();
  return new Map(test_environments.map((env) => [env.name, env.version]));
}

/** The published version, if its definition is `definition`. */
async function publishedAs(
  client: Judgeval,
  name: string,
  version: number,
  definition: EnvironmentDefinition,
): Promise<TestEnvironment | null> {
  const published = await client.testEnvironments.get(name, version);
  return isDeepStrictEqual(published.definition, definition) ? published : null;
}

function refuseInvalidNames(names: Iterable<string>): void {
  const invalid = [...names].filter((name) => !NAME.test(name));
  if (invalid.length > 0) {
    throw new RunnerError(
      `Not names a test environment can have: ${invalid.join(", ")}. A name ` +
        "starts with a lowercase letter or a digit, then lowercase letters, " +
        "digits, '-' and '_', 100 characters at most. Rename the files.",
    );
  }
}

/**
 * Publish the environment files, or only those named, printing a line for
 * each as it is published. Every file is read first, so a file that cannot be
 * published stops the push before anything is sent.
 */
export async function push(
  client: Judgeval,
  root: string,
  names: string[],
  print: (line: string) => void,
): Promise<void> {
  const files = environmentFiles(root);
  const missing = names.filter((name) => !files.has(name));
  if (missing.length > 0) {
    throw new RunnerError(
      `No file in ${ENVIRONMENTS_DIR}/ for: ${missing.join(", ")}.`,
    );
  }
  if (files.size === 0) {
    throw new RunnerError(
      `No environment files in ${ENVIRONMENTS_DIR}/. ` +
        "Add <name>.json there, or run `judgeval test env pull`.",
    );
  }
  const chosen = [...new Set(names.length > 0 ? names : files.keys())];
  refuseInvalidNames(chosen);
  const entries = chosen.map((name) => ({ name, ...read(files.get(name)!) }));
  const latest = await latestVersions(client);
  for (const { name, description, definition } of entries) {
    const version = latest.get(name);
    if (version === undefined) {
      const created = await client.testEnvironments.create({
        name,
        definition,
        ...(description !== undefined && { description }),
      });
      print(`${name}@${created.version} created`);
      continue;
    }
    const published = await publishedAs(client, name, version, definition);
    if (!published) {
      const added = await client.testEnvironments.addVersion(name, {
        definition,
        ...(description !== undefined && { description }),
      });
      print(
        `${name}@${added.version} added; cases that name ` +
          `${name}@${version} stay on it until you change them`,
      );
    } else if (
      description !== undefined &&
      description !== published.description
    ) {
      print(
        `${name}@${version} unchanged; its description differs and is ` +
          "published with the next change to the definition",
      );
    } else {
      print(`${name}@${version} unchanged`);
    }
  }
}

/** How a file's definition stands against the published versions, newest first. */
async function compared(
  client: Judgeval,
  name: string,
  latest: number,
  definition: EnvironmentDefinition,
): Promise<string> {
  for (let version = latest; version > 0; version--) {
    if (await publishedAs(client, name, version, definition)) {
      return version === latest
        ? `same as @${latest} (latest)`
        : `same as @${version}; Judgment has @${latest}`;
    }
  }
  return `differs from every version; push adds @${latest + 1}`;
}

/**
 * Compare each environment file with what is published, returning a line for
 * each. Reads only: nothing is published and no file is written.
 */
export async function status(
  client: Judgeval,
  root: string,
): Promise<string[]> {
  const files = environmentFiles(root);
  refuseInvalidNames(files.keys());
  const entries = new Map(
    [...files].map(([name, path]) => [name, read(path)] as const),
  );
  const latest = await latestVersions(client);
  if (entries.size === 0 && latest.size === 0) {
    return [
      `No environment files in ${ENVIRONMENTS_DIR}/, and this project has ` +
        "no test environments.",
    ];
  }
  const lines: string[] = [];
  for (const name of [
    ...new Set([...entries.keys(), ...latest.keys()]),
  ].sort()) {
    const version = latest.get(name);
    const entry = entries.get(name);
    if (version === undefined) {
      lines.push(`${name}: only local; push creates @1`);
    } else if (!entry) {
      lines.push(`${name}: only in Judgment (@${version}); pull writes it`);
    } else {
      const how = await compared(client, name, version, entry.definition);
      lines.push(`${name}: ${how}`);
    }
  }
  return lines;
}

/**
 * Write a file for the latest version of each environment, or only those
 * named, returning a line for each. Replaces a file only with `force`.
 */
export async function pull(
  client: Judgeval,
  root: string,
  names: string[],
  force = false,
): Promise<string[]> {
  const latest = await latestVersions(client);
  const missing = names.filter((name) => !latest.has(name));
  if (missing.length > 0) {
    throw new RunnerError(
      `This project has no test environment named: ${missing.join(", ")}.`,
    );
  }
  if (latest.size === 0) return ["This project has no test environments."];
  const folder = join(root, ENVIRONMENTS_DIR);
  mkdirSync(folder, { recursive: true });
  const lines: string[] = [];
  for (const name of new Set(names.length > 0 ? names : latest.keys())) {
    const version = latest.get(name)!;
    const file = `${ENVIRONMENTS_DIR}/${name}.json`;
    const skipped =
      `${name}@${version} skipped: ${file} exists ` +
      "(run `judgeval test env status` to compare)";
    const path = join(folder, `${name}.json`);
    if (existsSync(path) && !force) {
      lines.push(skipped);
      continue;
    }
    const environment = await client.testEnvironments.get(name, version);
    const data = {
      ...(environment.description && { description: environment.description }),
      ...environment.definition,
    };
    try {
      // "wx" refuses a file created while the version was being fetched.
      writeFileSync(path, JSON.stringify(data, null, 2) + "\n", {
        flag: force ? "w" : "wx",
      });
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      lines.push(skipped);
      continue;
    }
    lines.push(`${name}@${version} written to ${file}`);
  }
  return lines;
}
