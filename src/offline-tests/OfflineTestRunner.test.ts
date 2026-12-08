import { expect, test } from "bun:test";
import type { JudgmentApiClient } from "../internal/api/client";
import { OfflineTestRunner } from "./OfflineTestRunner";
import type { OfflineRunOptions, TestConfig } from "./index";

test("run rejects the removed agentFunction and concurrency options before any API call", async () => {
  const calls: string[] = [];
  const client = new Proxy(
    {},
    {
      get: (_target, name) => () => {
        calls.push(String(name));
        return Promise.reject(new Error("unexpected API call"));
      },
    },
  ) as JudgmentApiClient;
  const runner = new OfflineTestRunner(client, "p1", "proj");
  const config: TestConfig = {
    id: "t1",
    name: "nightly",
    datasetId: "d1",
    judges: [],
  };

  for (const removed of [{ agentFunction: () => {} }, { concurrency: 2 }]) {
    await expect(
      runner.run(config, removed as OfflineRunOptions),
    ).rejects.toThrow("no longer accepts agentFunction or concurrency");
  }
  expect(calls).toEqual([]);
});
