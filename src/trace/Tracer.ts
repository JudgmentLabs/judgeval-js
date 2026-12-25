import {
  defaultResource,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AttributeKeys } from "../JudgmentAttributeKeys";
import { JUDGMENT_API_KEY, JUDGMENT_API_URL, JUDGMENT_ORG_ID } from "../env";
import { JudgmentApiClient } from "../internal/api";
import { guessContentType } from "../utils/content-type";
import { dontThrow } from "../utils/dont-throw";
import { Logger } from "../utils/logger";
import { pLimit } from "../utils/p-limit";
import { resolveProjectId } from "../utils/resolve-project-id";
import { safeStringify } from "../utils/serializer";
import { VERSION } from "../version";
import type { TracerConfig } from "./BaseTracer";
import { BaseTracer } from "./BaseTracer";
import { JudgmentTracerProvider } from "./JudgmentTracerProvider";
import { JudgmentSpanExporter } from "./exporters/JudgmentSpanExporter";
import { NoOpSpanExporter } from "./exporters/NoOpSpanExporter";
import { JudgmentSpanProcessor } from "./processors/JudgmentSpanProcessor";
import { NoOpSpanProcessor } from "./processors/NoOpSpanProcessor";
import { getTraceRuntime } from "./runtime";

const TRACE_FILE_MAX_BYTES = 25 * 1024 * 1024;
const TRACE_FILE_UPLOAD_TIMEOUT_MS = 60_000;

// Each running upload holds its file in memory.
const uploadLimit = pLimit(4);
const pendingUploads = new Set<Promise<void>>();

interface TraceFile {
  id: string;
  name: string;
  content_type: string;
  size_bytes: number;
}

/** Options for {@link Tracer.attachFile}. */
export interface AttachFileOptions {
  /** The name to show. Defaults to the file's own name. */
  name?: string;
  /** The MIME type. Guessed from the file extension by default. */
  contentType?: string;
}

/**
 * Concrete tracer implementation for Node.js applications.
 *
 * Use `Tracer.init()` to create and activate a new tracer. This sets up
 * OpenTelemetry span processing and export to the Judgment platform.
 *
 * @example
 * ```typescript
 * import { Tracer } from "judgeval";
 *
 * const tracer = await Tracer.init({ projectName: "my-project" });
 *
 * const traced = Tracer.observe(async (input: string) => {
 *   return await processInput(input);
 * });
 *
 * await traced("hello");
 * await Tracer.forceFlush();
 * await Tracer.shutdown();
 * ```
 */
export class Tracer extends BaseTracer {
  private _spanExporter: JudgmentSpanExporter | null = null;
  private _spanProcessor: JudgmentSpanProcessor | null = null;

  protected constructor(
    projectName: string | null,
    projectId: string | null,
    apiKey: string | null,
    organizationId: string | null,
    apiUrl: string | null,
    environment: string | null,
    serializer: (v: unknown) => string,
    tracerProvider: NodeTracerProvider,
    client: JudgmentApiClient | null,
    enableMonitoring: boolean,
  ) {
    super(
      projectName,
      projectId,
      apiKey,
      organizationId,
      apiUrl,
      environment,
      serializer,
      tracerProvider,
      client,
      enableMonitoring,
    );
  }

  /**
   * Create and activate a new Tracer.
   *
   * This is the recommended way to initialize tracing. Credentials are
   * read from environment variables if not provided explicitly.
   *
   * @param config - Tracer configuration options.
   * @returns A configured and activated `Tracer` instance.
   *
   * @example
   * ```typescript
   * const tracer = await Tracer.init({
   *   projectName: "my-project",
   *   environment: "production",
   * });
   * ```
   */
  static async init(config: TracerConfig = {}): Promise<Tracer> {
    const apiKey = config.apiKey ?? JUDGMENT_API_KEY;
    const organizationId = config.organizationId ?? JUDGMENT_ORG_ID;
    const apiUrl = config.apiUrl ?? JUDGMENT_API_URL;
    const projectName = config.projectName ?? null;
    const serializer = config.serializer ?? safeStringify;

    let enableMonitoring = true;

    if (!projectName) {
      Logger.warning(
        "project_name not provided. Tracer will not export spans.",
      );
      enableMonitoring = false;
    }
    if (!apiKey) {
      Logger.warning("api_key not provided. Tracer will not export spans.");
      enableMonitoring = false;
    }
    if (!organizationId) {
      Logger.warning(
        "organization_id not provided. Tracer will not export spans.",
      );
      enableMonitoring = false;
    }
    if (!apiUrl) {
      Logger.warning("api_url not provided. Tracer will not export spans.");
      enableMonitoring = false;
    }

    let client: JudgmentApiClient | null = null;
    let projectId: string | null = null;

    if (enableMonitoring && projectName && apiKey && organizationId && apiUrl) {
      client = new JudgmentApiClient(apiUrl, apiKey, organizationId);
      projectId = await resolveProjectId(client, projectName).catch(() => null);
      if (!projectId) {
        Logger.warning(
          `Project '${projectName}' not found. Tracer will not export spans.`,
        );
        enableMonitoring = false;
      }
    }

    const resourceAttrs: Record<string, string> = {
      "service.name": projectName ?? "unknown",
      "telemetry.sdk.name": "judgeval",
      "telemetry.sdk.version": VERSION,
    };
    if (config.environment) {
      resourceAttrs["deployment.environment.name"] = config.environment;
    }
    if (config.resourceAttributes) {
      Object.assign(resourceAttrs, config.resourceAttributes);
    }

    const resource = defaultResource().merge(
      resourceFromAttributes(resourceAttrs),
    );

    const tracerProvider = new NodeTracerProvider({
      resource,
      sampler: config.sampler,
      spanLimits: config.spanLimits,
    });

    const tracer = new Tracer(
      projectName,
      projectId,
      apiKey,
      organizationId,
      apiUrl,
      config.environment ?? null,
      serializer,
      tracerProvider,
      client,
      enableMonitoring,
    );

    // User-supplied span processors are attached unconditionally (parity
    // with the Python SDK): disabled Judgment monitoring must not silently
    // sever the user's own telemetry pipeline.
    const spanProcessors = [
      ...(enableMonitoring ? [tracer.getSpanProcessor()] : []),
      ...(config.spanProcessors ?? []),
    ];
    if (spanProcessors.length > 0) {
      const providerWithProcessor = new NodeTracerProvider({
        resource,
        sampler: config.sampler,
        spanLimits: config.spanLimits,
        spanProcessors,
      });
      tracer._tracerProvider = providerWithProcessor;
    }

    const proxy = JudgmentTracerProvider.getInstance();
    proxy.register(tracer);

    if (config.setActive ?? true) {
      tracer.setActive();
    }

    return tracer;
  }

  /**
   * Get or create the span exporter for this tracer.
   *
   * @returns The span exporter instance.
   */
  getSpanExporter(): JudgmentSpanExporter {
    if (this._spanExporter) return this._spanExporter;

    if (
      !this._enableMonitoring ||
      !this.projectId ||
      !this.apiKey ||
      !this.organizationId ||
      !this.apiUrl
    ) {
      this._spanExporter = new NoOpSpanExporter();
    } else {
      const endpoint = this.apiUrl.endsWith("/")
        ? this.apiUrl + "otel/v1/traces"
        : this.apiUrl + "/otel/v1/traces";
      this._spanExporter = new JudgmentSpanExporter(
        endpoint,
        this.apiKey,
        this.organizationId,
        this.projectId,
      );
    }
    return this._spanExporter;
  }

  /**
   * Get or create the span processor for this tracer.
   *
   * @returns The span processor instance.
   */
  getSpanProcessor(): JudgmentSpanProcessor {
    if (this._spanProcessor) return this._spanProcessor;

    if (!this._enableMonitoring) {
      this._spanProcessor = new NoOpSpanProcessor();
    } else {
      this._spanProcessor = new JudgmentSpanProcessor(
        this,
        this.getSpanExporter(),
      );
    }
    return this._spanProcessor;
  }

  /**
   * Attach a file your agent produced to the current trace.
   *
   * The file is listed on the trace, and judges that score the trace can read
   * it. Works the same in production and in test runs. The file is copied
   * right away, so you can change or delete it afterwards, and it uploads in
   * the background. If the upload fails, a warning is logged and the trace
   * lists the file as missing.
   *
   * Call this inside a span. Attaching files must be enabled for your
   * organization. Needs a filesystem, so it is not in `judgeval/workers`.
   *
   * @param path - The file to attach, at most 25 MiB.
   * @param options - The name and MIME type to use instead of the defaults.
   *
   * @example
   * ```typescript
   * const writeReport = Tracer.observe(async (question: string) => {
   *   const path = await buildReport(question);
   *   Tracer.attachFile(path);
   *   return "Report ready";
   * });
   * ```
   */
  static attachFile(path: string, options: AttachFileOptions = {}): void {
    dontThrow("Tracer.attachFile", () => {
      const tracer = getTraceRuntime().getActiveTracer();
      if (!tracer?.projectId || !tracer._client) return;
      const span = Tracer.getCurrentSpan();
      if (!span?.isRecording()) {
        Logger.warning("attachFile: no active span; ignoring");
        return;
      }
      const name = options.name ?? basename(path);
      // Checked before copying, so a huge file never fills the disk.
      if (!fits(statSync(path).size, name)) return;
      // A copy on disk, because pending uploads may add up to more than fits
      // in memory. Only this user can open the new folder.
      const folder = mkdtempSync(join(tmpdir(), "judgeval-"));
      const copy = join(folder, "file");
      let size: number;
      try {
        copyFileSync(path, copy);
        size = statSync(copy).size;
      } catch (error) {
        removeCopy(folder);
        throw error;
      }
      // The file may have changed since the first check.
      if (!fits(size, name)) {
        removeCopy(folder);
        return;
      }

      const file: TraceFile = {
        id: crypto.randomUUID(),
        name,
        content_type: options.contentType ?? guessContentType(path),
        size_bytes: size,
      };
      const files = tracer
        .getSpanProcessor()
        .stateAppend(
          span.spanContext(),
          AttributeKeys.JUDGMENT_TRACE_FILES,
          file,
        );
      span.setAttribute(
        AttributeKeys.JUDGMENT_TRACE_FILES,
        JSON.stringify(files),
      );

      const { _client: client, projectId } = tracer;
      const upload = uploadLimit(() =>
        uploadTraceFile(client, projectId, file, copy).finally(() =>
          removeCopy(folder),
        ),
      );
      pendingUploads.add(upload);
      void upload.finally(() => pendingUploads.delete(upload));
    });
  }

  /**
   * Flush all pending spans to the export endpoint, and wait for files
   * attached with {@link Tracer.attachFile} to finish uploading.
   *
   * Call this before your process exits to ensure everything is sent.
   *
   * @example
   * ```typescript
   * await Tracer.forceFlush();
   * ```
   */
  static override async forceFlush(): Promise<void> {
    try {
      await super.forceFlush();
    } finally {
      await Promise.all(pendingUploads);
    }
  }

  /**
   * Shut down the tracer, sending pending spans and attached files first.
   *
   * @example
   * ```typescript
   * await Tracer.shutdown();
   * ```
   */
  static override async shutdown(): Promise<void> {
    try {
      await super.shutdown();
    } finally {
      await Promise.all(pendingUploads);
    }
  }
}

function fits(size: number, name: string): boolean {
  if (size > 0 && size <= TRACE_FILE_MAX_BYTES) return true;
  Logger.warning(
    `attachFile: ${name} is empty or larger than 25 MiB; ignoring`,
  );
  return false;
}

/**
 * Store an attached file's bytes under the ID its span names it by. Logs a
 * failure instead of rejecting.
 */
async function uploadTraceFile(
  client: JudgmentApiClient,
  projectId: string,
  file: TraceFile,
  copy: string,
): Promise<void> {
  try {
    const signal = AbortSignal.timeout(TRACE_FILE_UPLOAD_TIMEOUT_MS);
    const body = await readFile(copy);
    const { id, content_type, size_bytes } = file;
    const { upload_url } = await client.postV1projectsTraceFilesUploads(
      projectId,
      { id, content_type, size_bytes },
      signal,
    );
    const put = await fetch(upload_url, {
      method: "PUT",
      headers: { "Content-Type": content_type },
      body,
      signal,
    });
    if (!put.ok) throw new Error(`Storage answered HTTP ${put.status}`);
  } catch (error) {
    Logger.warning(
      `attachFile: ${file.name} was not uploaded. Check that attaching files is enabled for your organization. ${String(error)}`,
    );
  }
}

function removeCopy(folder: string): void {
  dontThrow("Tracer.attachFile", () => {
    rmSync(folder, { recursive: true, force: true });
  });
}
