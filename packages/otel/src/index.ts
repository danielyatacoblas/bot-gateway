import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type SpanExporter,
  type SpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";

/**
 * Trazas del gateway. El núcleo usa solo `@opentelemetry/api` (no-op si nadie registra
 * un proveedor); este paquete lo registra. Los atributos son solo metadatos
 * (`gen_ai.*`, canal, conversación, tokens): nunca el texto de los mensajes.
 * Las convenciones `gen_ai.*` no están verificadas como estables (revisado 2026-11-05).
 */
export type ExporterKind = "none" | "memory" | "console" | "otlp";

export interface TracingOptions {
  exporter: ExporterKind;
  serviceName?: string;
  /** Solo `otlp`. Por defecto el del SDK (`OTEL_EXPORTER_OTLP_ENDPOINT` o localhost:4318). */
  otlpUrl?: string;
}

export interface Tracing {
  /** Solo con `memory`: para pruebas y para la demo. */
  memory?: InMemorySpanExporter;
  shutdown(): Promise<void>;
}

export function setupTracing(opts: TracingOptions): Tracing {
  if (opts.exporter === "none") return { shutdown: async () => {} };

  let exporter: SpanExporter;
  let processor: SpanProcessor;
  let memory: InMemorySpanExporter | undefined;
  switch (opts.exporter) {
    case "memory":
      memory = new InMemorySpanExporter();
      exporter = memory;
      processor = new SimpleSpanProcessor({ exporter });
      break;
    case "console":
      exporter = new ConsoleSpanExporter();
      processor = new SimpleSpanProcessor({ exporter });
      break;
    case "otlp":
      exporter = new OTLPTraceExporter(opts.otlpUrl ? { url: opts.otlpUrl } : {});
      processor = new BatchSpanProcessor({ exporter });
      break;
  }
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": opts.serviceName ?? "bot-gateway" }),
    spanProcessors: [processor],
  });
  trace.setGlobalTracerProvider(provider);
  return {
    ...(memory ? { memory } : {}),
    shutdown: async () => {
      await provider.shutdown();
      trace.disable();
    },
  };
}

/** `OTEL_TRACES_EXPORTER` = none (defecto) | console | otlp. */
export function tracingFromEnv(env: Record<string, string | undefined>): Tracing {
  const kind = (env.OTEL_TRACES_EXPORTER || "none") as ExporterKind;
  if (!["none", "console", "otlp"].includes(kind)) {
    throw new Error(`OTEL_TRACES_EXPORTER inválido: ${kind}`);
  }
  return setupTracing({
    exporter: kind,
    ...(env.OTEL_SERVICE_NAME ? { serviceName: env.OTEL_SERVICE_NAME } : {}),
  });
}
