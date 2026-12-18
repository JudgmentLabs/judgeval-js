/**
 * Upload a CSV, TSV, JSON, JSONL or Parquet table as a dataset.
 *
 * Columns named as file columns hold links (`s3://`, `https://` or a local
 * path); each linked file is read here, with the caller's own credentials,
 * and copied into Judgment's storage, and its cell becomes the stored
 * object's id. Columns named as inline file columns hold the content itself,
 * such as a JSON trajectory, which is stored as one file per cell so rows
 * stay small. Judgment never reads the caller's buckets, and the dataset
 * keeps no link to them. Columns named as row columns hold keys of rows in
 * another dataset of the project and become references to those rows.
 * Columns named as conversation columns hold agent trajectories (ATIF), each
 * frozen as a conversation snapshot that opens in the conversation view.
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, posix, resolve } from "node:path";
import { Example } from "../data/Example";
import { HttpError, type JudgmentApiClient } from "../internal/api/client";
import { pLimit } from "../utils/p-limit";
import { atifSnapshot, isAtif } from "./atif";
import type { Dataset } from "./Dataset";
import type { DatasetSchema } from "./schema";

/** The most a dataset object may hold; the server refuses larger uploads. */
export const DATASET_OBJECT_MAX_BYTES = 25 * 1024 * 1024;

/** How long a web link may take to download. */
const HTTP_TIMEOUT_MS = 60_000;

const TABLE_EXTENSIONS = [".csv", ".tsv", ".json", ".jsonl", ".parquet"];

/** A cell whose file or conversation could not be stored; the cell is left null. */
export interface UploadFailure {
  /** 1-based row number in the source table. */
  row: number;
  column: string;
  /** The link, "inline value" or "trajectory". */
  source: string;
  error: string;
}

/** What {@link DatasetFactory.uploadTable} did. */
export interface UploadResult {
  dataset: Dataset;
  rows: number;
  /** Distinct files stored; identical bytes are stored once. */
  files: number;
  failures: UploadFailure[];
  /** Trajectories stored as conversation snapshots. */
  conversations: number;
}

export interface UploadTableOptions {
  /**
   * Columns whose cells link to files: `s3://` (read with your AWS
   * credentials), `https://`, or a path relative to the table.
   */
  fileColumns?: string[];
  /** Columns whose content, such as a JSON trajectory, is stored as one file per cell. */
  inlineFileColumns?: string[];
  /**
   * Columns whose cells name rows of another dataset in the project, keyed
   * by column: `{ gold: { dataset: "corpus", keyColumn: "sample_id" } }`.
   * A cell holds one key or a list of keys, and each key must match exactly
   * one row of that dataset by `keyColumn`. The cell is stored as the
   * matching rows' ids.
   */
  rowColumns?: Record<string, { dataset: string; keyColumn: string }>;
  /**
   * A column whose cells hold agent trajectories in ATIF, as JSON text or
   * objects. Each is frozen as a conversation snapshot, and the cell holds
   * its conversation id, so it opens in the conversation view. A dataset has
   * at most one such column; a trajectory with no steps leaves its cell
   * empty.
   */
  conversationColumns?: string[];
  /** A column whose value names each row's inline files, such as `sample_id`. */
  nameColumn?: string;
  /** Keep each file column's original link in a `<column>_source` column. Defaults to true. */
  sourceColumns?: boolean;
  /** Replace a dataset of the same name. */
  overwrite?: boolean;
  /** How many files and conversations to store at a time. Defaults to 8. */
  concurrency?: number;
  /** Examples per insert request. Defaults to 100. */
  batchSize?: number;
}

interface Content {
  data: Uint8Array;
  filename: string;
  contentType: string;
}

type Row = Record<string, unknown>;

/**
 * Judgment refused to start any file upload: the API key cannot upload, or
 * dataset files are not enabled for the organization.
 */
export class DatasetUploadsUnavailableError extends Error {}

/** An optional package the table needs is not installed. */
export class MissingPackageError extends Error {}

/** Store bytes as a dataset object through a signed upload URL. */
export async function uploadDatasetObject(
  client: JudgmentApiClient,
  projectId: string,
  content: Content,
) {
  const { data, filename, contentType } = content;
  if (data.length === 0) throw new Error(`${filename} is empty`);
  if (data.length > DATASET_OBJECT_MAX_BYTES) {
    throw new Error(`${filename} is larger than 25 MiB`);
  }
  const upload = await client
    .postV1projectsDatasetObjectsUploads(projectId, {
      content_type: contentType,
      size_bytes: data.length,
    })
    .catch((error: unknown) => {
      // Starting an upload depends only on the key and the organization,
      // never on the file, so these refusals apply to every file.
      if (
        error instanceof HttpError &&
        [401, 403, 404].includes(error.status)
      ) {
        throw new DatasetUploadsUnavailableError(
          `Judgment refused file uploads (HTTP ${error.status}): check the API key, and that dataset files are enabled for this organization.`,
        );
      }
      throw error;
    });
  // The signed URL carries its own authorization, and binds this exact
  // Content-Type and length.
  const put = await fetch(upload.upload_url, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body: data,
  });
  if (!put.ok) {
    throw new Error(`Storage refused ${filename}: HTTP ${put.status}`);
  }
  const { object } = await client.postV1projectsDatasetObjectsUploadsComplete(
    projectId,
    upload.upload_id,
    { filename },
  );
  return object;
}

/**
 * Store a trajectory cell as a conversation snapshot and return its
 * conversation id, or null for a trajectory with no steps.
 */
async function snapshotConversation(
  client: JudgmentApiClient,
  projectId: string,
  value: unknown,
): Promise<string | null> {
  const trajectory =
    typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!isAtif(trajectory)) {
    throw new Error("Not an ATIF trajectory (no ATIF schema_version)");
  }
  const snapshot = atifSnapshot(trajectory);
  if (!snapshot) return null;
  await client
    .postV1projectsConversationSnapshots(projectId, snapshot)
    .catch((error: unknown) => {
      // Like starting a file upload, these refusals apply to every cell.
      if (
        error instanceof HttpError &&
        [401, 403, 404].includes(error.status)
      ) {
        throw new DatasetUploadsUnavailableError(
          `Judgment refused conversation snapshots (HTTP ${error.status}): check the API key, and that dataset files are enabled for this organization.`,
        );
      }
      throw error;
    });
  return snapshot.conversation_id;
}

// Reading the source table ------------------------------------------------

async function sourceBytes(source: string): Promise<Uint8Array> {
  if (source.startsWith("s3://")) return (await readS3(source)).data;
  if (/^https?:\/\//.test(source)) return (await readHttp(source)).data;
  return readFile(source);
}

/**
 * Read a table into rows, as the web upload does. CSV and TSV cells are
 * text, so each column is typed as a whole: numbers or booleans when every
 * filled cell reads as one, JSON when every filled cell is a JSON object or
 * array, otherwise strings. A row missing a column gets null there.
 */
export async function readTable(source: string): Promise<Row[]> {
  const path = source.startsWith("s3://")
    ? s3Location(source)[1]
    : source.includes("://")
      ? new URL(source).pathname
      : source;
  const extension = extname(path).toLowerCase();
  if (!TABLE_EXTENSIONS.includes(extension)) {
    throw new Error(
      `Cannot read ${source}: give a ${TABLE_EXTENSIONS.join(", ")} file.`,
    );
  }
  const data = await sourceBytes(source);
  const text = () => new TextDecoder().decode(data).replace(/^\uFEFF/, "");
  let rows: unknown[];
  if (extension === ".parquet") rows = await parseParquet(data);
  else if (extension === ".csv") rows = parseDelimited(text(), ",");
  else if (extension === ".tsv") rows = parseDelimited(text(), "\t");
  else if (extension === ".jsonl") {
    rows = text()
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as unknown);
  } else {
    const parsed = JSON.parse(text()) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("A JSON file must hold an array of objects.");
    }
    rows = parsed;
  }
  if (rows.length === 0) throw new Error(`${source} has no rows.`);
  rows.forEach((row, index) => {
    if (!isRecord(row)) throw new Error(`Row ${index + 1} is not an object.`);
  });
  const records = rows as Row[];
  const columns = [...new Set(records.flatMap((row) => Object.keys(row)))];
  return records.map((row) =>
    Object.fromEntries(columns.map((name) => [name, row[name] ?? null])),
  );
}

function isRecord(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Splits RFC 4180 text into records of fields, honoring quotes. */
function splitDelimited(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === "") quoted = true;
    else if (char === delimiter) {
      record.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += char;
  }
  if (quoted) throw new Error("A quoted field is never closed.");
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records.filter((r) => r.some((cell) => cell !== ""));
}

function parseDelimited(text: string, delimiter: string): Row[] {
  const [header = [], ...records] = splitDelimited(text, delimiter);
  const repeated = header.find(
    (name, index) => name !== "" && header.indexOf(name) !== index,
  );
  if (repeated !== undefined) {
    throw new Error(`The header names column '${repeated}' more than once.`);
  }
  // A column with no name, such as the index pandas writes, is dropped.
  const columns = header
    .map((name, index) => ({ name, index }))
    .filter(({ name }) => name !== "");
  records.forEach((record, index) => {
    if (record.length !== header.length) {
      throw new Error(
        `Row ${index + 1} has ${record.length} fields; the header has ${header.length}.`,
      );
    }
  });
  const converters = columns.map(({ name, index }) => ({
    name,
    index,
    convert: cellConverter(records.map((record) => record[index])),
  }));
  return records.map((record) =>
    Object.fromEntries(
      converters.map(({ name, index, convert }) => [
        name,
        convert(record[index]),
      ]),
    ),
  );
}

function cellConverter(cells: string[]): (cell: string) => unknown {
  const filled = cells.filter((cell) => cell !== "");
  if (filled.length === 0) return (cell) => cell;
  const typed = (convert: (cell: string) => unknown) => (cell: string) =>
    cell === "" ? null : convert(cell);
  if (
    filled.every(
      (cell) => Number.isFinite(Number(cell)) && String(Number(cell)) === cell,
    )
  ) {
    return typed(Number);
  }
  if (filled.every((cell) => cell === "true" || cell === "false")) {
    return typed((cell) => cell === "true");
  }
  if (filled.every(isJsonContainer)) {
    return typed((cell) => JSON.parse(cell) as unknown);
  }
  return (cell) => cell;
}

function isJsonContainer(cell: string): boolean {
  if (!/^\s*[[{]/.test(cell)) return false;
  try {
    JSON.parse(cell);
    return true;
  } catch {
    return false;
  }
}

/** Loads an optional peer dependency, saying how to install it when missing. */
async function optional<T>(name: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if ((error as { code?: string }).code?.includes("NOT_FOUND")) {
      throw new MissingPackageError(
        `${name} is needed for this: npm install ${name}`,
      );
    }
    throw error;
  }
}

async function parseParquet(data: Uint8Array): Promise<unknown[]> {
  const [{ parquetReadObjects }, { compressors }] = await Promise.all([
    optional("hyparquet", () => import("hyparquet")),
    optional("hyparquet-compressors", () => import("hyparquet-compressors")),
  ]);
  const file = data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength,
  ) as ArrayBuffer;
  const rows = await parquetReadObjects({ file, compressors });
  return rows.map(toJsonValue);
}

/**
 * A decoded Parquet value as JSON keeps it exactly: 64-bit integers outside
 * the safe range, NaN and Infinity as strings, timestamps as ISO strings,
 * and bytes as text when they are UTF-8.
 */
function toJsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value.toString();
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(value);
    } catch {
      return Array.from(value);
    }
  }
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, toJsonValue(item)]),
    );
  }
  return value;
}

// Reading linked files -----------------------------------------------------

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".jsonl": "application/jsonl",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".xml": "application/xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".zip": "application/zip",
  ".parquet": "application/vnd.apache.parquet",
};

function contentType(filename: string, reported?: string | null): string {
  const type = reported?.split(";")[0];
  if (
    reported &&
    type !== "binary/octet-stream" &&
    type !== "application/octet-stream"
  ) {
    return reported;
  }
  return (
    CONTENT_TYPES[extname(filename).toLowerCase()] ?? "application/octet-stream"
  );
}

const tooLarge = (size: number) =>
  new Error(`${size} bytes is larger than the 25 MiB a file may hold`);

interface S3Client {
  send(command: unknown): Promise<{
    ContentLength?: number;
    ContentType?: string;
    Body?: { transformToWebStream(): ReadableStream<Uint8Array> };
  }>;
}

let s3:
  | Promise<{ client: S3Client; get: (bucket: string, key: string) => unknown }>
  | undefined;

/** The S3 client from your AWS credentials and region, made once it loads. */
function s3Client() {
  s3 ??= optional("@aws-sdk/client-s3", () => import("@aws-sdk/client-s3"))
    .then(({ S3Client, GetObjectCommand }) => ({
      client: new S3Client({ followRegionRedirects: true }) as S3Client,
      get: (Bucket: string, Key: string) =>
        new GetObjectCommand({ Bucket, Key }),
    }))
    .catch((error: unknown) => {
      s3 = undefined;
      throw error;
    });
  return s3;
}

/** Reads a body, cancelling it as soon as it passes `cap` bytes. */
async function readCapped(
  body: ReadableStream<Uint8Array> | null | undefined,
  cap?: number,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (cap !== undefined && size > cap) {
      throw tooLarge(size);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * The bucket and key of an s3:// link. S3 keys are not URL-encoded, so `#`,
 * `?` and `%` are part of the key, not URL syntax.
 */
function s3Location(link: string): [string, string] {
  const rest = link.slice("s3://".length);
  const slash = rest.indexOf("/");
  return slash === -1
    ? [rest, ""]
    : [rest.slice(0, slash), rest.slice(slash + 1)];
}

/** A web link without its query and fragment, so a presigned URL's signature is not kept. */
function withoutQuery(link: string): string {
  return /^https?:\/\//.test(link) ? link.split("#")[0].split("?")[0] : link;
}

async function readS3(link: string, cap?: number): Promise<Content> {
  const { client, get } = await s3Client();
  const [bucket, key] = s3Location(link);
  const response = await client.send(get(bucket, key));
  const body = response.Body?.transformToWebStream();
  if (cap !== undefined && (response.ContentLength ?? 0) > cap) {
    await body?.cancel();
    throw tooLarge(response.ContentLength ?? 0);
  }
  const data = await readCapped(body, cap);
  const filename = basename(key) || bucket;
  return {
    data,
    filename,
    contentType: contentType(filename, response.ContentType),
  };
}

async function readHttp(link: string, cap?: number): Promise<Content> {
  const response = await fetch(link, {
    redirect: "follow",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const length = Number(response.headers.get("content-length") ?? 0);
  if (!response.ok || (cap !== undefined && length > cap)) {
    await response.body?.cancel();
    throw response.ok ? tooLarge(length) : new Error(`HTTP ${response.status}`);
  }
  const data = await readCapped(response.body, cap);
  const filename = basename(new URL(link).pathname) || "file";
  return {
    data,
    filename,
    contentType: contentType(filename, response.headers.get("content-type")),
  };
}

/**
 * Where a link in the table at `source` points. A relative link resolves
 * against the table's own location, so a remote table never reads files on
 * this machine.
 */
function resolveLink(link: string, source: string): string {
  if (/^(s3|https?):\/\//.test(link)) return link;
  if (link.includes("://")) {
    throw new Error("Links must be s3://, https:// or a path");
  }
  if (/^https?:\/\//.test(source)) {
    const resolved = new URL(link, source).href;
    if (!/^https?:\/\//.test(resolved)) {
      throw new Error("A link in a web table must be a web address");
    }
    return resolved;
  }
  if (source.startsWith("s3://")) {
    const [bucket, tableKey] = s3Location(source);
    const key = posix.normalize(posix.join(posix.dirname(tableKey), link));
    if (key.startsWith("..") || link.startsWith("/")) {
      throw new Error("A path in an S3 table must stay inside its bucket");
    }
    return `s3://${bucket}/${key}`;
  }
  return resolve(dirname(resolve(source)), link);
}

async function readLink(link: string, source: string): Promise<Content> {
  const resolved = resolveLink(link, source);
  if (resolved.startsWith("s3://")) {
    return readS3(resolved, DATASET_OBJECT_MAX_BYTES);
  }
  if (/^https?:\/\//.test(resolved)) {
    return readHttp(resolved, DATASET_OBJECT_MAX_BYTES);
  }
  const { size } = await stat(resolved);
  if (size > DATASET_OBJECT_MAX_BYTES) throw tooLarge(size);
  const filename = basename(resolved);
  return {
    data: await readFile(resolved),
    filename,
    contentType: contentType(filename),
  };
}

function inlineContent(value: unknown, filename: string): Content {
  const encode = (text: string) => new TextEncoder().encode(text);
  if (typeof value === "string") {
    return isJsonContainer(value)
      ? {
          data: encode(value),
          filename: `${filename}.json`,
          contentType: "application/json",
        }
      : {
          data: encode(value),
          filename: `${filename}.txt`,
          contentType: "text/plain",
        };
  }
  return {
    data: encode(JSON.stringify(value)),
    filename: `${filename}.json`,
    contentType: "application/json",
  };
}

// The upload ----------------------------------------------------------------

/**
 * A column's schema from its values: one scalar type, nullable when a value
 * is null, or any JSON value when the types are mixed or nested.
 */
function columnSchema(values: unknown[]): Record<string, unknown> {
  const types = new Set<string>();
  for (const value of values) {
    if (value === null) continue;
    const type = typeof value;
    types.add(
      type === "string" || type === "number" || type === "boolean"
        ? type
        : "json",
    );
  }
  const [only] = types;
  if (types.size !== 1 || only === "json") return {};
  return values.includes(null)
    ? { type: only, nullable: true }
    : { type: only };
}

const isEmpty = (value: unknown) => value === null || value === "";

/**
 * Replace a column's keys with the ids of the rows of `dataset` whose
 * `keyColumn` holds them, and return the column's schema. A cell may hold
 * one key or a list of keys; an empty cell becomes null.
 */
async function rowReferences(
  client: JudgmentApiClient,
  projectId: string,
  rows: Row[],
  column: string,
  dataset: string,
  keyColumn: string,
): Promise<Record<string, unknown>> {
  const rowIds = new Map<string, string[]>();
  let datasetId = "";
  let cursor: { created_at: string; example_id: string } | null = null;
  do {
    const page: Awaited<
      ReturnType<
        JudgmentApiClient["getV1projectsDatasetsByDatasetIdentifierPage"]
      >
    > = await client
      .getV1projectsDatasetsByDatasetIdentifierPage(
        projectId,
        dataset,
        undefined,
        100,
        cursor?.created_at,
        cursor?.example_id,
      )
      .catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 404) {
          throw new Error(`Dataset '${dataset}' was not found.`);
        }
        throw error;
      });
    datasetId = page.dataset.dataset_id;
    for (const { example } of page.entries) {
      const key = example.data[keyColumn];
      if (isEmpty(key ?? null)) continue;
      const ids = rowIds.get(String(key)) ?? [];
      ids.push(example.example_id);
      rowIds.set(String(key), ids);
    }
    cursor = page.metadata.hasMore ? page.metadata.nextCursor : null;
  } while (cursor);

  let nullable = false;
  for (const row of rows) {
    const cell = row[column];
    if (isEmpty(cell)) {
      row[column] = null;
      nullable = true;
      continue;
    }
    // A CSV column that mixes single keys and JSON lists stays text, so a
    // list is read from each cell on its own, unless the text is itself a key.
    const parsed =
      typeof cell === "string" && !rowIds.has(cell) && isJsonContainer(cell)
        ? (JSON.parse(cell) as unknown)
        : undefined;
    const keys = Array.isArray(parsed) ? parsed : cell;
    row[column] = (Array.isArray(keys) ? keys : [keys]).map((key) => {
      const matches = rowIds.get(String(key)) ?? [];
      if (matches.length !== 1) {
        const problem = matches.length ? `${matches.length} rows` : "no row";
        throw new Error(
          `'${String(key)}' in column '${column}' names ${problem} of dataset '${dataset}' by ${keyColumn}.`,
        );
      }
      return matches[0];
    });
  }
  return nullable
    ? { type: "dataset_rows", dataset_id: datasetId, nullable: true }
    : { type: "dataset_rows", dataset_id: datasetId };
}

/** Create a dataset from a table, storing the files its columns name. */
export async function uploadTable(
  factory: {
    list(): Promise<
      { dataset_id: string; name: string; test_config_count?: number }[] | null
    >;
    create(
      name: string,
      options: {
        schema: DatasetSchema;
        overwrite: boolean;
        examples: Example[];
        batchSize: number;
      },
    ): Promise<Dataset | null>;
  },
  client: JudgmentApiClient,
  projectId: string,
  source: string,
  name: string,
  options: UploadTableOptions = {},
): Promise<UploadResult> {
  const {
    fileColumns = [],
    inlineFileColumns = [],
    rowColumns: rowColumnOptions = {},
    conversationColumns = [],
    nameColumn,
    sourceColumns = true,
    overwrite = false,
    concurrency = 8,
    batchSize = 100,
  } = options;
  for (const [option, value] of [
    ["batchSize", batchSize],
    ["concurrency", concurrency],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`${option} must be a positive integer.`);
    }
  }
  const rowColumns = new Map(Object.entries(rowColumnOptions));
  const rows = await readTable(source);
  const columns = Object.keys(rows[0]);
  for (const column of [
    ...fileColumns,
    ...inlineFileColumns,
    ...rowColumns.keys(),
    ...conversationColumns,
    ...(nameColumn ? [nameColumn] : []),
  ]) {
    if (!columns.includes(column)) {
      throw new Error(`${source} has no column '${column}'.`);
    }
  }
  const both = fileColumns.find((column) => inlineFileColumns.includes(column));
  if (both) {
    throw new Error(
      `'${both}' cannot be both a file and an inline file column.`,
    );
  }
  const fileAndRows = [...fileColumns, ...inlineFileColumns].find((column) =>
    rowColumns.has(column),
  );
  if (fileAndRows) {
    throw new Error(`'${fileAndRows}' cannot be both a file and a row column.`);
  }
  if (new Set(conversationColumns).size > 1) {
    throw new Error("A dataset may have only one conversation column.");
  }
  const conversationAndOther = conversationColumns.find(
    (column) =>
      fileColumns.includes(column) ||
      inlineFileColumns.includes(column) ||
      rowColumns.has(column),
  );
  if (conversationAndOther) {
    throw new Error(
      `'${conversationAndOther}' cannot be both a conversation column and a file or row column.`,
    );
  }
  const sourceNames = new Map(
    sourceColumns ? fileColumns.map((c) => [c, `${c}_source`]) : [],
  );
  const taken = [...sourceNames.values()].find((n) => columns.includes(n));
  if (taken) {
    throw new Error(
      `${source} already has a column '${taken}'; pass --no-source-columns or rename it.`,
    );
  }
  const existing = ((await factory.list()) ?? []).find(
    (info) => info.name === name,
  );
  if (existing && !overwrite) {
    throw new Error(
      `Dataset '${name}' already exists. Pass overwrite to replace it.`,
    );
  }
  if (existing?.test_config_count) {
    throw new Error(
      `Dataset '${name}' is used by ${existing.test_config_count} test config(s), so it cannot be replaced. Upload under another name.`,
    );
  }

  // Resolve row references before storing any file, so a bad key fails fast.
  const rowSchemas = new Map<string, Record<string, unknown>>();
  for (const [column, { dataset, keyColumn }] of rowColumns) {
    rowSchemas.set(
      column,
      await rowReferences(client, projectId, rows, column, dataset, keyColumn),
    );
  }

  const replaced = [...rowSchemas].find(
    ([, schema]) => schema.dataset_id === existing?.dataset_id,
  );
  if (replaced) {
    throw new Error(
      `Column '${replaced[0]}' links to rows of '${name}', the dataset this upload replaces.`,
    );
  }

  const labels = rows.map((row, index) =>
    nameColumn && !isEmpty(row[nameColumn])
      ? String(row[nameColumn])
      : `row-${index + 1}`,
  );

  const bySha256 = new Map<string, Promise<string>>();
  const store = (content: Content) => {
    const digest = createHash("sha256").update(content.data).digest("hex");
    let id = bySha256.get(digest);
    if (!id) {
      id = uploadDatasetObject(client, projectId, content).then((o) => o.id);
      bySha256.set(digest, id);
    }
    return id;
  };

  // One job per distinct link, one per inline cell and one per trajectory.
  // Each resolves to the stored object's or conversation's id; identical
  // bytes share one stored object.
  const jobs = new Map<string, () => Promise<string | null>>();
  const cells: { index: number; column: string; key: string }[] = [];
  rows.forEach((row, index) => {
    for (const column of fileColumns) {
      const link = row[column];
      const sourceName = sourceNames.get(column);
      if (sourceName) {
        row[sourceName] = isEmpty(link) ? null : withoutQuery(String(link));
      }
      if (isEmpty(link)) {
        row[column] = null;
        continue;
      }
      const key = `link:${String(link)}`;
      if (!jobs.has(key)) {
        jobs.set(key, () => readLink(String(link), source).then(store));
      }
      cells.push({ index, column, key });
    }
    for (const column of inlineFileColumns) {
      const value = row[column];
      if (isEmpty(value)) {
        row[column] = null;
        continue;
      }
      const key = `inline:${index}:${column}`;
      const filename =
        inlineFileColumns.length === 1
          ? labels[index]
          : `${labels[index]}-${column}`;
      jobs.set(key, () => store(inlineContent(value, filename)));
      cells.push({ index, column, key });
    }
    for (const column of conversationColumns) {
      const value = row[column];
      if (isEmpty(value)) {
        row[column] = null;
        continue;
      }
      const key = `conversation:${index}:${column}`;
      jobs.set(key, () => snapshotConversation(client, projectId, value));
      cells.push({ index, column, key });
    }
  });

  const limit = pLimit(concurrency);
  const results = new Map<string, { id: string | null } | { error: string }>();
  // An error every file would hit the same way: stop before any dataset is
  // created.
  let fatal: Error | undefined;
  await Promise.all(
    [...jobs].map(([key, job]) =>
      limit(async () => {
        if (fatal) return;
        try {
          results.set(key, { id: await job() });
        } catch (error) {
          if (
            error instanceof DatasetUploadsUnavailableError ||
            error instanceof MissingPackageError
          ) {
            fatal ??= error;
            return;
          }
          results.set(key, {
            error: (error as Error).message || String(error),
          });
        }
      }),
    ),
  );
  if (fatal) throw fatal;
  let files = 0;
  for (const id of bySha256.values()) {
    if (
      await id.then(
        () => true,
        () => false,
      )
    )
      files++;
  }

  const failures: UploadFailure[] = [];
  for (const { index, column, key } of cells) {
    const result = results.get(key)!;
    if ("error" in result) {
      failures.push({
        row: index + 1,
        column,
        source: key.startsWith("link:")
          ? key.slice(5)
          : key.startsWith("inline:")
            ? "inline value"
            : "trajectory",
        error: result.error,
      });
      rows[index][column] = null;
    } else {
      rows[index][column] = result.id;
    }
  }

  const ordered = columns.flatMap((column) => {
    const sourceName = sourceNames.get(column);
    return sourceName ? [column, sourceName] : [column];
  });
  const fileSet = new Set([...fileColumns, ...inlineFileColumns]);
  const properties = Object.fromEntries(
    ordered.map((column) => {
      const values = rows.map((row) => row[column]);
      const rowSchema = rowSchemas.get(column);
      if (rowSchema) return [column, rowSchema];
      const type = fileSet.has(column)
        ? "file"
        : conversationColumns.includes(column)
          ? "conversation"
          : undefined;
      if (!type) return [column, columnSchema(values)];
      return [
        column,
        values.includes(null) ? { type, nullable: true } : { type },
      ];
    }),
  );

  const dataset = await factory.create(name, {
    schema: { type: "object", properties } as unknown as DatasetSchema,
    overwrite,
    examples: rows.map((row) =>
      Example.create(Object.fromEntries(ordered.map((c) => [c, row[c]]))),
    ),
    batchSize,
  });
  if (!dataset) throw new Error("The project was not found.");
  const conversations = cells.filter(({ key }) => {
    const result = results.get(key);
    return (
      key.startsWith("conversation:") &&
      result !== undefined &&
      "id" in result &&
      result.id !== null
    );
  }).length;
  return { dataset, rows: rows.length, files, failures, conversations };
}
