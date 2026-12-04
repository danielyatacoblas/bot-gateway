import { jsonLogger } from "@bot-gateway/core";
import { tracingFromEnv } from "@bot-gateway/otel";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { buildRuntime, loadConfig } from "./runtime.ts";

const config = loadConfig();
const tracing = tracingFromEnv(process.env);
const { gateway, store, web, poller } = buildRuntime(config, {
  logger: jsonLogger,
  // Solo metadatos: el cuerpo de la respuesta no va al log.
  onSimSend: (msg) =>
    jsonLogger.info("respuesta sim enviada", {
      conversationId: msg.conversationId,
      parts: msg.parts.length,
    }),
});
const app = createApp(gateway, {
  trustProxy: config.trustProxy ?? false,
  ...(web ? { web } : {}),
  ...(config.panelPassword ? { panel: { store, password: config.panelPassword } } : {}),
});
const stopWorker = gateway.start();
// Long polling solo en desarrollo y si se pidió: excluyente con el webhook de Telegram.
if (poller) poller.start();
const server = serve({ fetch: app.fetch, port: config.port });
jsonLogger.info("bot-gateway escuchando", {
  port: config.port,
  llm: config.llmProvider,
  channels: gateway.channelNames(),
  panel: Boolean(config.panelPassword),
  telegram: poller ? "polling" : "webhook",
});

async function shutdown() {
  await poller?.stop();
  await stopWorker();
  server.close();
  store.close();
  await tracing.shutdown();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
