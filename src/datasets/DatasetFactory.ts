import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { DatasetObject, JudgmentApiClient } from "../internal/api/client";
import type { PullAllOfflineDatasetsResponse } from "../internal/api/models";
import { Example, type ExampleDict } from "../data/Example";
import { Logger } from "../utils/logger";
import { Dataset } from "./Dataset";
import {
  DATASET_OBJECT_MAX_BYTES,
  type UploadResult,
  type UploadTableOptions,
  uploadTable,
  uploadDatasetObject,
} from "./tableUpload";
import {
  type DatasetSchema,
  inferSchemaFromExamples,
  validateDatasetSchema,
} from "./schema";

/**
 * Creates, retrieves, and lists datasets in your project.
 *
 * Access via `client.datasets`.
 *
 * @example
 * ```typescript
 * const datasets = await client.datasets.list();
 * const dataset = await client.datasets.get("golden-set");
 * ```
 */
export class DatasetFactory {
  private readonly _client: JudgmentApiClient;
  private readonly _projectId: string | null;
  private readonly _projectName: string;

  constructor(
    client: JudgmentApiClient,
    projectId: string | null,
    projectName: string,
  ) {
    this._client = client;
    this._projectId = projectId;
    this._projectName = projectName;
  }

  /**
   * Retrieve a dataset by name, including all its examples.
   *
   * @param name - The dataset name.
   * @returns The dataset with all examples hydrated, or `null` if the project is unresolved.
   */
  async get(name: string): Promise<Dataset | null> {
    const projectId = this._expectProjectId();
    if (!projectId) return null;

    const response =
      await this._client.getV1projectsDatasetsByDatasetIdentifier(
        projectId,
        name,
      );

    const datasetKind = response.dataset_kind ?? "example";
    // Offline datasets nest the user fields under `data` and carry server
    // metadata (organization_id, project_id, user_id) at the top level. Unwrap
    // `data` so user properties (input, etc.) become the Example's properties —
    // otherwise `example.get("input")` is undefined and the metadata / the
    // nested `data` object leak into properties.
    const examples = (response.examples ?? []).map((e) =>
      Example.from({
        ...(e.data ?? {}),
        example_id: e.example_id,
        created_at: e.created_at ?? "",
      } as ExampleDict),
    );

    return new Dataset({
      name,
      projectId,
      projectName: this._projectName,
      datasetKind,
      examples,
      client: this._client,
    });
  }

  /**
   * Create a new dataset, optionally pre-populated with examples.
   *
   * @param name - The dataset name.
   * @param options.examples - Examples to upload after creation.
   * @param options.overwrite - If `true`, overwrite an existing dataset with the same name.
   * @param options.batchSize - Number of examples per batch upload request. Defaults to 100.
   * @returns The newly created dataset, or `null` if the project is unresolved.
   */
  async create(
    name: string,
    options: {
      examples?: Example[];
      overwrite?: boolean;
      batchSize?: number;
      schema?: DatasetSchema;
    } = {},
  ): Promise<Dataset | null> {
    const projectId = this._expectProjectId();
    if (!projectId) return null;

    const {
      examples = [],
      overwrite = false,
      batchSize = 100,
      schema,
    } = options;

    let resolvedSchema: DatasetSchema;
    if (schema !== undefined) {
      validateDatasetSchema(schema);
      resolvedSchema = schema;
    } else {
      if (examples.length === 0) {
        throw new Error(
          "Datasets require a JSON Schema. Pass `schema` to create(), or provide `examples` to infer one.",
        );
      }
      resolvedSchema = inferSchemaFromExamples(examples);
    }

    await this._client.postV1projectsDatasets(projectId, {
      name,
      examples: [],
      dataset_kind: "example",
      overwrite,
      schema: resolvedSchema as unknown as Record<string, unknown>,
    });

    const dataset = new Dataset({
      name,
      projectId,
      projectName: this._projectName,
      examples,
      client: this._client,
    });

    if (examples.length > 0) {
      await dataset.addExamples(examples, batchSize);
    }

    return dataset;
  }

  /**
   * Store a file in Judgment, to be the value of a `file` column.
   *
   * The bytes go straight to Judgment's storage through a signed URL. Pass the
   * returned object's `id` as the cell value of a column declared
   * `{ type: "file" }`. Files are at most 25 MiB.
   *
   * @param file - A path to read, or the bytes themselves.
   * @param options.filename - The stored name; defaults to the path's file name. Required for bytes.
   * @param options.contentType - The MIME type. Defaults to `application/octet-stream`.
   * @returns The stored object, or `null` if the project is unresolved.
   *
   * @example
   * ```typescript
   * const receipt = await client.datasets.uploadFile("receipts/0001.png", {
   *   contentType: "image/png",
   * });
   * await dataset.addExamples([Example.create({ image: receipt.id })]);
   * ```
   */
  async uploadFile(
    file: string | Uint8Array,
    options: { filename?: string; contentType?: string } = {},
  ): Promise<DatasetObject | null> {
    const projectId = this._expectProjectId();
    if (!projectId) return null;
    const filename =
      options.filename ?? (typeof file === "string" ? basename(file) : "");
    if (!filename) throw new Error("Pass filename when uploading bytes.");
    if (
      typeof file === "string" &&
      (await stat(file)).size > DATASET_OBJECT_MAX_BYTES
    ) {
      throw new Error(`${file} is larger than 25 MiB`);
    }
    return uploadDatasetObject(this._client, projectId, {
      data: typeof file === "string" ? await readFile(file) : file,
      filename,
      contentType: options.contentType ?? "application/octet-stream",
    });
  }

  /**
   * Create a dataset from a CSV, TSV, JSON, JSONL or Parquet table.
   *
   * Each row becomes an example, with column types inferred as the web
   * upload infers them. Files the table names are copied into Judgment:
   * nothing in the dataset points back at their source, so later changes to
   * the source change nothing. Parquet needs the `hyparquet` and
   * `hyparquet-compressors` packages, and `s3://` links `@aws-sdk/client-s3`.
   *
   * @param source - A local path, an `s3://` URL read with your own AWS credentials, or an `https://` URL.
   * @param name - The new dataset's name.
   * @returns The dataset and the cells whose file could not be stored (those
   *   cells are null), or `null` if the project is unresolved.
   *
   * @example
   * ```typescript
   * const result = await client.datasets.uploadTable(
   *   "s3://bench/corpus.parquet",
   *   "corpus",
   *   { inlineFileColumns: ["trajectory"], nameColumn: "sample_id" },
   * );
   * ```
   */
  uploadTable(
    source: string,
    name: string,
    options: UploadTableOptions = {},
  ): Promise<UploadResult | null> {
    const projectId = this._expectProjectId();
    if (!projectId) return Promise.resolve(null);
    return uploadTable(this, this._client, projectId, source, name, options);
  }

  /**
   * List all datasets in the project.
   *
   * @returns An array of dataset metadata, or `null` if the project is unresolved.
   */
  list(): Promise<PullAllOfflineDatasetsResponse | null> {
    const projectId = this._expectProjectId();
    if (!projectId) return Promise.resolve(null);

    return this._client.getV1projectsDatasets(projectId);
  }

  private _expectProjectId(): string | null {
    if (!this._projectId) {
      Logger.error(
        "Project ID is not resolved. Dataset operations require a valid project.",
      );
      return null;
    }
    return this._projectId;
  }
}
