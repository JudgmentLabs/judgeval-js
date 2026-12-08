import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli";

const KEY = {
  organization_id: "org-1",
  name: "my-agent",
  api_key: "jli_secret",
};

function stubClaim() {
  return spyOn(globalThis, "fetch").mockImplementation((() =>
    Promise.resolve(Response.json(KEY))) as unknown as typeof fetch);
}

describe("judgeval keys claim", () => {
  afterEach(() => {
    (
      globalThis.fetch as unknown as { mockRestore?: () => void }
    ).mockRestore?.();
  });

  test("writes the key to the env file without printing it", async () => {
    const fetch = stubClaim();
    const log = spyOn(console, "log").mockImplementation(() => {});
    const file = join(mkdtempSync(join(tmpdir(), "keys-")), ".env");
    writeFileSync(file, "OTHER=1\nJUDGMENT_INGEST_KEY=old\n");

    const code = await runCli([
      "keys",
      "claim",
      "jkc_code",
      "--env-file",
      file,
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      code: "jkc_code",
    });
    expect(readFileSync(file, "utf8")).toBe(
      "OTHER=1\nJUDGMENT_INGEST_KEY=jli_secret\nJUDGMENT_ORG_ID=org-1\n",
    );
    expect(String(log.mock.calls)).not.toContain("jli_secret");
    log.mockRestore();
  });

  test("refuses an env file git would commit", async () => {
    const fetch = stubClaim();
    const error = spyOn(console, "error").mockImplementation(() => {});
    const folder = mkdtempSync(join(tmpdir(), "keys-"));
    spawnSync("git", ["init", "-q", folder]);

    const code = await runCli([
      "keys",
      "claim",
      "jkc_code",
      "--env-file",
      join(folder, ".env"),
    ]);

    expect([code, fetch.mock.calls.length]).toEqual([2, 0]);
    error.mockRestore();
  });
});

describe("judgeval keys claim refuses", () => {
  test("a symlinked env file, without spending the code", async () => {
    const fetch = stubClaim();
    const error = spyOn(console, "error").mockImplementation(() => {});
    const folder = mkdtempSync(join(tmpdir(), "keys-"));
    writeFileSync(join(folder, "real.env"), "");
    symlinkSync(join(folder, "real.env"), join(folder, ".env"));

    const code = await runCli([
      "keys",
      "claim",
      "jkc_code",
      "--env-file",
      join(folder, ".env"),
    ]);

    expect([code, fetch.mock.calls.length]).toEqual([2, 0]);
    fetch.mockRestore();
    error.mockRestore();
  });

  test("a file it cannot write, without spending the code", async () => {
    const fetch = stubClaim();
    const error = spyOn(console, "error").mockImplementation(() => {});
    const folder = mkdtempSync(join(tmpdir(), "keys-"));

    const code = await runCli([
      "keys",
      "claim",
      "jkc_code",
      "--env-file",
      join(folder, "missing", ".env"),
    ]);

    expect([code, fetch.mock.calls.length]).toEqual([2, 0]);
    fetch.mockRestore();
    error.mockRestore();
  });
});
