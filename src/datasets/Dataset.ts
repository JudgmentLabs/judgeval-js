import type { JudgmentApiClient } from "../internal/api/client";
import { Example } from "../data/Example";

/**
 * A collection of {@link Example} objects stored on the Judgment platform.
 *
 * Datasets are retrieved via {@link DatasetFactory.get} or created via
 * {@link DatasetFactory.create}. Once obtained, you can iterate over
 * the examples directly, or add new ones.
 *
 * @example
 * ```typescript
 * const dataset = await client.datasets.get("golden-set");
 * for (const example of dataset) {
 *   console.log(example.get("input"));
 * }
 * ```
 */
export class Dataset {
  readonly name: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly datasetKind: string;
  readonly examples: Example[];
  private readonly _client: JudgmentApiClient | null;

  constructor(opts: {
    name: string;
    projectId: string;
    projectName: string;
    datasetKind?: string;
    examples?: Example[];
    client?: JudgmentApiClient | null;
  }) {
    this.name = opts.name;
    this.projectId = opts.projectId;
    this.projectName = opts.projectName;
    this.datasetKind = opts.datasetKind ?? "example";
    this.examples = opts.examples ?? [];
    this._client = opts.client ?? null;
  }

  /**
   * Upload examples to this dataset as one new version, in batches. When they
   * take more than one batch, the batches go to the dataset's draft, which is
   * published once every batch is in, so a failed upload adds no version.
   *
   * @param examples - The examples to upload.
   * @param batchSize - Number of examples per batch request. Defaults to 100.
   */
  async addExamples(
    examples: Example[],
    batchSize: number = 100,
  ): Promise<void> {
    const client = this._client;
    if (!client || examples.length === 0) return;

    const batches: { examples: Record<string, unknown>[] }[] = [];
    for (let i = 0; i < examples.length; i += batchSize) {
      batches.push({
        // Columns nest under `data`, so a column may have any name, even
        // one the server reads at the top level such as `name`.
        examples: examples.slice(i, i + batchSize).map((e) => ({
          example_id: e.exampleId,
          created_at: e.createdAt,
          data: e.properties,
        })),
      });
    }
    if (batches.length === 1) {
      await client.postV1projectsDatasetsByDatasetIdentifierExamples(
        this.projectId,
        this.name,
        batches[0],
      );
      return;
    }

    // Publish and discard name this upload's draft, so they never touch
    // another; a retried create finds the same draft.
    const draftId = crypto.randomUUID();
    try {
      // Inside the try: a create whose response was lost still made a draft.
      await client.postV1projectsDatasetsByDatasetIdentifierDraft(
        this.projectId,
        this.name,
        { draft_id: draftId },
      );
      for (const batch of batches) {
        await client.postV1projectsDatasetsByDatasetIdentifierDraftExamples(
          this.projectId,
          this.name,
          draftId,
          batch,
        );
      }
      await client.postV1projectsDatasetsByDatasetIdentifierDraftPublish(
        this.projectId,
        this.name,
        draftId,
      );
    } catch (error) {
      await client
        .deleteV1projectsDatasetsByDatasetIdentifierDraftByDraftId(
          this.projectId,
          this.name,
          draftId,
        )
        .catch(() => undefined);
      throw error;
    }
  }

  /**
   * Discard the dataset's unpublished draft, whoever started it.
   *
   * An upload that was killed before it could clean up leaves its draft
   * open, and later multi-batch uploads to the dataset fail with 409 until it
   * is gone. Only call this when no other upload is running: one that is
   * fails.
   *
   * @returns Whether the dataset had a draft.
   */
  async discardDraft(): Promise<boolean> {
    const client = this._client;
    if (!client) return false;
    const { discarded } =
      await client.deleteV1projectsDatasetsByDatasetIdentifierDraft(
        this.projectId,
        this.name,
      );
    return discarded;
  }

  /**
   * Load examples from a JSON file and add them to the dataset.
   *
   * Expects the file to contain a JSON array of objects, each with
   * properties like `input`, `actual_output`, etc.
   *
   * @param filePath - Path to the JSON file.
   * @param batchSize - Number of examples per batch request. Defaults to 100.
   */
  async addFromJson(filePath: string, batchSize: number = 100): Promise<void> {
    const { readFile } = await import("fs/promises");
    const raw = await readFile(filePath, "utf-8");
    const data: unknown[] = JSON.parse(raw);

    const examples: Example[] = data.map((item) => {
      if (typeof item !== "object" || item === null) {
        throw new Error("Each item in the JSON array must be an object");
      }
      return Example.create(item as Record<string, unknown>);
    });

    await this.addExamples(examples, batchSize);
  }

  /** Number of examples in this dataset. */
  get length(): number {
    return this.examples.length;
  }

  /** Iterate over examples. */
  [Symbol.iterator](): Iterator<Example> {
    return this.examples[Symbol.iterator]();
  }

  toString(): string {
    return `Dataset(name=${this.name}, examples=${this.examples.length})`;
  }
}
