import {
  assertSecret,
  type Capabilities,
  type ChannelAdapter,
  type FetchLike,
  hmacSha256Hex,
  type InboundMessage,
  type OutboundMessage,
  PermanentError,
  safeEqual,
  type VerifyResult,
  type WebhookRequest,
  type WebhookResponse,
} from "@bot-gateway/core";
import {
  partToBody,
  templateBody,
  WA_WINDOW_MS,
  type WhatsAppPayloadBody,
  type WhatsAppTemplate,
} from "./outbound.ts";
import { parseWhatsAppPayload, WA_MAX_TEXT, WA_OBJECT } from "./payload.ts";

export * from "./outbound.ts";
export * from "./payload.ts";

export const WA_SIGNATURE_HEADER = "x-hub-signature-256";
export const WA_GRAPH_BASE = "https://graph.facebook.com";
/**
 * Versión de Graph API por defecto. Sin verificar hoy (2026-12-03) cuál es la vigente:
 * configurable con `apiVersion`. Revisar antes de la prueba real.
 */
export const WA_API_VERSION = "v23.0";

export const WHATSAPP_CAPABILITIES: Capabilities = {
  maxButtons: 3,
  image: true,
  audio: true,
  location: true,
  maxTextLength: WA_MAX_TEXT,
};

const PHONE_RE = /^\d{5,20}$/;

export interface WhatsAppChannelOptions {
  /** Token de acceso de Graph API (usuario de sistema). Nunca se registra ni sale en errores. */
  accessToken: string;
  /** App secret de Meta: firma `X-Hub-Signature-256`. */
  appSecret: string;
  /** Token propio para la verificación GET de la suscripción. */
  verifyToken: string;
  /** Número emisor por defecto (si el mensaje no trae `phone_number_id`). */
  phoneNumberId: string;
  fetch?: FetchLike;
  graphBase?: string;
  apiVersion?: string;
  /** Reloj en ms; inyectable para probar la ventana de 24 h. */
  clock?: () => number;
  /** Plantilla aprobada que se envía si la ventana de 24 h ya cerró. */
  outsideWindowTemplate?: WhatsAppTemplate;
}

export class WhatsAppChannel implements ChannelAdapter {
  readonly name = "whatsapp" as const;
  readonly capabilities = WHATSAPP_CAPABILITIES;
  private readonly accessToken: string;
  private readonly appSecret: string;
  private readonly verifyToken: string;
  private readonly phoneNumberId: string;
  private readonly fetchFn: FetchLike;
  private readonly graphBase: string;
  private readonly apiVersion: string;
  private readonly clock: () => number;
  private readonly template: WhatsAppTemplate | undefined;

  constructor(opts: WhatsAppChannelOptions) {
    if (!opts.accessToken) throw new Error("WHATSAPP_ACCESS_TOKEN falta");
    if (!PHONE_RE.test(opts.phoneNumberId ?? "")) {
      throw new Error("WHATSAPP_PHONE_NUMBER_ID falta o no es numérico");
    }
    this.accessToken = opts.accessToken;
    this.appSecret = assertSecret(opts.appSecret, "WHATSAPP_APP_SECRET");
    this.verifyToken = assertSecret(opts.verifyToken, "WHATSAPP_VERIFY_TOKEN");
    this.phoneNumberId = opts.phoneNumberId;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.graphBase = (opts.graphBase ?? WA_GRAPH_BASE).replace(/\/+$/, "");
    this.apiVersion = opts.apiVersion ?? WA_API_VERSION;
    this.clock = opts.clock ?? Date.now;
    this.template = opts.outsideWindowTemplate;
  }

  /** GET de verificación: Meta manda `hub.mode`, `hub.verify_token` y `hub.challenge`. */
  subscribe(query: Record<string, string | undefined>): WebhookResponse {
    const token = query["hub.verify_token"];
    const challenge = query["hub.challenge"];
    if (
      query["hub.mode"] === "subscribe" &&
      typeof token === "string" &&
      safeEqual(token, this.verifyToken) &&
      typeof challenge === "string" &&
      /^[\w-]{1,256}$/.test(challenge)
    ) {
      // Texto plano: Meta compara el cuerpo con el challenge que envió.
      return { status: 200, body: challenge };
    }
    return { status: 403, body: { error: "verificación rechazada" } };
  }

  /** `X-Hub-Signature-256: sha256=<hex>` = HMAC-SHA256(app secret, cuerpo crudo). */
  verify(req: WebhookRequest, _nowSec: number): VerifyResult {
    const header = req.headers[WA_SIGNATURE_HEADER];
    if (!header) return { ok: false, reason: "falta x-hub-signature-256" };
    if (!header.startsWith("sha256=")) return { ok: false, reason: "firma sin prefijo sha256=" };
    const expected = signWhatsAppBody(this.appSecret, req.rawBody);
    if (!safeEqual(header.toLowerCase(), expected)) {
      return { ok: false, reason: "firma no coincide" };
    }
    return { ok: true };
  }

  parse(rawBody: string): InboundMessage[] {
    return parseWhatsAppPayload(JSON.parse(rawBody));
  }

  /**
   * Envía cada parte como un mensaje. Fuera de la ventana de 24 h solo se puede mandar
   * una plantilla aprobada: si no hay, lanza (no hay forma legal de enviar texto libre).
   */
  async send(msg: OutboundMessage): Promise<void> {
    const ctx = msg.replyContext ?? {};
    const to = ctx.to ?? msg.conversationId.replace(/^whatsapp:/, "");
    if (!PHONE_RE.test(to)) throw new PermanentError("WhatsApp: destinatario inválido");
    const fromId =
      ctx.phone_number_id && PHONE_RE.test(ctx.phone_number_id)
        ? ctx.phone_number_id
        : this.phoneNumberId;
    const url = `${this.graphBase}/${this.apiVersion}/${fromId}/messages`;

    if (!this.insideWindow(ctx.user_ts)) {
      if (!this.template) {
        throw new PermanentError(
          "WhatsApp: ventana de 24 h cerrada y sin outsideWindowTemplate; " +
            "fuera de la ventana solo se pueden enviar plantillas aprobadas",
        );
      }
      await this.post(url, to, templateBody(this.template));
      return;
    }
    // Si falla una parte, el gateway reintenta el mensaje entero: las partes previas
    // pueden repetirse. Cloud API no ofrece clave de idempotencia en el envío.
    for (const p of msg.parts) await this.post(url, to, partToBody(p));
  }

  /** Sin `user_ts` no se sabe cuándo habló el usuario: se trata como ventana cerrada. */
  private insideWindow(userTs: string | undefined): boolean {
    if (!userTs || !/^\d{1,12}$/.test(userTs)) return false;
    return this.clock() - Number(userTs) * 1000 <= WA_WINDOW_MS;
  }

  private async post(url: string, to: string, body: WhatsAppPayloadBody): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          ...body,
        }),
      });
    } catch (err) {
      throw new Error(`WhatsApp: error de red: ${this.redact(String(err))}`);
    }
    const text = await res.text().catch(() => "");
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    const apiError =
      typeof json === "object" && json !== null && "error" in json
        ? (json as { error: unknown }).error
        : undefined;
    if (!res.ok || apiError !== undefined) {
      const e = (typeof apiError === "object" && apiError !== null ? apiError : {}) as {
        code?: unknown;
        message?: unknown;
      };
      const code =
        typeof e.code === "number" || typeof e.code === "string" ? `, código ${e.code}` : "";
      const detail = typeof e.message === "string" ? `: ${e.message}` : "";
      throw new Error(this.redact(`WhatsApp: envío falló (HTTP ${res.status}${code})${detail}`));
    }
  }

  /** El token nunca sale en un error, aunque la API o la red lo devuelvan. */
  private redact(text: string): string {
    return text.split(this.accessToken).join("[redactado]").slice(0, 500);
  }
}

/** Firma un cuerpo como lo hace Meta. Lo usan las pruebas, el simulador y la demo. */
export function signWhatsAppBody(appSecret: string, rawBody: string): string {
  return `sha256=${hmacSha256Hex(appSecret, rawBody)}`;
}

const ENV_KEYS = [
  "WHATSAPP_ACCESS_TOKEN",
  "WHATSAPP_APP_SECRET",
  "WHATSAPP_VERIFY_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID",
] as const;

/**
 * Crea el adaptador desde variables de entorno. `undefined` si no hay ninguna
 * (canal apagado); lanza si hay algunas y faltan otras (config a medias).
 */
export function whatsappFromEnv(
  env: Record<string, string | undefined>,
  fetchFn?: FetchLike,
): WhatsAppChannel | undefined {
  const missing = ENV_KEYS.filter((k) => !env[k]);
  if (missing.length === ENV_KEYS.length) return undefined;
  if (missing.length > 0) {
    throw new Error(`WhatsApp a medio configurar: faltan ${missing.join(", ")}`);
  }
  return new WhatsAppChannel({
    accessToken: env.WHATSAPP_ACCESS_TOKEN as string,
    appSecret: env.WHATSAPP_APP_SECRET as string,
    verifyToken: env.WHATSAPP_VERIFY_TOKEN as string,
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID as string,
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });
}

/** Ids falsos de la cuenta de prueba que usan el helper y los fixtures. */
export const WA_FAKE_PHONE_NUMBER_ID = "100000000000001";
export const WA_FAKE_DISPLAY_NUMBER = "51900000000";
export const WA_FAKE_WABA_ID = "200000000000002";

/**
 * Arma un webhook de texto realista y firmado, como lo enviaría Meta.
 * Para pruebas, simulador y demo: nunca toca la red.
 */
export function makeWhatsAppRequest(
  input: { eventId: string; userId: string; text: string; nowSec: number },
  appSecret: string,
): WebhookRequest {
  const payload = {
    object: WA_OBJECT,
    entry: [
      {
        id: WA_FAKE_WABA_ID,
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: WA_FAKE_DISPLAY_NUMBER,
                phone_number_id: WA_FAKE_PHONE_NUMBER_ID,
              },
              contacts: [{ profile: { name: "Usuario de prueba" }, wa_id: input.userId }],
              messages: [
                {
                  from: input.userId,
                  id: input.eventId,
                  timestamp: String(input.nowSec),
                  type: "text",
                  text: { body: input.text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const rawBody = JSON.stringify(payload);
  return {
    rawBody,
    headers: {
      "content-type": "application/json",
      [WA_SIGNATURE_HEADER]: signWhatsAppBody(appSecret, rawBody),
    },
  };
}
