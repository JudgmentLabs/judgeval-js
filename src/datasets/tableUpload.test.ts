import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parquetWriteBuffer } from "hyparquet-writer";
import { JudgmentApiClient } from "../internal/api/client";
import { Example } from "../data/Example";
import { DatasetFactory } from "./DatasetFactory";
import { DatasetUploadsUnavailableError, readTable } from "./tableUpload";

/** The S3 bucket, keyed by "bucket/key". */
const s3Objects = new Map<string, Uint8Array>();
void mock.module("@aws-sdk/client-s3", () => ({
  GetObjectCommand: class {
    constructor(readonly input: { Bucket: string; Key: string }) {}
  },
  S3Client: class {
    send({ input }: { input: { Bucket: string; Key: string } }) {
      const body = s3Objects.get(`${input.Bucket}/${input.Key}`);
      if (!body) return Promise.reject(new Error("AccessDenied"));
      return Promise.resolve({
        ContentLength: body.length,
        ContentType: "binary/octet-stream",
        Body: { transformToWebStream: () => new Response(body).body },
      });
    }
  },
}));

/** The dataset and dataset object routes, and the storage bucket, in memory. */
class FakeJudgment {
  pending = new Map<string, { content_type: string; size_bytes: number }>();
  uploaded = new Map<string, Uint8Array>();
  objects = new Map<
    string,
    { filename: string; contentType: string; content: string }
  >();
  datasets = new Map<
    string,
    { schema: unknown; examples: Record<string, unknown>[]; versions: number }
  >();
  drafts = new Map<string, { id: string; rows: Record<string, unknown>[] }>();
  snapshots = new Map<string, unknown>();

  constructor(
    existing: string[] = [],
    private readonly uploadsEnabled = true,
  ) {
    for (const name of existing) {
      this.datasets.set(name, { schema: {}, examples: [], versions: 1 });
    }
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (url.host === "storage.test") {
      const upload = this.pending.get(path.slice(1))!;
      const body = new Uint8Array(await request.arrayBuffer());
      expect(body.length).toBe(upload.size_bytes);
      expect(request.headers.get("content-type")).toBe(upload.content_type);
      this.uploaded.set(path.slice(1), body);
      return new Response(null, { status: 200 });
    }
    const text = request.method === "GET" ? "" : await request.text();
    const body = (text ? JSON.parse(text) : {}) as {
      name: string;
      schema: unknown;
      filename: string;
      content_type: string;
      size_bytes: number;
      examples: Record<string, unknown>[];
      conversation_id: string;
      draft_id: string;
    };
    if (path === "/v1/projects/p1/conversation-snapshots") {
      this.snapshots.set(body.conversation_id, body);
      return Response.json({
        object: { id: crypto.randomUUID(), kind: "conversation_snapshot" },
      });
    }
    if (path === "/v1/projects/p1/dataset-objects/uploads") {
      if (!this.uploadsEnabled) {
        return new Response("not found", { status: 404 });
      }
      const id = crypto.randomUUID();
      this.pending.set(id, body);
      return Response.json({
        upload_id: id,
        upload_url: `https://storage.test/${id}`,
        expires_in_seconds: 900,
      });
    }
    const complete = /dataset-objects\/uploads\/(.+)\/complete$/.exec(path);
    if (complete) {
      const id = crypto.randomUUID();
      this.objects.set(id, {
        filename: body.filename,
        contentType: this.pending.get(complete[1])!.content_type,
        content: new TextDecoder().decode(this.uploaded.get(complete[1])),
      });
      return Response.json({ object: { id, kind: "file" } });
    }
    if (path === "/v1/projects/p1/datasets" && request.method === "GET") {
      return Response.json(
        [...this.datasets.keys()].map((name) => ({ name, dataset_id: name })),
      );
    }
    if (path === "/v1/projects/p1/datasets") {
      this.datasets.set(body.name, {
        schema: body.schema,
        examples: [],
        versions: 1,
      });
      return Response.json({ dataset_id: body.name });
    }
    const page = /datasets\/([^/]+)\/page$/.exec(path);
    if (page) {
      const name = decodeURIComponent(page[1]);
      const stored = this.datasets.get(name);
      if (!stored) return new Response("not found", { status: 404 });
      const limit = Number(url.searchParams.get("limit"));
      const after = url.searchParams.get("cursor_example_id");
      const start = after
        ? stored.examples.findIndex((e) => e.example_id === after) + 1
        : 0;
      const entries = stored.examples.slice(start, start + limit);
      const hasMore = start + limit < stored.examples.length;
      const last = entries[entries.length - 1];
      return Response.json({
        dataset: { dataset_id: name, name, creator_id: null },
        entries: entries.map((example) => ({ example })),
        metadata: {
          hasMore,
          nextCursor:
            hasMore && last
              ? { created_at: "t", example_id: last.example_id }
              : null,
        },
      });
    }
    const dataset = /datasets\/([^/]+)$/.exec(path);
    if (dataset && request.method === "GET") {
      return Response.json({
        name: dataset[1],
        examples: this.datasets.get(decodeURIComponent(dataset[1]))!.examples,
      });
    }
    const draft =
      /datasets\/([^/]+)\/draft(?:\/([^/]+))?(\/examples|\/publish)?$/.exec(
        path,
      );
    if (draft) {
      const name = decodeURIComponent(draft[1]);
      const open = this.drafts.get(name);
      if (!draft[2] && request.method === "DELETE") {
        this.drafts.delete(name);
        return Response.json({ discarded: open !== undefined });
      }
      if (!draft[2]) {
        if (open && open.id !== body.draft_id) {
          return new Response("draft exists", { status: 409 });
        }
        this.drafts.set(name, open ?? { id: body.draft_id, rows: [] });
        return Response.json(body);
      }
      if (open?.id !== draft[2]) {
        return draft[3]
          ? new Response("no draft", { status: 404 })
          : Response.json({ discarded: false });
      }
      if (draft[3] === "/examples") {
        open.rows.push(...body.examples);
        return Response.json({ example_ids: [] });
      }
      this.drafts.delete(name);
      if (draft[3] === "/publish") {
        const stored = this.datasets.get(name)!;
        stored.examples.push(...open.rows);
        stored.versions += 1;
        return Response.json({ version: stored.versions });
      }
      return Response.json({ discarded: true });
    }
    const examples = /datasets\/(.+)\/examples$/.exec(path);
    if (examples) {
      const stored = this.datasets.get(decodeURIComponent(examples[1]))!;
      stored.examples.push(...body.examples);
      return Response.json({ version_added: ++stored.versions });
    }
    return new Response("not found", { status: 404 });
  }

  rows(name: string) {
    return this.datasets
      .get(name)!
      .examples.map((example) => example.data as Record<string, unknown>);
  }
}

let api: FakeJudgment;

beforeEach(() => {
  api = new FakeJudgment();
  spyOn(globalThis, "fetch").mockImplementation(((
    input: Request | string,
    init?: RequestInit,
  ) =>
    api.handle(new Request(input as string, init))) as unknown as typeof fetch);
});

afterEach(() => {
  (globalThis.fetch as unknown as { mockRestore(): void }).mockRestore();
});

const factory = () =>
  new DatasetFactory(
    new JudgmentApiClient("https://api.test", "key", "org"),
    "p1",
    "proj",
  );

test("CSV file links are copied once and failures leave empty cells", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  mkdirSync(join(dir, "images"));
  writeFileSync(join(dir, "images", "a.png"), "png-a");
  writeFileSync(join(dir, "images", "copy.png"), "png-a");
  writeFileSync(
    join(dir, "cases.csv"),
    "name,score,image\n" +
      '"first, quoted",1,images/a.png\n' +
      "second,2.5,images/a.png\n" +
      "third,,images/copy.png\n" +
      "fourth,4,images/missing.png\n" +
      "fifth,5,\n",
  );

  const result = await factory().uploadTable(join(dir, "cases.csv"), "cases", {
    fileColumns: ["image"],
  });

  expect(result!.rows).toBe(5);
  expect(result!.dataset.length).toBe(5);
  const fetched = await factory().get("cases");
  expect(fetched!.examples.map((example) => example.get("name"))).toEqual([
    "first, quoted",
    "second",
    "third",
    "fourth",
    "fifth",
  ]);
  expect(result!.files).toBe(1);
  expect(
    result!.failures.map(({ row, column, source }) => ({
      row,
      column,
      source,
    })),
  ).toEqual([{ row: 4, column: "image", source: "images/missing.png" }]);
  expect(api.datasets.get("cases")!.schema).toEqual({
    type: "object",
    properties: {
      name: { type: "string" },
      score: { type: "number", nullable: true },
      image: { type: "file", nullable: true },
      image_source: { type: "string", nullable: true },
    },
  });
  const [id] = api.objects.keys();
  // Both links hold the same bytes, stored once under whichever name was
  // read first.
  const { filename, ...stored } = api.objects.get(id)!;
  expect(["a.png", "copy.png"]).toContain(filename);
  expect(stored).toEqual({ contentType: "image/png", content: "png-a" });
  expect(api.rows("cases")).toEqual([
    {
      name: "first, quoted",
      score: 1,
      image: id,
      image_source: "images/a.png",
    },
    { name: "second", score: 2.5, image: id, image_source: "images/a.png" },
    {
      name: "third",
      score: null,
      image: id,
      image_source: "images/copy.png",
    },
    {
      name: "fourth",
      score: 4,
      image: null,
      image_source: "images/missing.png",
    },
    { name: "fifth", score: 5, image: null, image_source: null },
  ]);
});

test("a table larger than one batch is added as one version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  writeFileSync(join(dir, "cases.csv"), "name\na\nb\nc\nd\ne\n");

  await factory().uploadTable(join(dir, "cases.csv"), "cases", {
    batchSize: 2,
  });

  expect({
    rows: api.rows("cases").map((row) => row.name),
    versions: api.datasets.get("cases")!.versions,
    drafts: api.drafts.size,
  }).toEqual({ rows: ["a", "b", "c", "d", "e"], versions: 2, drafts: 0 });
});

test("an upload leaves a draft someone else started alone until it is discarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  writeFileSync(join(dir, "cases.csv"), "name\na\nb\nc\n");
  const theirs = {
    id: crypto.randomUUID(),
    rows: [{ data: { name: "theirs" } }],
  };
  api.drafts.set("cases", theirs);

  const upload = factory().uploadTable(join(dir, "cases.csv"), "cases", {
    batchSize: 2,
  });

  expect(
    await upload.then(
      () => "added",
      () => "refused",
    ),
  ).toBe("refused");
  expect(api.drafts.get("cases")).toEqual(theirs);

  // If that draft was abandoned, discardDraft clears the way.
  const dataset = await factory().get("cases");
  expect({
    discarded: await dataset!.discardDraft(),
    drafts: api.drafts.size,
  }).toEqual({ discarded: true, drafts: 0 });
});

test("a Parquet table in S3 stores its inline column and its s3 links", async () => {
  const trajectory = JSON.stringify({ steps: [{ role: "user" }] });
  for (const [key, body] of [
    [
      "bench/corpus.parquet",
      new Uint8Array(
        parquetWriteBuffer({
          columnData: [
            { name: "sample_id", data: ["t1", "t2"] },
            { name: "steps", data: [3, 7], type: "INT32" },
            { name: "trajectory", data: [trajectory, '{"steps": []}'] },
            {
              name: "screenshot",
              // Relative to the table's own S3 folder; a remote table can
              // never name a file on this machine.
              data: ["shots/t1#v2.png", "/etc/passwd"],
            },
          ],
        }),
      ),
    ],
    ["bench/shots/t1#v2.png", new TextEncoder().encode("shot-1")],
    ["bench/shots/t1", new TextEncoder().encode("wrong object")],
  ] as const) {
    s3Objects.set(key, body);
  }

  const result = await factory().uploadTable(
    "s3://bench/corpus.parquet",
    "corpus",
    {
      fileColumns: ["screenshot"],
      inlineFileColumns: ["trajectory"],
      nameColumn: "sample_id",
      sourceColumns: false,
    },
  );

  expect(result!.failures).toEqual([
    {
      row: 2,
      column: "screenshot",
      source: "/etc/passwd",
      error: "A path in an S3 table must stay inside its bucket",
    },
  ]);
  expect(api.datasets.get("corpus")!.schema).toEqual({
    type: "object",
    properties: {
      sample_id: { type: "string" },
      steps: { type: "number" },
      trajectory: { type: "file" },
      screenshot: { type: "file", nullable: true },
    },
  });
  const [first, second] = api.rows("corpus");
  expect(api.objects.get(first.trajectory as string)).toEqual({
    filename: "t1.json",
    contentType: "application/json",
    content: trajectory,
  });
  expect(api.objects.get(first.screenshot as string)).toEqual({
    filename: "t1#v2.png",
    contentType: "image/png",
    content: "shot-1",
  });
  expect(second.screenshot).toBeNull();
});

test("an existing dataset is refused before any file is stored", async () => {
  api = new FakeJudgment(["cases"]);
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  writeFileSync(join(dir, "a.txt"), "a");
  writeFileSync(join(dir, "cases.jsonl"), '{"doc": "a.txt"}\n');

  await expect(
    factory().uploadTable(join(dir, "cases.jsonl"), "cases", {
      fileColumns: ["doc"],
    }),
  ).rejects.toThrow("already exists");
  expect(api.objects.size).toBe(0);
});

test("refused uploads stop before the dataset is created", async () => {
  api = new FakeJudgment([], false);
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  writeFileSync(join(dir, "a.txt"), "a");
  writeFileSync(join(dir, "cases.jsonl"), '{"doc": "a.txt"}\n');

  await expect(
    factory().uploadTable(join(dir, "cases.jsonl"), "cases", {
      fileColumns: ["doc"],
    }),
  ).rejects.toBeInstanceOf(DatasetUploadsUnavailableError);
  expect(api.datasets.size).toBe(0);
});

test("quotes inside an unquoted cell are kept as text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  writeFileSync(
    join(dir, "cases.tsv"),
    'id\ttrajectory\tquestion\n1\t{"a": "hello"}\tWhat is a 6" pipe?\n',
  );
  writeFileSync(join(dir, "open.csv"), 'id,question\n1,"never closed\n');

  expect(await readTable(join(dir, "cases.tsv"))).toEqual([
    { id: 1, trajectory: { a: "hello" }, question: 'What is a 6" pipe?' },
  ]);
  await expect(readTable(join(dir, "open.csv"))).rejects.toThrow(
    "A quoted field is never closed.",
  );
});

test("columns named like row metadata survive readback without replacing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  writeFileSync(join(dir, "cases.csv"), "name,example_id\nfirst,42\n");

  await factory().uploadTable(join(dir, "cases.csv"), "cases");
  const [example] = (await factory().get("cases"))!.examples;

  const { example_id, created_at } = api.datasets.get("cases")!.examples[0] as {
    example_id: string;
    created_at: string;
  };
  expect(example.properties).toEqual({ name: "first", example_id: 42 });
  expect(example.toJSON()).toEqual({
    name: "first",
    example_id,
    created_at,
  });
  expect(Example.create({ name: "made here" }).toJSON().name).toBe("made here");
  expect(Example.create({ name: 42 }).toJSON().name).toBeNull();
});

test("a rows column stores the ids of the rows its keys name in another dataset", async () => {
  api.datasets.set("corpus", {
    schema: {},
    versions: 1,
    examples: Array.from({ length: 150 }, (_, i) => ({
      example_id: `ex-${i}`,
      data: { sample_id: `s${i}` },
    })),
  });
  api.datasets.get("corpus")!.examples.push({
    example_id: "ex-literal",
    data: { sample_id: '["s3"]' },
  });
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  writeFileSync(
    join(dir, "questions.jsonl"),
    '{"q": "a", "gold": ["s1", "s149"]}\n' +
      '{"q": "b", "gold": "[\\"s7\\"]"}\n' +
      '{"q": "c", "gold": null}\n' +
      '{"q": "d", "gold": "[\\"s3\\"]"}\n' +
      '{"q": "e", "gold": ["s3"]}\n',
  );
  const rowColumns = { gold: { dataset: "corpus", keyColumn: "sample_id" } };

  await factory().uploadTable(join(dir, "questions.jsonl"), "questions", {
    rowColumns,
  });

  expect(api.datasets.get("questions")!.schema).toEqual({
    type: "object",
    properties: {
      q: { type: "string" },
      gold: { type: "dataset_rows", dataset_id: "corpus", nullable: true },
    },
  });
  expect(api.rows("questions")).toEqual([
    { q: "a", gold: ["ex-1", "ex-149"] },
    { q: "b", gold: ["ex-7"] },
    { q: "c", gold: null },
    { q: "d", gold: ["ex-literal"] },
    { q: "e", gold: ["ex-3"] },
  ]);
  writeFileSync(join(dir, "bad.jsonl"), '{"q": "d", "gold": "s999"}\n');
  await expect(
    factory().uploadTable(join(dir, "bad.jsonl"), "bad", { rowColumns }),
  ).rejects.toThrow("'s999' in column 'gold' names no row");
  await expect(
    factory().uploadTable(join(dir, "bad.jsonl"), "bad", {
      rowColumns: { gold: { dataset: "missing", keyColumn: "sample_id" } },
    }),
  ).rejects.toThrow("Dataset 'missing' was not found.");
  expect(api.datasets.has("bad")).toBe(false);
  await expect(
    factory().uploadTable(join(dir, "questions.jsonl"), "corpus", {
      rowColumns,
      overwrite: true,
    }),
  ).rejects.toThrow("the dataset this upload replaces");
});

test("ATIF trajectories become conversation snapshots", async () => {
  const trajectory = {
    schema_version: "ATIF-v1.2",
    agent: {
      name: "claw",
      model_name: "m1",
      tool_definitions: [
        { name: "exec", description: null, parameters: { type: "object" } },
      ],
    },
    steps: [
      // No timestamp before the first one: placed just before it.
      { step_id: 1, source: "user", message: "Find the file" },
      {
        step_id: 2,
        timestamp: "2026-05-25T11:50:20.000Z",
        source: "agent",
        message: "",
        reasoning_content: "List it first",
        tool_calls: [
          {
            tool_call_id: "c1",
            function_name: "exec",
            arguments: { command: "ls" },
          },
        ],
        observation: { results: [{ source_call_id: "c1", content: "a.md" }] },
        metrics: { prompt_tokens: 10, cached_tokens: 4 },
      },
      // No timestamp: placed just after the step before.
      { step_id: 3, source: "agent", model_name: "m2", message: "It is a.md" },
    ],
  };
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  writeFileSync(
    join(dir, "corpus.jsonl"),
    [
      { sample_id: "t1", trajectory: JSON.stringify(trajectory) },
      {
        sample_id: "t2",
        trajectory: { schema_version: "ATIF-v1.2", steps: [] },
      },
      { sample_id: "t3", trajectory: { steps: [] } },
      { sample_id: "t4", trajectory: null },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );

  const result = await factory().uploadTable(
    join(dir, "corpus.jsonl"),
    "corpus",
    { conversationColumns: ["trajectory"] },
  );

  expect([result!.conversations, result!.files]).toEqual([1, 0]);
  expect(result!.failures).toEqual([
    {
      row: 3,
      column: "trajectory",
      source: "trajectory",
      error: "Not an ATIF trajectory (no ATIF schema_version)",
    },
  ]);
  expect(api.datasets.get("corpus")!.schema).toEqual({
    type: "object",
    properties: {
      sample_id: { type: "string" },
      trajectory: { type: "conversation", nullable: true },
    },
  });
  const [conversationId] = api.snapshots.keys();
  // The Python SDK derives the same id from the same trajectory.
  expect(conversationId).toBe("atif-be36197e26bfd99cdbc4724391bfee13");
  expect(api.rows("corpus").map((row) => row.trajectory)).toEqual([
    conversationId,
    null,
    null,
    null,
  ]);
  const tools = [{ name: "exec", parameters: { type: "object" } }];
  expect(api.snapshots.get(conversationId)).toEqual({
    conversation_id: conversationId,
    items: [
      {
        type: "message",
        role: "user",
        content: [{ type: "text", text: "Find the file" }],
      },
      { type: "reasoning", text: "List it first" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "" }],
      },
      {
        type: "tool_call",
        name: "exec",
        arguments: { command: "ls" },
        call_id: "c1",
      },
      {
        type: "tool_result",
        output: [{ type: "text", text: "a.md" }],
        call_id: "c1",
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "It is a.md" }],
      },
    ],
    calls: [
      {
        call: {
          metadata: { atif_step_id: 2 },
          model: "m1",
          tools,
          usage: { cache_read_input_tokens: 4, non_cached_input_tokens: 6 },
        },
        input: [0],
        output: [1, 2, 3],
        started_at: "2026-05-25T11:50:19.999Z",
        observed_at: "2026-05-25T11:50:20.000Z",
      },
      {
        call: { metadata: { atif_step_id: 3 }, model: "m2", tools },
        input: [0, 1, 2, 3, 4],
        output: [5],
        started_at: "2026-05-25T11:50:20.000Z",
        observed_at: "2026-05-25T11:50:20.001Z",
      },
    ],
  });
});
