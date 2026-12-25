import createClient from "openapi-fetch";
import type { RequestBody } from "./models";
import type { paths } from "./schema";
import type { ConversationSnapshot } from "../../datasets/atif";

/** Typed client for the /v1 routes the SDK calls, checked against the committed spec. */
export class JudgmentApiClient {
  readonly api: ReturnType<typeof createClient<paths>>;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly organizationId: string,
  ) {
    this.api = createClient<paths>({
      baseUrl,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Organization-Id": organizationId,
      },
    });
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }
  getApiKey(): string {
    return this.apiKey;
  }
  getOrganizationId(): string {
    return this.organizationId;
  }

  postV1projectsResolve(payload: RequestBody<"/v1/projects/resolve/", "post">) {
    return ok(this.api.POST("/v1/projects/resolve/", { body: payload }));
  }

  postV1projectsDatasets(
    projectId: string,
    payload: RequestBody<"/v1/projects/{projectId}/datasets", "post">,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/datasets", {
        params: { path: { projectId } },
        body: payload,
      }),
    );
  }

  getV1projectsDatasets(projectId: string) {
    return ok(
      this.api.GET("/v1/projects/{projectId}/datasets", {
        params: { path: { projectId } },
      }),
    );
  }

  getV1projectsDatasetsByDatasetIdentifier(
    projectId: string,
    datasetIdentifier: string,
  ) {
    return ok(
      this.api.GET("/v1/projects/{projectId}/datasets/{datasetIdentifier}", {
        params: { path: { projectId, datasetIdentifier } },
      }),
    );
  }

  postV1projectsDatasetsByDatasetIdentifierExamples(
    projectId: string,
    datasetIdentifier: string,
    payload: RequestBody<
      "/v1/projects/{projectId}/datasets/{datasetIdentifier}/examples",
      "post"
    >,
  ) {
    return ok(
      this.api.POST(
        "/v1/projects/{projectId}/datasets/{datasetIdentifier}/examples",
        { params: { path: { projectId, datasetIdentifier } }, body: payload },
      ),
    );
  }

  postV1projectsDatasetsByDatasetIdentifierDraft(
    projectId: string,
    datasetIdentifier: string,
    payload: RequestBody<
      "/v1/projects/{projectId}/datasets/{datasetIdentifier}/draft",
      "post"
    >,
  ) {
    return ok(
      this.api.POST(
        "/v1/projects/{projectId}/datasets/{datasetIdentifier}/draft",
        { params: { path: { projectId, datasetIdentifier } }, body: payload },
      ),
    );
  }

  postV1projectsDatasetsByDatasetIdentifierDraftExamples(
    projectId: string,
    datasetIdentifier: string,
    draftId: string,
    payload: RequestBody<
      "/v1/projects/{projectId}/datasets/{datasetIdentifier}/draft/{draftId}/examples",
      "post"
    >,
  ) {
    return ok(
      this.api.POST(
        "/v1/projects/{projectId}/datasets/{datasetIdentifier}/draft/{draftId}/examples",
        {
          params: { path: { projectId, datasetIdentifier, draftId } },
          body: payload,
        },
      ),
    );
  }

  postV1projectsDatasetsByDatasetIdentifierDraftPublish(
    projectId: string,
    datasetIdentifier: string,
    draftId: string,
  ) {
    return ok(
      this.api.POST(
        "/v1/projects/{projectId}/datasets/{datasetIdentifier}/draft/{draftId}/publish",
        { params: { path: { projectId, datasetIdentifier, draftId } } },
      ),
    );
  }

  deleteV1projectsDatasetsByDatasetIdentifierDraft(
    projectId: string,
    datasetIdentifier: string,
  ) {
    return ok(
      this.api.DELETE(
        "/v1/projects/{projectId}/datasets/{datasetIdentifier}/draft",
        { params: { path: { projectId, datasetIdentifier } } },
      ),
    );
  }

  deleteV1projectsDatasetsByDatasetIdentifierDraftByDraftId(
    projectId: string,
    datasetIdentifier: string,
    draftId: string,
  ) {
    return ok(
      this.api.DELETE(
        "/v1/projects/{projectId}/datasets/{datasetIdentifier}/draft/{draftId}",
        { params: { path: { projectId, datasetIdentifier, draftId } } },
      ),
    );
  }

  getV1projectsDatasetsByDatasetIdentifierVersions(
    projectId: string,
    datasetIdentifier: string,
  ) {
    return ok(
      this.api.GET(
        "/v1/projects/{projectId}/datasets/{datasetIdentifier}/versions",
        { params: { path: { projectId, datasetIdentifier } } },
      ),
    );
  }

  getV1projectsDatasetsByDatasetIdentifierPage(
    projectId: string,
    datasetIdentifier: string,
    version?: number,
    limit?: number,
    cursor_created_at?: string,
    cursor_example_id?: string,
  ) {
    return ok(
      this.api.GET(
        "/v1/projects/{projectId}/datasets/{datasetIdentifier}/page",
        {
          params: {
            path: { projectId, datasetIdentifier },
            query: { version, limit, cursor_created_at, cursor_example_id },
          },
        },
      ),
    );
  }

  postV1projectsTestRuns(
    projectId: string,
    payload: RequestBody<"/v1/projects/{projectId}/test-runs", "post">,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/test-runs", {
        params: { path: { projectId } },
        body: payload,
      }),
    );
  }

  getV1projectsTestRunsByTestRunId(projectId: string, testRunId: string) {
    return ok(
      this.api.GET("/v1/projects/{projectId}/test-runs/{testRunId}", {
        params: { path: { projectId, testRunId } },
      }),
    );
  }

  getV1projectsTestRunsByTestRunIdItems(
    projectId: string,
    testRunId: string,
    limit?: number,
    cursor?: string,
  ) {
    return ok(
      this.api.GET("/v1/projects/{projectId}/test-runs/{testRunId}/items", {
        params: { path: { projectId, testRunId }, query: { limit, cursor } },
      }),
    );
  }

  patchV1projectsTestRunsByTestRunIdSuccess(
    projectId: string,
    testRunId: string,
    payload: RequestBody<
      "/v1/projects/{projectId}/test-runs/{testRunId}/success",
      "patch"
    >,
  ) {
    return ok(
      this.api.PATCH("/v1/projects/{projectId}/test-runs/{testRunId}/success", {
        params: { path: { projectId, testRunId } },
        body: payload,
      }),
    );
  }

  getV1projectsTestConfigs(projectId: string, dataset_id?: string) {
    return ok(
      this.api.GET("/v1/projects/{projectId}/test-configs", {
        params: { path: { projectId }, query: { dataset_id } },
      }),
    );
  }

  postV1projectsTestConfigs(
    projectId: string,
    payload: RequestBody<"/v1/projects/{projectId}/test-configs", "post">,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/test-configs", {
        params: { path: { projectId } },
        body: payload,
      }),
    );
  }

  getV1projectsTestConfigsByTestConfigId(
    projectId: string,
    testConfigId: string,
  ) {
    return ok(
      this.api.GET("/v1/projects/{projectId}/test-configs/{testConfigId}", {
        params: { path: { projectId, testConfigId } },
      }),
    );
  }

  deleteV1projectsTestConfigsByTestConfigId(
    projectId: string,
    testConfigId: string,
  ) {
    return ok(
      this.api.DELETE("/v1/projects/{projectId}/test-configs/{testConfigId}", {
        params: { path: { projectId, testConfigId } },
      }),
    );
  }

  getV1projectsExperimentsByRunId(
    projectId: string,
    runId: string,
    limit?: number,
    cursor?: string,
  ) {
    return ok(
      this.api.GET("/v1/projects/{projectId}/experiments/{runId}", {
        params: { path: { projectId, runId }, query: { limit, cursor } },
      }),
    );
  }

  postV1projectsEvalResultsExamples(
    projectId: string,
    payload: RequestBody<
      "/v1/projects/{projectId}/eval-results/examples",
      "post"
    >,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/eval-results/examples", {
        params: { path: { projectId } },
        body: payload,
      }),
    );
  }

  postV1projectsEvalQueueExamples(
    projectId: string,
    payload: RequestBody<
      "/v1/projects/{projectId}/eval-queue/examples",
      "post"
    >,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/eval-queue/examples", {
        params: { path: { projectId } },
        body: payload,
      }),
    );
  }

  /**
   * Returns the raw result rather than throwing, so the caller can read the
   * status and `Retry-After` of a failed request to decide whether to retry.
   */
  postV1projectsObservations(
    projectId: string,
    payload: RequestBody<"/v1/projects/{projectId}/observations", "post">,
    signal?: AbortSignal,
  ) {
    return this.api.POST("/v1/projects/{projectId}/observations", {
      params: { path: { projectId } },
      body: payload,
      signal,
    });
  }

  postV1projectsTracesByTraceIdTags(
    projectId: string,
    traceId: string,
    payload: RequestBody<
      "/v1/projects/{projectId}/traces/{traceId}/tags",
      "post"
    >,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/traces/{traceId}/tags", {
        params: { path: { projectId, traceId } },
        body: payload,
      }),
    );
  }

  postV1projectsJudges(
    projectId: string,
    payload: RequestBody<"/v1/projects/{projectId}/judges", "post">,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/judges", {
        params: { path: { projectId } },
        body: payload,
      }),
    );
  }

  postV1projectsJudgeResults(
    projectId: string,
    payload: RequestBody<"/v1/projects/{projectId}/judge-results", "post">,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/judge-results", {
        params: { path: { projectId } },
        body: payload,
      }),
    );
  }

  patchV1projectsJudgesByJudgeId(
    projectId: string,
    judgeId: string,
    payload: RequestBody<"/v1/projects/{projectId}/judges/{judgeId}", "patch">,
  ) {
    return ok(
      this.api.PATCH("/v1/projects/{projectId}/judges/{judgeId}", {
        params: { path: { projectId, judgeId } },
        body: payload,
      }),
    );
  }

  postV1projectsJudgesByJudgeIdLookup(
    projectId: string,
    judgeId: string,
    payload: RequestBody<
      "/v1/projects/{projectId}/judges/{judgeId}/lookup",
      "post"
    >,
  ) {
    return ok(
      this.api.POST("/v1/projects/{projectId}/judges/{judgeId}/lookup", {
        params: { path: { projectId, judgeId } },
        body: payload,
      }),
    );
  }

  // The dataset object upload and conversation snapshot routes are hidden
  // from the public spec while they sit behind the tests_redesign flag, so
  // they have no typed paths.
  postV1projectsDatasetObjectsUploads(
    projectId: string,
    payload: { content_type: string; size_bytes: number },
  ) {
    return this.postUnlisted<{
      upload_id: string;
      upload_url: string;
      expires_in_seconds: number;
    }>(
      `/v1/projects/${encodeURIComponent(projectId)}/dataset-objects/uploads`,
      payload,
    );
  }

  postV1projectsDatasetObjectsUploadsComplete(
    projectId: string,
    uploadId: string,
    payload: { filename: string },
  ) {
    return this.postUnlisted<{ object: DatasetObject }>(
      `/v1/projects/${encodeURIComponent(projectId)}/dataset-objects/uploads/${encodeURIComponent(uploadId)}/complete`,
      payload,
    );
  }

  postV1projectsConversationSnapshots(
    projectId: string,
    payload: ConversationSnapshot,
  ) {
    return this.postUnlisted<{ object: DatasetObject }>(
      `/v1/projects/${encodeURIComponent(projectId)}/conversation-snapshots`,
      payload,
    );
  }

  // Hidden from the public spec while attaching files is rolled out.
  postV1projectsTraceFilesUploads(
    projectId: string,
    payload: { id: string; content_type: string; size_bytes: number },
    signal: AbortSignal,
  ) {
    return this.postUnlisted<{
      upload_url: string;
      expires_in_seconds: number;
    }>(
      `/v1/projects/${encodeURIComponent(projectId)}/trace-files/uploads`,
      payload,
      signal,
    );
  }

  private async postUnlisted<T>(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
        "X-Organization-Id": this.organizationId,
      },
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    if (!response.ok) throw new HttpError(response.status, text);
    return JSON.parse(text) as T;
  }
}

/** A refused request, as `HTTP <status>: <body>`, keeping the status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`HTTP ${status}: ${body}`);
  }
}

/** A file stored in Judgment; its `id` is the value of a `file` column. */
export interface DatasetObject {
  id: string;
  kind: string;
  filename: string | null;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

/** Returns the response data, throwing `HTTP <status>: <body>` on failure. */
export async function ok<T>(
  request: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  const { data, error, response } = await request;
  if (!response.ok) {
    const body = typeof error === "string" ? error : JSON.stringify(error);
    throw new HttpError(response.status, body);
  }
  return data as T;
}
