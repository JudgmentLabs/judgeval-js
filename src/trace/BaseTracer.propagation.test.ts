import { describe, expect, spyOn, test } from "bun:test";
import { context } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { JudgmentTracerProvider } from "./JudgmentTracerProvider";
import { BaseTracer } from "./BaseTracer";
import { JudgmentBaggageSpanProcessor } from "./processors/JudgmentBaggageSpanProcessor";
import { NoOpSpanExporter } from "./exporters/NoOpSpanExporter";
import { NoOpSpanProcessor } from "./processors/NoOpSpanProcessor";
import { Logger } from "../utils/logger";
import { AttributeKeys } from "../JudgmentAttributeKeys";
import type { Serializer } from "../utils/serializer";
import type { JudgmentSpanExporter } from "./exporters/JudgmentSpanExporter";
import type { JudgmentSpanProcessor } from "./processors/JudgmentSpanProcessor";

class FakeTracer extends BaseTracer {
  constructor(provider: BasicTracerProvider, serializer: Serializer) {
    super(
      "test-project",
      "test-project-id",
      "test-key",
      "test-org",
      "https://example.com",
      null,
      serializer,
      provider,
      null,
      false,
    );
  }

  getSpanProcessor(): JudgmentSpanProcessor {
    return new NoOpSpanProcessor() as unknown as JudgmentSpanProcessor;
  }

  getSpanExporter(): JudgmentSpanExporter {
    return new NoOpSpanExporter();
  }
}

function setupProxy(serializer: Serializer = (v) => String(v)): {
  proxy: JudgmentTracerProvider;
  exporter: InMemorySpanExporter;
  cleanup: () => void;
} {
  const exporter = new InMemorySpanExporter();
  // Wire the baggage processor so propagating attributes land on child spans,
  // mirroring the real tracer pipeline.
  const sdkProvider = new BasicTracerProvider({
    spanProcessors: [
      new JudgmentBaggageSpanProcessor(),
      new SimpleSpanProcessor(exporter),
    ],
  });
  const tracer = new FakeTracer(sdkProvider, serializer);
  const proxy = JudgmentTracerProvider.getInstance();
  proxy.register(tracer);
  proxy.setActive(tracer);
  return {
    proxy,
    exporter,
    cleanup: () => {
      proxy.deregister(tracer);
    },
  };
}

describe("BaseTracer.setPropagatingAttribute", () => {
  test("sets the attribute on the current span", () => {
    const { exporter, cleanup } = setupProxy();
    try {
      BaseTracer.span("surface", () => {
        BaseTracer.setPropagatingAttribute("luna.surface", "slack");
      });
      const span = exporter
        .getFinishedSpans()
        .find((s) => s.name === "surface");
      expect(span?.attributes["luna.surface"]).toBe("slack");
    } finally {
      cleanup();
    }
  });

  test("propagates the attribute to child spans via baggage", () => {
    const { exporter, cleanup } = setupProxy();
    try {
      BaseTracer.span("root", () => {
        BaseTracer.setPropagatingAttribute("luna.surface", "platform");
        BaseTracer.span("child", () => {});
      });
      const child = exporter.getFinishedSpans().find((s) => s.name === "child");
      expect(child?.attributes["luna.surface"]).toBe("platform");
    } finally {
      cleanup();
    }
  });

  test("rejects keys using the reserved judgment. prefix", () => {
    const { exporter, cleanup } = setupProxy();
    const errorSpy = spyOn(Logger, "error");
    try {
      BaseTracer.span("reserved", () => {
        BaseTracer.setPropagatingAttribute(
          AttributeKeys.JUDGMENT_CUSTOMER_ID,
          "evil",
        );
      });
      const span = exporter
        .getFinishedSpans()
        .find((s) => s.name === "reserved");
      expect(
        span?.attributes[AttributeKeys.JUDGMENT_CUSTOMER_ID],
      ).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      cleanup();
    }
  });
});

describe("BaseTracer.setAttributes test-case keys", () => {
  test("propagate to every later span of the trace", () => {
    const { exporter, cleanup } = setupProxy();
    try {
      BaseTracer.span("root", () => {
        BaseTracer.setAttributes({
          [AttributeKeys.JUDGMENT_TEST_RUN_ID]: "run-1",
          [AttributeKeys.JUDGMENT_TEST_CASE_ID]: "case-1",
        });
        BaseTracer.span("child", () => {
          BaseTracer.span("grandchild", () => {});
        });
      });
      BaseTracer.span("next-trace", () => {});
      const spans = exporter.getFinishedSpans();
      for (const name of ["root", "child", "grandchild"]) {
        const span = spans.find((s) => s.name === name);
        expect(span?.attributes[AttributeKeys.JUDGMENT_TEST_RUN_ID]).toBe(
          "run-1",
        );
        expect(span?.attributes[AttributeKeys.JUDGMENT_TEST_CASE_ID]).toBe(
          "case-1",
        );
      }
      const next = spans.find((s) => s.name === "next-trace");
      expect(
        next?.attributes[AttributeKeys.JUDGMENT_TEST_RUN_ID],
      ).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("reach OpenTelemetry spans started from the active context", () => {
    const { exporter, cleanup } = setupProxy();
    try {
      BaseTracer.span("root", () => {
        BaseTracer.setAttributes({
          [AttributeKeys.JUDGMENT_TEST_RUN_ID]: "run-1",
          [AttributeKeys.JUDGMENT_TEST_CASE_ID]: "case-1",
        });
        BaseTracer.getOTELTracer()
          .startSpan("instrumented", {}, context.active())
          .end();
      });
      const span = exporter
        .getFinishedSpans()
        .find((s) => s.name === "instrumented");
      expect(span?.attributes[AttributeKeys.JUDGMENT_TEST_RUN_ID]).toBe(
        "run-1",
      );
      expect(span?.attributes[AttributeKeys.JUDGMENT_TEST_CASE_ID]).toBe(
        "case-1",
      );
    } finally {
      cleanup();
    }
  });

  test("use the configured serializer", () => {
    const { exporter, cleanup } = setupProxy((v) =>
      typeof v === "object" && v !== null && "id" in v
        ? String(v.id)
        : String(v),
    );
    try {
      BaseTracer.span("root", () => {
        BaseTracer.setAttribute(AttributeKeys.JUDGMENT_TEST_CASE_ID, {
          id: "case-1",
        });
        BaseTracer.span("child", () => {});
      });
      for (const span of exporter.getFinishedSpans()) {
        expect(span.attributes[AttributeKeys.JUDGMENT_TEST_CASE_ID]).toBe(
          "case-1",
        );
      }
    } finally {
      cleanup();
    }
  });

  test("other keys stay on the current span", () => {
    const { exporter, cleanup } = setupProxy();
    try {
      BaseTracer.span("root", () => {
        BaseTracer.setAttribute("user_tier", "premium");
        BaseTracer.span("child", () => {});
      });
      const child = exporter.getFinishedSpans().find((s) => s.name === "child");
      expect(child?.attributes["user_tier"]).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

describe("BaseTracer.observe fork deprecation", () => {
  test("warns once when fork is used and not for plain observe", () => {
    const warning = spyOn(Logger, "warning").mockImplementation(() => {});
    try {
      BaseTracer.observe(() => "plain", { spanType: "tool" });
      expect(warning).not.toHaveBeenCalled();

      BaseTracer.observe(() => "a", { fork: true });
      BaseTracer.observe(() => "b", { fork: true });
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning.mock.calls[0]?.[0]).toContain(
        "ObserveOptions.fork is deprecated",
      );
    } finally {
      warning.mockRestore();
    }
  });
});
