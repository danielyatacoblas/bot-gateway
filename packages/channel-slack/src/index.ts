import {
  assertSecret,
  type Capabilities,
  type ChannelAdapter,
  type FetchLike,
  type InboundMessage,
  type OutboundMessage,
  type VerifyResult,
  type WebhookRequest,
  type WebhookResponse,
} from "@bot-gateway/core";
import { decodeSlackBody, isObject, isTs, parseSlackPayload } from "./inbound.ts";
import { buildPosts, SLACK_SECTION_MAX, type SlackPost, type SlackTarget } from "./outbound.ts";
import {
  SLACK_DEFAULT_TOLERANCE_SEC,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  signSlackRequest,
  verifySlack,
} from "./signature.ts";

export { decodeSlackBody, parseSlackPayload, SLACK_MAX_TEXT_IN } from "./inbound.ts";
export {
  buildPosts,
  escapeMrkdwn,
  SLACK_MAX_BLOCKS,
  SLACK_SECTION_MAX,
  type SlackBlock,
  type SlackPost,
  type SlackTarget,
} from "./outbound.ts";
export {
  SLACK_DEFAULT_TOLERANCE_SEC,
  SLACK_RETRY_HEADER,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  signSlack,
  signSlackRequest,
  verifySlack,
} from "./signature.ts";
export {
  type PulledSink,
  parseSocketEnvelope,
  type SlackParser,
  type SlackSocketEnvelope,
  SlackSocketHandler,
  type SlackSocketHandlerOptions,
} from "./socket.ts";

export const SLACK_API_BASE = "https://slack.com/api";

/**
 * `chat.postMessage` acepta hasta 40 000 caracteres en `text`, pero un bloque
 * `section` solo 3 000. Se declara 3 000 para que cada trozo quepa tal cual en un
 * bloque cuando el mensaje lleva botones o imagen (y Slack recomienda no pasar de
 * 4 000 en `text`). Los textos más largos los parte el gateway en varios mensajes.
 */
export const SLACK_CAPABILITIES: Capabilities = {
  maxButtons: 5,
  image: true,
  audio: false,
  location: false,
  maxTextLength: SLACK_SECTION_MAX,
};

export interface SlackChannelOptions {
  /** Token de bot `xoxb-...`. Nunca aparece en logs ni en errores. */
  botToken: string;
  /** Signing secret de la app (32 caracteres o más). */
  signingSecret: string;
  fetch?: FetchLike;
  /** Base de la Web API; por defecto `https://slack.com/api`. */
  apiBase?: string;
  /** Ventana anti-repetición en segundos; por defecto 300 (5 min). */
  toleranceSec?: number;
}

/**
 * Adaptador de Slack (Events API por HTTP e interacciones de botones).
 * Suscripción recomendada: `app_mention` en canales y `message.im` en mensajes
 * directos. Si además se suscribe `message.channels`, una mención llega dos veces
 * con `event_id` distintos y el bot respondería dos veces.
 */
export class SlackChannel implements ChannelAdapter {
  readonly name = "slack" as const;
  readonly capabilities = SLACK_CAPABILITIES;
  private readonly botToken: string;
  private readonly signingSecret: string;
  private readonly fetch: FetchLike;
  private readonly apiBase: string;
  private readonly toleranceSec: number;

  constructor(opts: SlackChannelOptions) {
    if (typeof opts.botToken !== "string" || opts.botToken.trim() === "") {
      throw new Error("SLACK_BOT_TOKEN falta o está vacío");
    }
    this.botToken = opts.botToken;
    this.signingSecret = assertSecret(opts.signingSecret, "SLACK_SIGNING_SECRET");
    this.fetch = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.apiBase = (opts.apiBase ?? SLACK_API_BASE).replace(/\/+$/, "");
    this.toleranceSec = opts.toleranceSec ?? SLACK_DEFAULT_TOLERANCE_SEC;
  }

  verify(req: WebhookRequest, nowSec: number): VerifyResult {
    return verifySlack({
      secret: this.signingSecret,
      rawBody: req.rawBody,
      signature: req.headers[SLACK_SIGNATURE_HEADER],
      timestamp: req.headers[SLACK_TIMESTAMP_HEADER],
      now: nowSec,
      toleranceSec: this.toleranceSec,
    });
  }

  /** `url_verification` (alta de la Request URL): se responde el `challenge` en el acto. */
  control(rawBody: string): WebhookResponse | undefined {
    let data: Record<string, unknown>;
    try {
      data = decodeSlackBody(rawBody);
    } catch {
      return undefined; // `parse` reportará el error.
    }
    if (data.type !== "url_verification") return undefined;
    const { challenge } = data;
    if (typeof challenge !== "string" || challenge.length === 0 || challenge.length > 512) {
      throw new Error("payload slack inválido: challenge");
    }
    return { status: 200, body: { challenge } };
  }

  parse(rawBody: string): InboundMessage[] {
    return parseSlackPayload(decodeSlackBody(rawBody));
  }

  /**
   * Publica la respuesta en el hilo. Si hay varios mensajes (texto partido) y uno
   * falla, el gateway reintenta todo: `chat.postMessage` no tiene clave de
   * idempotencia, así que los trozos ya enviados pueden repetirse.
   */
  async send(msg: OutboundMessage): Promise<void> {
    const target = resolveTarget(msg);
    for (const post of buildPosts(target, msg.parts)) await this.post(post);
  }

  private async post(body: SlackPost): Promise<void> {
    const url = `${this.apiBase}/chat.postMessage`;
    let res: Response;
    try {
      res = await this.fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.botToken}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(this.redact(`Slack chat.postMessage: fallo de red: ${String(err)}`));
    }
    if (res.status === 429) {
      const ra = res.headers.get("retry-after") ?? "";
      const wait = /^\d{1,6}$/.test(ra) ? ra : "?";
      throw new Error(`Slack chat.postMessage 429 (límite de tasa): retry-after ${wait} s`);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      data = undefined;
    }
    if (!res.ok) throw new Error(`Slack chat.postMessage HTTP ${res.status}`);
    // Slack responde 200 con `ok:false` ante errores de la API (channel_not_found, invalid_auth...).
    if (!isObject(data) || data.ok !== true) {
      const code =
        isObject(data) && typeof data.error === "string"
          ? data.error.slice(0, 100)
          : "respuesta sin ok";
      throw new Error(this.redact(`Slack chat.postMessage error: ${code}`));
    }
  }

  /** Defensa extra: el token nunca sale en un mensaje de error. */
  private redact(s: string): string {
    return s.split(this.botToken).join("[token]");
  }
}

/** Destino: `replyContext` si viene; si no, se reconstruye desde `slack:<canal>:<ts>`. */
function resolveTarget(msg: OutboundMessage): SlackTarget {
  const ctx = msg.replyContext;
  if (ctx?.channel) {
    return { channel: ctx.channel, ...(ctx.thread_ts ? { thread_ts: ctx.thread_ts } : {}) };
  }
  const m = /^slack:([A-Z0-9][A-Z0-9_-]*):(.+)$/.exec(msg.conversationId);
  if (m?.[1] && isTs(m[2])) return { channel: m[1], thread_ts: m[2] };
  throw new Error("mensaje slack sin canal de destino (falta replyContext.channel)");
}

/**
 * Crea el adaptador desde variables de entorno. Sin ninguna de las dos devuelve
 * `undefined` (canal desactivado); con solo una, lanza: configuración a medias.
 */
export function slackFromEnv(
  env: Record<string, string | undefined>,
  fetch?: FetchLike,
): SlackChannel | undefined {
  const botToken = env.SLACK_BOT_TOKEN?.trim() || undefined;
  const signingSecret = env.SLACK_SIGNING_SECRET?.trim() || undefined;
  if (!botToken && !signingSecret) return undefined;
  if (!botToken) throw new Error("falta SLACK_BOT_TOKEN (SLACK_SIGNING_SECRET sí está definido)");
  if (!signingSecret)
    throw new Error("falta SLACK_SIGNING_SECRET (SLACK_BOT_TOKEN sí está definido)");
  return new SlackChannel({ botToken, signingSecret, ...(fetch ? { fetch } : {}) });
}

/** Request `event_callback` realista con cabeceras firmadas. Para pruebas y el simulador. */
export function makeSlackRequest(
  input: { eventId: string; userId: string; text: string; nowSec: number; channelId?: string },
  signingSecret: string,
): WebhookRequest {
  const ts = `${input.nowSec}.000100`;
  const body = {
    team_id: "T000",
    api_app_id: "A000",
    event: {
      type: "message",
      channel: input.channelId ?? "C000",
      channel_type: "channel",
      user: input.userId,
      text: input.text,
      ts,
      event_ts: ts,
    },
    type: "event_callback",
    event_id: input.eventId,
    event_time: input.nowSec,
  };
  const rawBody = JSON.stringify(body);
  return { rawBody, headers: signSlackRequest(signingSecret, rawBody, input.nowSec) };
}
