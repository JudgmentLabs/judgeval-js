import { describe, expect, spyOn, test } from "bun:test";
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
import type { JudgmentSpanExporter } from "./exporters/JudgmentSpanExporter";
import type { JudgmentSpanProcessor } from "./processors/JudgmentSpanProcessor";

class FakeTracer extends BaseTracer {
  constructor(provider: BasicTracerProvider) {
    super(
      "test-project",
      "test-project-id",
      "test-key",
      "test-org",
      "https://example.com",
      null,
      (v) => String(v),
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

function setupProxy(): {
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
  const tracer = new FakeTracer(sdkProvider);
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

describe("BaseTracer.setConversationId", () => {
  test("sets gen_ai.conversation.id on the span and its children, not the session", () => {
    const { exporter, cleanup } = setupProxy();
    try {
      BaseTracer.span("agent", () => {
        BaseTracer.setConversationId("thread-1");
        BaseTracer.span("llm", () => {});
      });
      const spans = exporter.getFinishedSpans();
      const attributes = (name: string) =>
        spans.find((s) => s.name === name)?.attributes ?? {};
      expect([
        attributes("agent")[AttributeKeys.GEN_AI_CONVERSATION_ID],
        attributes("llm")[AttributeKeys.GEN_AI_CONVERSATION_ID],
        attributes("llm")[AttributeKeys.JUDGMENT_SESSION_ID],
      ]).toEqual(["thread-1", "thread-1", undefined]);
    } finally {
      cleanup();
    }
  });
});
