/** `judgeval dataset upload`: create a dataset from a table and its files. */

// Not a named import: `parseArgs` is missing before Node 18.3.
import * as util from "node:util";
import { Judgeval } from "../Judgeval";
import { loadConfig } from "../testing/runner";

export const DATASET_USAGE = `Usage: judgeval dataset upload SOURCE --name NAME [OPTIONS]

Create a dataset from a .csv, .tsv, .json, .jsonl or .parquet table (a local
path, s3:// URL or https:// URL), copying the files it names into Judgment.
s3:// links are read here with your own AWS credentials (npm install
@aws-sdk/client-s3); Parquet needs hyparquet and hyparquet-compressors.
Judgment never reads your buckets, and the dataset keeps no link to them.

  -n, --name NAME              The new dataset's name
  -p, --project NAME           Project name; defaults to the one .judgment/judgment.json names
  -f, --file-column COLUMN     A column of s3://, https:// or local file links to copy into Judgment; repeat for each
  --inline-file-column COLUMN  A column whose content, such as a JSON trajectory, is stored as one file per cell; repeat for each
  --rows-column COL=DATASET:KEY
                               Store column COL as links to rows of dataset DATASET in this project,
                               matching each key in COL to the row whose KEY column holds it; repeat for each
  --conversation-column COLUMN A column of agent trajectories (ATIF), each frozen as a conversation that
                               opens in the conversation view; at most one
  --name-column COLUMN         A column whose value names each row's inline files, such as sample_id for <sample_id>.json
  --no-source-columns          Do not keep each file column's original link in a <column>_source column
  --overwrite                  Replace a dataset of the same name
  --concurrency N              How many files and conversations to store at a time (default 8)

Exit codes: 1 if some files or conversations could not be stored (their cells
are left empty and listed), 2 if the dataset could not be created.`;

/** A mistake in how the command was called; shown with exit code 2. */
export class DatasetUsageError extends Error {}

/** Run `judgeval dataset ...`. Returns its exit code. */
export async function datasetCli(argv: string[]): Promise<number> {
  const { values, positionals } = util.parseArgs({
    args: argv,
    options: {
      name: { type: "string", short: "n" },
      project: { type: "string", short: "p" },
      "file-column": { type: "string", short: "f", multiple: true },
      "inline-file-column": { type: "string", multiple: true },
      "rows-column": { type: "string", multiple: true },
      "conversation-column": { type: "string", multiple: true },
      "name-column": { type: "string" },
      "no-source-columns": { type: "boolean" },
      overwrite: { type: "boolean" },
      concurrency: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  const [action, source] = positionals;
  if (values.help || action !== "upload" || !source) {
    console.log(DATASET_USAGE);
    return values.help ? 0 : 2;
  }
  if (!values.name) throw new DatasetUsageError("Pass --name.");
  const concurrency = Number(values.concurrency ?? "8");
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new DatasetUsageError("--concurrency must be a positive integer.");
  }
  const rowColumns = Object.fromEntries(
    (values["rows-column"] ?? []).map((spec) => {
      const match = /^([^=]+)=(.+):([^:]+)$/.exec(spec);
      if (!match) {
        throw new DatasetUsageError(
          `--rows-column takes COL=DATASET:KEY; got '${spec}'.`,
        );
      }
      return [match[1], { dataset: match[2], keyColumn: match[3] }];
    }),
  );
  const projectName = values.project ?? loadConfig(process.cwd()).project;
  const client = await Judgeval.create({ projectName }).catch(
    (error: unknown) => {
      throw new DatasetUsageError(
        error instanceof Error ? error.message : String(error),
      );
    },
  );
  // A missing file, a bad table or a refused request: the message is what
  // the user needs, not a stack.
  const result = await client.datasets
    .uploadTable(source, values.name, {
      fileColumns: values["file-column"],
      inlineFileColumns: values["inline-file-column"],
      rowColumns,
      conversationColumns: values["conversation-column"],
      nameColumn: values["name-column"],
      sourceColumns: !values["no-source-columns"],
      overwrite: values.overwrite,
      concurrency,
    })
    .catch((error: Error) => {
      throw new DatasetUsageError(error.message);
    });
  if (!result) {
    throw new DatasetUsageError(`Project '${projectName}' was not found.`);
  }
  const stored = values["conversation-column"]?.length
    ? `${result.files} files and ${result.conversations} conversations`
    : `${result.files} files`;
  console.log(
    `Created dataset '${values.name}': ${result.rows} rows, ${stored} stored.`,
  );
  for (const failure of result.failures) {
    console.error(
      `Row ${failure.row}, ${failure.column}: ${failure.source}: ${failure.error}`,
    );
  }
  if (result.failures.length === 0) return 0;
  console.error(
    `${result.failures.length} cell(s) could not be stored; they are empty.`,
  );
  return 1;
}
