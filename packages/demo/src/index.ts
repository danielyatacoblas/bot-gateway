import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type LlmClient, SimpleAgent } from "@bot-gateway/agent";
import {
  DISCORD_TEST_APPLICATION_ID,
  DiscordChannel,
  generateTestKeyPair,
  makeDiscordRequest,
} from "@bot-gateway/channel-discord";
import { SimChannel, signSimRequest } from "@bot-gateway/channel-sim";
import { makeSlackRequest, SlackChannel } from "@bot-gateway/channel-slack";
import { makeTelegramRequest, TelegramChannel } from "@bot-gateway/channel-telegram";
import {
  WEB_SESSION_ID_HEADER,
  WEB_SESSION_TOKEN_HEADER,
  WebChannel,
  type WebEvent,
} from "@bot-gateway/channel-web";
import { makeWhatsAppRequest, WhatsAppChannel } from "@bot-gateway/channel-whatsapp";
import {
  type Agent,
  type AgentInput,
  type AgentOutput,
  type Channel,
  type ChannelAdapter,
  degrade,
  estimateCost,
  type FetchLike,
  Gateway,
  type InboundMessage,
  REFERENCE_MODEL,
  SqliteBackend,
  type WebhookRequest,
} from "@bot-gateway/core";

/**
 * Exporta la demo para la plataforma del portafolio (CONTRATO-DEMO.md):
 * el mismo agente conversa por 6 canales. Cada canal recibe el payload con la forma de
 * su plataforma, firmado como lo haría ella, y pasa por el gateway real (verificación,
 * idempotencia, cola, degradación). Las llamadas salientes se graban con un `fetch`
 * falso: no hay red, cuentas ni gasto. Payloads entrantes: sintéticos.
 */

export const SCRIPT = ["hola", "me llamo Ana", "¿cómo me llamo?", "quiero hablar con una persona"];

export interface ExportOptions {
  outDir: string;
  llm: LlmClient;
  /** `synthetic` para el doble determinista; `ollama:<modelo>` para salida real local. */
  source: string;
  /** Ruta del widget a copiar. */
  widgetPath: string;
  clock?: () => number;
}

type Recorded = { method: string; url: string; body: unknown };

/** `fetch` falso que graba y devuelve el éxito típico de cada plataforma. */
function recordingFetch(calls: Recorded[]): FetchLike {
  return async (url, init) => {
    const body = typeof init.body === "string" ? safeJson(init.body) : null;
    calls.push({ method: init.method ?? "GET", url: redactUrl(url), body });
    const okBody = url.includes("telegram")
      ? { ok: true, result: { message_id: calls.length } }
      : url.includes("slack.com")
        ? { ok: true, ts: `${Date.now() / 1000}` }
        : url.includes("graph.facebook.com")
          ? { messages: [{ id: `wamid.DEMO${calls.length}` }] }
          : { id: `${calls.length}` };
    return new Response(JSON.stringify(okBody), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Los tokens de prueba no son secretos, pero la demo no enseña a pegarlos en URLs. */
function redactUrl(url: string): string {
  return url
    .replace(/\/bot\d+:[\w-]+\//, "/bot<TELEGRAM_BOT_TOKEN>/")
    .replace(/(\/webhooks\/\d+\/)[\w.-]+/, "$1<INTERACTION_TOKEN>");
}

const SIGNATURE_HEADERS = [
  "x-sim-signature",
  "x-telegram-bot-api-secret-token",
  "x-hub-signature-256",
  "x-slack-signature",
  "x-signature-ed25519",
  WEB_SESSION_TOKEN_HEADER,
];

function redactHeaders(h: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    out[k] = SIGNATURE_HEADERS.includes(k) ? "[firma válida, redactada]" : v;
  }
  return out;
}

/** Claves de nuestros objetos a snake_case (los payloads de plataforma quedan como vienen). */
export function toSnake(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toSnake);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
        toSnake(v),
      ]),
    );
  }
  return value;
}

/** Envuelve al agente para medir cada llamada (duración y salida). */
class TimedAgent implements Agent {
  readonly calls: { output: AgentOutput; durationMs: number; startedMs: number }[] = [];
  constructor(
    private readonly inner: Agent,
    private readonly t0: number,
  ) {}
  async respond(input: AgentInput): Promise<AgentOutput> {
    const start = performance.now();
    const output = await this.inner.respond(input);
    this.calls.push({
      output,
      durationMs: Math.round(performance.now() - start),
      startedMs: Math.round(start - this.t0),
    });
    return output;
  }
}

interface ChannelRig {
  channel: Channel;
  title: string;
  adapter: ChannelAdapter;
  request(n: number, text: string, nowSec: number): WebhookRequest;
  /** Respuestas salientes nuevas desde la última lectura. */
  drainOutbound(): unknown[];
}

function buildRigs(): ChannelRig[] {
  const ids = (prefix: string, n: number) => `${prefix}${String(n).padStart(4, "0")}`;
  const rigs: ChannelRig[] = [];
  const take = (calls: unknown[]) => () => calls.splice(0, calls.length);

  const simSecret = "demo-sim-secret-solo-para-la-demo-0001";
  const sim = new SimChannel({ secret: simSecret });
  const simOut: unknown[] = [];
  const simSend = sim.send.bind(sim);
  sim.send = async (msg) => {
    simOut.push({ channel_call: "SimChannel.send (memoria)", parts: msg.parts });
    await simSend(msg);
  };
  rigs.push({
    channel: "sim",
    title: "Simulador (canal propio firmado con HMAC v1)",
    adapter: sim,
    request: (n, text, nowSec) => {
      const rawBody = JSON.stringify({
        updates: [{ update_id: ids("sim-", n), date: nowSec, user: { id: "ana" }, text }],
      });
      return { rawBody, headers: signSimRequest(simSecret, rawBody, nowSec) };
    },
    drainOutbound: take(simOut),
  });

  const tgCalls: Recorded[] = [];
  const tgSecret = "demo_telegram_secret_token_0000000001";
  rigs.push({
    channel: "telegram",
    title: "Telegram Bot API (webhook con secret token)",
    adapter: new TelegramChannel({
      botToken: "100000001:DEMO_fake_token_not_a_real_bot_00",
      secretToken: tgSecret,
      fetch: recordingFetch(tgCalls),
    }),
    request: (n, text, nowSec) =>
      makeTelegramRequest({ eventId: `9000${n}`, userId: "700000001", text, nowSec }, tgSecret),
    drainOutbound: take(tgCalls),
  });

  const waCalls: Recorded[] = [];
  const waSecret = "demo-whatsapp-app-secret-000000000001";
  rigs.push({
    channel: "whatsapp",
    title: "WhatsApp Cloud API (X-Hub-Signature-256)",
    adapter: new WhatsAppChannel({
      accessToken: "DEMO_FAKE_ACCESS_TOKEN",
      appSecret: waSecret,
      verifyToken: "demo-whatsapp-verify-token-0000000001",
      phoneNumberId: "100000000000001",
      fetch: recordingFetch(waCalls),
    }),
    request: (n, text, nowSec) =>
      makeWhatsAppRequest(
        { eventId: `wamid.DEMO${n}`, userId: "51900000001", text, nowSec },
        waSecret,
      ),
    drainOutbound: take(waCalls),
  });

  const slCalls: Recorded[] = [];
  const slSecret = "demo-slack-signing-secret-000000000001";
  rigs.push({
    channel: "slack",
    title: "Slack Events API (firma v0)",
    adapter: new SlackChannel({
      botToken: "xoxb-demo-fake",
      signingSecret: slSecret,
      fetch: recordingFetch(slCalls),
    }),
    request: (n, text, nowSec) =>
      makeSlackRequest(
        { eventId: `Ev0DEMO${n}`, userId: "U000DEMO", text, nowSec, channelId: "D000DEMO" },
        slSecret,
      ),
    drainOutbound: take(slCalls),
  });

  const dcCalls: Recorded[] = [];
  const keys = generateTestKeyPair();
  rigs.push({
    channel: "discord",
    title: "Discord interacciones (Ed25519, acuse diferido)",
    adapter: new DiscordChannel({
      publicKey: keys.publicKeyHex,
      applicationId: DISCORD_TEST_APPLICATION_ID,
      fetch: recordingFetch(dcCalls),
    }),
    request: (n, text, nowSec) =>
      makeDiscordRequest(
        {
          eventId: `20000000000000000${n}`,
          userId: "300000000000000001",
          text,
          nowSec,
          channelId: "400000000000000001",
        },
        keys.privateKey,
      ),
    drainOutbound: take(dcCalls),
  });

  const origin = "https://portafolio.example";
  const web = new WebChannel({
    sessionSecret: "demo-web-session-secret-0000000000001",
    allowedOrigins: [origin],
  });
  const webOut: WebEvent[] = [];
  const session = web.issueSession(origin);
  if (!session) throw new Error("no se pudo emitir la sesión web de la demo");
  web.hub.subscribe(`web:${session.sessionId}`, (ev) => webOut.push(ev));
  rigs.push({
    channel: "web",
    title: "Widget web (sesión firmada + SSE)",
    adapter: web,
    request: (n, text) => ({
      rawBody: JSON.stringify({ session_id: session.sessionId, id: `m${n}`, text }),
      headers: {
        origin,
        "content-type": "application/json",
        [WEB_SESSION_ID_HEADER]: session.sessionId,
        [WEB_SESSION_TOKEN_HEADER]: session.token,
      },
    }),
    drainOutbound: () =>
      webOut.splice(0, webOut.length).map((ev) => ({ channel_call: "SSE event: reply", ...ev })),
  });
  return rigs;
}

export interface ExportResult {
  files: string[];
  conversations: number;
}

export async function exportDemo(opts: ExportOptions): Promise<ExportResult> {
  const t0 = performance.now();
  const clock = opts.clock ?? Date.now;
  const rigs = buildRigs();
  const db = new SqliteBackend({ path: ":memory:" });
  const agent = new TimedAgent(new SimpleAgent({ llm: opts.llm }), t0);
  const gateway = new Gateway({
    store: db,
    queue: db,
    agent,
    channels: rigs.map((r) => r.adapter),
    clock,
  });

  await rm(opts.outDir, { recursive: true, force: true });
  await mkdir(join(opts.outDir, "conversations"), { recursive: true });
  await mkdir(join(opts.outDir, "traces"), { recursive: true });
  await mkdir(join(opts.outDir, "widget"), { recursive: true });

  const files: string[] = [];
  const items: Record<string, unknown>[] = [];
  const write = async (rel: string, data: unknown) => {
    await writeFile(join(opts.outDir, rel), `${JSON.stringify(data, null, 2)}\n`, "utf8");
    files.push(rel);
  };

  for (const rig of rigs) {
    const id = `${rig.channel}-demo-ana`;
    const turns: Record<string, unknown>[] = [];
    const steps: Record<string, unknown>[] = [];
    let tokensIn = 0;
    let tokensOut = 0;
    let equivalent = 0;
    let equivalentSource: string | null = null;
    const convStart = performance.now();

    for (const [i, text] of SCRIPT.entries()) {
      const n = i + 1;
      const req = rig.request(n, text, Math.floor(clock() / 1000));
      const stepStart = performance.now();
      const res = gateway.handleWebhook(rig.channel, req);
      if (res.status !== 200)
        throw new Error(`${rig.channel}: webhook ${res.status} ${JSON.stringify(res.body)}`);
      const normalized = rig.adapter.parse(req.rawBody)[0] as InboundMessage;
      const callsBefore = agent.calls.length;
      await gateway.drain();
      const llmCall = agent.calls.length > callsBefore ? agent.calls.at(-1) : undefined;
      const conv = db.history(normalized.conversationId, 2);
      const replyText = conv.at(-1)?.role === "assistant" ? (conv.at(-1)?.text ?? "") : "";
      const outbound = rig.drainOutbound();

      turns.push({
        role: "user",
        text,
        webhook: {
          headers: redactHeaders(req.headers),
          body: safeJson(req.rawBody),
          response: { status: res.status, body: res.body },
        },
        normalized: toSnake({
          ...normalized,
          replyContext: normalized.replyContext ? "[contexto de respuesta]" : undefined,
        }),
      });
      steps.push({
        type: "message",
        provider: null,
        model: null,
        started_ms: Math.round(stepStart - convStart),
        duration_ms: 0,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd_estimated: 0,
        price_source: null,
        content: text,
        data: { direction: "inbound", channel: rig.channel, webhook_status: res.status },
      });

      const usage = llmCall?.output.usage;
      const cost = usage ? estimateCost(usage) : undefined;
      if (usage) {
        tokensIn += usage.inputTokens;
        tokensOut += usage.outputTokens;
        equivalent += cost?.equivalentUsdEstimated?.usd ?? 0;
        equivalentSource = cost?.equivalentUsdEstimated?.priceSource ?? equivalentSource;
        steps.push({
          type: "llm",
          provider: usage.provider ?? null,
          model: usage.model,
          started_ms: Math.round(stepStart - convStart),
          duration_ms: llmCall?.durationMs ?? 0,
          tokens_in: usage.inputTokens,
          tokens_out: usage.outputTokens,
          cost_usd_estimated: cost?.costUsdEstimated ?? 0,
          price_source: cost?.priceSource ?? null,
          content: replyText,
          data: cost?.equivalentUsdEstimated
            ? {
                equivalent_if_claude_haiku_5_5_usd_estimated: cost.equivalentUsdEstimated.usd,
                equivalent_price_source: cost.equivalentUsdEstimated.priceSource,
              }
            : {},
        });
      }
      const replyParts = llmCall?.output.parts ?? [{ type: "text" as const, text: replyText }];
      turns.push({
        role: "assistant",
        text: replyText,
        generated_by: usage ? `${usage.provider}:${usage.model}` : "system:handoff",
        parts: replyParts,
        degraded_parts: degrade(replyParts, rig.adapter.capabilities),
        outbound,
      });
      steps.push({
        type: "message",
        provider: null,
        model: null,
        started_ms: Math.round(performance.now() - convStart),
        duration_ms: 0,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd_estimated: 0,
        price_source: null,
        content: replyText,
        data: { direction: "outbound", channel: rig.channel, calls: outbound.length },
      });
    }

    const conversation = db.conversation(firstConversationId(db, rig.channel));
    const latency = Math.round(performance.now() - convStart);
    await write(`conversations/${id}.json`, {
      id,
      channel: rig.channel,
      title: rig.title,
      source: opts.source,
      note:
        "Payloads entrantes sintéticos con la forma de cada plataforma, firmados con claves de prueba. " +
        "Llamadas salientes grabadas con un fetch falso: no se envió nada a ninguna plataforma.",
      capabilities: rig.adapter.capabilities,
      mode_after: conversation?.mode ?? null,
      turns,
    });
    await write(`traces/${id}.json`, {
      id,
      title: `${rig.title}: 4 turnos con memoria y handoff`,
      source: opts.source,
      input: SCRIPT.join("\n"),
      steps,
      output: turns.at(-1)?.text ?? "",
      metrics: {
        latency_ms: latency,
        ttft_ms: null,
        tokens_total: tokensIn + tokensOut,
        cost_usd_estimated: 0,
        equivalent_if_claude_haiku_5_5_usd_estimated: Number(equivalent.toFixed(8)),
        equivalent_reference_model: REFERENCE_MODEL,
        equivalent_price_source: equivalentSource,
      },
    });
    items.push(
      {
        id,
        title: rig.title,
        kind: "conversation",
        channel: rig.channel,
        path: `conversations/${id}.json`,
        source: opts.source,
      },
      {
        id,
        title: `${rig.title}: traza`,
        kind: "trace",
        channel: rig.channel,
        path: `traces/${id}.json`,
        source: opts.source,
      },
    );
  }

  await copyFile(opts.widgetPath, join(opts.outDir, "widget", "widget.js"));
  files.push("widget/widget.js");
  items.push({
    id: "widget",
    title:
      "<bot-gateway-chat>: modo mock (respuestas simuladas en el navegador) o replay de conversations/*.json",
    kind: "widget",
    path: "widget/widget.js",
    source: "synthetic",
  });

  await write("manifest.json", {
    project: "bot-gateway",
    version: "0.1.0",
    generated_at: new Date(clock()).toISOString(),
    repo_url: null,
    repo_status: "pendiente de publicar",
    honesty:
      "source=synthetic: respuestas del doble determinista FakeLlm, no de un LLM; sus tokens son " +
      "aproximados (caracteres/4). " +
      "ollama:<modelo>: salida real local. Claude y Gemini: pendiente de corrida real (requiere gasto).",
    items,
  });
  db.close();
  return { files, conversations: rigs.length };
}

function firstConversationId(db: SqliteBackend, channel: Channel): string {
  return db.listConversations(100).find((c) => c.channel === channel)?.id ?? "";
}

/** Ruta del widget dentro del monorepo. */
export function defaultWidgetPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "..", "channel-web", "widget", "bot-gateway-chat.js");
}
