import type { JudgmentApiClient } from "../internal/api/client";
import type {
  ApplyTestRunSuccessRequest,
  CreateTestRunRequest,
  PreparedTestRunResponse,
} from "../internal/api/models";
import { Logger } from "../utils/logger";
import { sleep } from "../utils/sleep";
import {
  type JudgeVersionPin,
  type OfflineExampleResult,
  type OfflineTestResult,
  type PassConditionFn,
  type TestConfig,
  computePassed,
} from "./types";
import {
  asArray,
  asRecord,
  asString,
  assertAllPassed,
  buildResults,
  displayResults,
  displayStart,
  normalizeJudgeVersions,
} from "./utils";

const TERMINAL_STATUSES = new Set(["completed", "error", "cancelled"]);
const ITEMS_PAGE_SIZE = 200;
const POLL_INTERVAL_MS = 2000;
const MAX_PAGES = 10_000;

/** Options accepted by {@link OfflineTestRunner.run}. */
export interface OfflineRunOptions {
  judgeVersions?: JudgeVersionPin[];
  datasetVersion?: number | string;
  passConditionFn?: PassConditionFn;
  assertTest?: boolean;
  timeoutSeconds?: number;
  /** Optional display name for the run; server auto-names it when omitted. */
  runName?: string;
}

/**
 * Executes the offline-test lifecycle for a test config: resolve the dataset
 * version, create the test run (its judges score each example's existing
 * trace), wait for terminal status, fetch results, evaluate the pass condition,
 * and report successes.
 */
export class OfflineTestRunner {
  private readonly _client: JudgmentApiClient;
  private readonly _projectId: string;
  private readonly _projectName: string;

  constructor(
    client: JudgmentApiClient,
    projectId: string,
    projectName: string,
  ) {
    this._client = client;
    this._projectId = projectId;
    this._projectName = projectName;
  }

  async resolveDatasetVersion(
    testConfig: TestConfig,
    datasetVersion?: number | string,
  ): Promise<Record<string, unknown>> {
    const response =
      await this._client.getV1projectsDatasetsByDatasetIdentifierVersions(
        this._projectId,
        testConfig.datasetId,
      );
    const versions = asArray(response.versions)
      .filter((v) => typeof v === "object" && v !== null)
      .map((v) => v as Record<string, unknown>);

    if (datasetVersion === undefined) {
      if (versions.length === 0) {
        throw new Error(
          `Dataset of test config '${testConfig.name}' has no versions`,
        );
      }
      return versions.reduce((best, v) =>
        Number(v.version_number ?? 0) > Number(best.version_number ?? 0)
          ? v
          : best,
      );
    }

    if (typeof datasetVersion === "number") {
      const match = versions.find(
        (v) => Number(v.version_number ?? 0) === datasetVersion,
      );
      if (match) return match;
    } else {
      const match = versions.find((v) => v.version_id === datasetVersion);
      if (match) return match;
    }
    throw new Error(
      `Dataset version ${JSON.stringify(datasetVersion)} does not exist for the dataset of test config '${testConfig.name}'`,
    );
  }

  createTestRun(
    testConfig: TestConfig,
    options: {
      datasetVersion?: number | string;
      judgeVersions?: JudgeVersionPin[];
      source?: CreateTestRunRequest["source"];
      name?: string;
    } = {},
  ): Promise<PreparedTestRunResponse> {
    const payload: CreateTestRunRequest = {
      test_config_id: testConfig.id,
      source: options.source ?? "sdk",
    };
    if (options.name) {
      payload.name = options.name;
    }
    if (typeof options.datasetVersion === "number") {
      payload.dataset_version_number = options.datasetVersion;
    } else if (typeof options.datasetVersion === "string") {
      payload.dataset_version_id = options.datasetVersion;
    }
    const normalized = normalizeJudgeVersions(options.judgeVersions);
    if (normalized) {
      payload.judge_versions =
        normalized as CreateTestRunRequest["judge_versions"];
    }

    return this._client.postV1projectsTestRuns(this._projectId, payload);
  }

  async waitForCompletion(
    testRunId: string,
    timeoutSeconds: number,
  ): Promise<string> {
    const start = Date.now();
    for (;;) {
      if ((Date.now() - start) / 1000 > timeoutSeconds) {
        throw new Error(
          `Test run ${testRunId} did not complete within ${timeoutSeconds}s`,
        );
      }
      const response = await this._client.getV1projectsTestRunsByTestRunId(
        this._projectId,
        testRunId,
      );
      const status = asString(asRecord(response.test_run).status);
      if (TERMINAL_STATUSES.has(status)) return status;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async fetchItems(
    testRunId: string,
  ): Promise<{ items: Record<string, unknown>[]; uiResultsUrl: string }> {
    const items: Record<string, unknown>[] = [];
    let uiResultsUrl = "";
    let cursor: string | undefined;
    let pageCount = 0;

    for (;;) {
      if (pageCount >= MAX_PAGES) {
        throw new Error(
          `fetchItems exceeded ${MAX_PAGES} pages for test run ${testRunId}`,
        );
      }
      const response = await this._client.getV1projectsTestRunsByTestRunIdItems(
        this._projectId,
        testRunId,
        ITEMS_PAGE_SIZE,
        cursor,
      );
      pageCount += 1;

      for (const item of asArray(response.results)) {
        items.push(asRecord(item));
      }
      if (!uiResultsUrl) uiResultsUrl = asString(response.ui_results_url);

      const nextCursor = response.next_cursor;
      if (!response.has_more || typeof nextCursor !== "string" || !nextCursor) {
        break;
      }
      cursor = nextCursor;
    }

    return { items, uiResultsUrl };
  }

  async reportSuccess(
    testRunId: string,
    prepared: PreparedTestRunResponse,
    items: Record<string, unknown>[],
    results: OfflineExampleResult[],
  ): Promise<void> {
    const refsByVersion = new Map<string, string>();
    const refsByName = new Map<string, string>();
    const versionKey = (
      exampleId: string,
      judgeId: string,
      major: number,
      minor: number,
    ): string => `${exampleId}\0${judgeId}\0${major}\0${minor}`;
    const nameKey = (exampleId: string, judgeName: string): string =>
      `${exampleId}\0${judgeName}`;

    for (const rawRef of asArray(prepared.evaluation_runs)) {
      const ref = asRecord(rawRef);
      const runId = ref.run_id;
      if (typeof runId !== "string" || !runId) continue;
      refsByVersion.set(
        versionKey(
          asString(ref.example_id),
          asString(ref.judge_id),
          Number(ref.judge_major_version ?? 0),
          Number(ref.judge_minor_version ?? 0),
        ),
        runId,
      );
      refsByName.set(
        nameKey(asString(ref.example_id), asString(ref.judge_name)),
        runId,
      );
    }

    const resultsByExample = new Map<string, OfflineExampleResult>();
    for (const result of results)
      resultsByExample.set(result.exampleId, result);

    const successes: ApplyTestRunSuccessRequest["successes"] = [];
    for (const item of items) {
      const exampleId = asString(item.example_id);
      const result = resultsByExample.get(exampleId);
      const successByIndex = result
        ? result.scorers.map((s) => s.success ?? null)
        : [];

      const scorerRows = asArray(item.scorers);
      for (let index = 0; index < scorerRows.length; index += 1) {
        const scorer = asRecord(scorerRows[index]);
        const evaluationRunId =
          refsByVersion.get(
            versionKey(
              exampleId,
              asString(scorer.judge_id),
              Number(scorer.judge_major_version ?? 0),
              Number(scorer.judge_minor_version ?? 0),
            ),
          ) ?? refsByName.get(nameKey(exampleId, asString(scorer.judge_name)));
        if (!evaluationRunId) {
          Logger.warning(
            `No evaluation run ref for scorer ${asString(scorer.judge_name)} of example ${exampleId}; skipping its success update`,
          );
          continue;
        }
        successes.push({
          evaluation_run_id: evaluationRunId,
          success: index < successByIndex.length ? successByIndex[index] : null,
        });
      }
    }

    if (successes.length === 0) return;
    await this._client.patchV1projectsTestRunsByTestRunIdSuccess(
      this._projectId,
      testRunId,
      { successes },
    );
  }

  async run(
    testConfig: TestConfig,
    options: OfflineRunOptions = {},
  ): Promise<OfflineTestResult> {
    // Removed options: plain-JS or untyped callers could still pass them, and
    // the run would silently score stored traces instead of their agent.
    if ("agentFunction" in options || "concurrency" in options) {
      throw new Error(
        "offlineTests.run no longer accepts agentFunction or concurrency. " +
          "Use judgeval.testSuites and judgeval.testRuns to test an agent.",
      );
    }
    const {
      judgeVersions,
      datasetVersion,
      passConditionFn,
      assertTest = false,
      timeoutSeconds = 600,
      runName,
    } = options;

    if (assertTest && !passConditionFn) {
      throw new Error(
        "assertTest=true requires a passConditionFn to decide whether each row passes.",
      );
    }

    const version = await this.resolveDatasetVersion(
      testConfig,
      datasetVersion,
    );
    const versionNumber = Number(version.version_number ?? 0);
    const exampleCount = Number(version.item_count ?? 0);
    displayStart(testConfig.name, this._projectName, exampleCount);
    Logger.info(`Dataset version ${versionNumber}: ${exampleCount} example(s)`);

    // Pin the run to the exact version that was resolved.
    const pinnedVersion =
      typeof datasetVersion === "string" ? datasetVersion : versionNumber;

    const prepared = await this.createTestRun(testConfig, {
      datasetVersion: pinnedVersion,
      judgeVersions,
      name: runName,
    });
    const testRun = asRecord(prepared.test_run);
    const testRunId = asString(testRun.id);
    let uiResultsUrl = asString(prepared.ui_results_url);
    Logger.info(`Created test run ${testRunId} over ${exampleCount} examples`);

    const status = await this.waitForCompletion(testRunId, timeoutSeconds);

    const { items, uiResultsUrl: itemsUrl } = await this.fetchItems(testRunId);
    if (itemsUrl) uiResultsUrl = itemsUrl;

    const results = buildResults(items, passConditionFn);
    if (passConditionFn) {
      await this.reportSuccess(testRunId, prepared, items, results);
    }

    displayResults(results, uiResultsUrl || undefined);

    const outcome: OfflineTestResult = {
      testRunId,
      status,
      uiResultsUrl: uiResultsUrl || undefined,
      results,
      passed: computePassed(results),
    };

    if (assertTest) assertAllPassed(outcome);
    return outcome;
  }
}
