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
    symlinkSync(join(folder, "not-yet.env"), join(folder, ".env"));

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

describe("judgeval keys claim with other codes", () => {
  test("a personal code goes to its own route and variable", async () => {
    const fetch = stubClaim();
    const log = spyOn(console, "log").mockImplementation(() => {});
    const file = join(mkdtempSync(join(tmpdir(), "keys-")), ".env");
    writeFileSync(file, "JUDGMENT_INGEST_KEY=jli_kept\n");

    const code = await runCli([
      "keys",
      "claim",
      "jpc_code",
      "--env-file",
      file,
    ]);

    expect({
      code,
      url: String(fetch.mock.calls[0][0]),
      env: readFileSync(file, "utf8"),
    }).toEqual({
      code: 0,
      url: expect.stringMatching(/\/v1\/api-keys\/claim$/),
      env: "JUDGMENT_INGEST_KEY=jli_kept\nJUDGMENT_API_KEY=jli_secret\nJUDGMENT_ORG_ID=org-1\n",
    });
    fetch.mockRestore();
    log.mockRestore();
  });

  test("a key for another organization warns that the ID changed", async () => {
    const fetch = stubClaim();
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    const file = join(mkdtempSync(join(tmpdir(), "keys-")), ".env");
    writeFileSync(file, "JUDGMENT_ORG_ID=org-0\n");

    await runCli(["keys", "claim", "jpc_code", "--env-file", file]);

    expect(String(error.mock.calls)).toContain("JUDGMENT_ORG_ID=org-0");
    fetch.mockRestore();
    log.mockRestore();
    error.mockRestore();
  });

  test("a file it cannot read is refused, without spending the code", async () => {
    const fetch = stubClaim();
    const error = spyOn(console, "error").mockImplementation(() => {});
    const file = join(mkdtempSync(join(tmpdir(), "keys-")), ".env");
    writeFileSync(file, "", { mode: 0o200 });

    const code = await runCli([
      "keys",
      "claim",
      "jpc_code",
      "--env-file",
      file,
    ]);

    expect([code, fetch.mock.calls.length]).toEqual([2, 0]);
    fetch.mockRestore();
    error.mockRestore();
  });

  test("a code it does not know is refused", async () => {
    const fetch = stubClaim();
    const error = spyOn(console, "error").mockImplementation(() => {});
    const file = join(mkdtempSync(join(tmpdir(), "keys-")), ".env");

    const code = await runCli([
      "keys",
      "claim",
      "xyz_code",
      "--env-file",
      file,
    ]);

    expect([code, fetch.mock.calls.length]).toEqual([2, 0]);
    fetch.mockRestore();
    error.mockRestore();
  });
});
