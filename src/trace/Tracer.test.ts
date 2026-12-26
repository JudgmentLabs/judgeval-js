import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { AttributeKeys } from "../JudgmentAttributeKeys";
import { BaseTracer } from "./BaseTracer";
import { JudgmentTracerProvider } from "./JudgmentTracerProvider";
import { Tracer } from "./Tracer";

describe("Tracer.init span processors", () => {
  test("keeps user span processors when monitoring is disabled", async () => {
    const exporter = new InMemorySpanExporter();
    // No projectName: monitoring is disabled and no network call is made.
    const tracer = await Tracer.init({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
      setActive: false,
    });
    try {
      const span = tracer._tracerProvider.getTracer("test").startSpan("s");
      span.end();
      expect(exporter.getFinishedSpans()).toHaveLength(1);
      expect(exporter.getFinishedSpans()[0]?.name).toBe("s");
    } finally {
      JudgmentTracerProvider.getInstance().deregister(tracer);
      await tracer._tracerProvider.shutdown();
    }
  });
});

test("a function observed before Tracer.init is traced once a tracer is active", async () => {
  const provider = JudgmentTracerProvider.getInstance();
  const before = provider.getActiveTracer();
  provider.restoreActive(null);
  const observed = Tracer.observe(function early() {
    return 1;
  });
  const exporter = new InMemorySpanExporter();
  const tracer = await Tracer.init({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  try {
    observed();
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
      "early",
    ]);
  } finally {
    provider.deregister(tracer);
    provider.restoreActive(before);
    await tracer._tracerProvider.shutdown();
  }
});

test("attached files are named on the span and uploaded by the flush", async () => {
  const stored: Record<string, { content: string; type: string | null }> = {};
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { origin, pathname } = new URL(request.url);
      if (pathname === "/v1/projects/resolve/") {
        return Response.json({ project_id: "proj-123" });
      }
      if (pathname === "/v1/projects/proj-123/trace-files/uploads") {
        const { id } = (await request.json()) as { id: string };
        return Response.json({
          upload_url: `${origin}/storage/${id}`,
          expires_in_seconds: 60,
        });
      }
      if (pathname.startsWith("/storage/")) {
        const content = await request.text();
        if (content === "refused") return new Response(null, { status: 403 });
        stored[pathname.slice("/storage/".length)] = {
          content,
          type: request.headers.get("content-type"),
        };
      }
      return new Response();
    },
  });
  const copies = async () =>
    (await readdir(tmpdir())).filter((name) => name.startsWith("judgeval-"));
  const copiesBefore = await copies();
  const folder = await mkdtemp(join(tmpdir(), "attach-file-"));
  const report = join(folder, "report.csv");
  const refused = join(folder, "refused.bin");
  const empty = join(folder, "empty.txt");
  await writeFile(report, "a,b");
  await writeFile(refused, "refused");
  await writeFile(empty, "");

  const provider = JudgmentTracerProvider.getInstance();
  const before = provider.getActiveTracer();
  provider.restoreActive(null);
  const exporter = new InMemorySpanExporter();
  const tracer = await Tracer.init({
    projectName: "attach-file",
    apiKey: "key",
    organizationId: "org",
    apiUrl: server.url.origin,
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  try {
    await Tracer.observe(async function agent() {
      Tracer.attachFile(report);
      await writeFile(report, "changed after attaching");
      Tracer.attachFile(refused, {
        name: "Refused",
        contentType: "text/plain",
      });
      Tracer.attachFile(empty);
      Tracer.attachFile(join(folder, "missing.txt"));
    })();
    // Integrations flush through the base class.
    await BaseTracer.forceFlush();

    const span = exporter.getFinishedSpans().find((s) => s.name === "agent");
    const files = JSON.parse(
      span?.attributes[AttributeKeys.JUDGMENT_TRACE_FILES] as string,
    ) as Record<string, unknown>[];
    expect(files).toEqual([
      {
        id: expect.any(String),
        name: "report.csv",
        content_type: "text/csv",
        size_bytes: 3,
      },
      {
        id: expect.any(String),
        name: "Refused",
        content_type: "text/plain",
        size_bytes: 7,
      },
    ]);
    expect(stored).toEqual({
      [String(files[0].id)]: { content: "a,b", type: "text/csv" },
    });
    expect(await copies()).toEqual(copiesBefore);
  } finally {
    provider.deregister(tracer);
    provider.restoreActive(before);
    await tracer._tracerProvider.shutdown();
    await server.stop(true);
    await rm(folder, { recursive: true });
  }
});

test("shutdown keeps a tracer initialized while it waits for an upload", async () => {
  const provider = JudgmentTracerProvider.getInstance();
  const before = provider.getActiveTracer();
  const leaving = await Tracer.init({
    spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())],
  });
  let releaseUpload = () => {};
  provider.trackUpload(
    new Promise<void>((resolve) => (releaseUpload = resolve)),
  );

  const shuttingDown = provider.shutdown();
  // A replacement tracer comes up while shutdown is still waiting for the
  // upload; shutdown must not deactivate it.
  const replacement = await Tracer.init({
    spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())],
  });
  releaseUpload();
  await shuttingDown;

  try {
    expect(provider.getActiveTracer()).toBe(replacement);
  } finally {
    provider.deregister(replacement);
    provider.restoreActive(before);
    await replacement._tracerProvider.shutdown();
    await leaving._tracerProvider.shutdown();
  }
});
