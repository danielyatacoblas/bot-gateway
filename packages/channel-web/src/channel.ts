import { randomUUID } from "node:crypto";
import {
  assertSecret,
  type Capabilities,
  type ChannelAdapter,
  contactIdFor,
  hmacSha256Hex,
  type InboundMessage,
  type OutboundMessage,
  safeEqual,
  type VerifyResult,
  type WebhookRequest,
} from "@bot-gateway/core";
import { WebHub } from "./hub.ts";

export const WEB_SESSION_ID_HEADER = "x-session-id";
export const WEB_SESSION_TOKEN_HEADER = "x-session-token";
export const WEB_MAX_TEXT = 2_000;
/** Vida por defecto de un token de sesión: corta, porque viaja en la query del SSE. */
export const WEB_DEFAULT_SESSION_TTL_SEC = 15 * 60;

export const WEB_CAPABILITIES: Capabilities = {
  maxButtons: 4,
  image: true,
  audio: false,
  location: false,
  maxTextLength: WEB_MAX_TEXT,
};

/** Cuerpo de `POST /web/messages`. */
export interface WebMessageBody {
  /** Debe coincidir con la cabecera `x-session-id` (se comprueba en `verify`). */
  session_id: string;
  /** Id del mensaje generado en el navegador; único dentro de la sesión. */
  id: string;
  text: string;
}

export interface WebSession {
  sessionId: string;
  token: string;
  /** Segundos Unix. */
  expiresAt: number;
}

export interface WebChannelOptions {
  /** Secreto HMAC del servidor para firmar sesiones (mín. 32 caracteres). Nunca va al navegador. */
  sessionSecret: string;
  /** Orígenes exactos permitidos (`https://ejemplo.com`). No se acepta `*`. */
  allowedOrigins: string[];
  sessionTtlSec?: number;
  /** Reloj en ms (igual que el del gateway). */
  clock?: () => number;
  hub?: WebHub;
}

/**
 * Canal web. El navegador no puede guardar secretos, así que no firma cuerpos:
 * pide una sesión de corta vida (`issueSession`) desde un origen de la lista
 * blanca y luego manda `x-session-id` + `x-session-token`, un HMAC del servidor
 * sobre `sessionId.exp`. Las respuestas salen por SSE a través del `WebHub`.
 */
export class WebChannel implements ChannelAdapter {
  readonly name = "web" as const;
  readonly capabilities = WEB_CAPABILITIES;
  readonly hub: WebHub;
  readonly sessionTtlSec: number;
  private readonly secret: string;
  private readonly origins: ReadonlySet<string>;
  private readonly clock: () => number;

  constructor(opts: WebChannelOptions) {
    this.secret = assertSecret(opts.sessionSecret, "WEB_SESSION_SECRET");
    this.origins = new Set(opts.allowedOrigins.map(normalizeOrigin));
    if (this.origins.size === 0) throw new Error("WEB_ALLOWED_ORIGINS no puede estar vacío");
    this.sessionTtlSec = opts.sessionTtlSec ?? WEB_DEFAULT_SESSION_TTL_SEC;
    if (!Number.isInteger(this.sessionTtlSec) || this.sessionTtlSec <= 0) {
      throw new Error("sessionTtlSec debe ser un entero positivo");
    }
    this.clock = opts.clock ?? Date.now;
    this.hub = opts.hub ?? new WebHub();
  }

  /** Comparación exacta contra la lista blanca. */
  isAllowedOrigin(origin: string | undefined): origin is string {
    return typeof origin === "string" && this.origins.has(origin);
  }

  /** Emite una sesión nueva, solo para un origen permitido. */
  issueSession(origin: string | undefined): WebSession | undefined {
    if (!this.isAllowedOrigin(origin)) return undefined;
    const sessionId = randomUUID();
    const expiresAt = Math.floor(this.clock() / 1000) + this.sessionTtlSec;
    return { sessionId, token: this.tokenFor(sessionId, expiresAt), expiresAt };
  }

  /** Verifica un token de sesión: formato, firma (tiempo constante) y vencimiento. */
  verifySession(
    sessionId: string | undefined,
    token: string | undefined,
    nowSec = Math.floor(this.clock() / 1000),
  ): VerifyResult {
    if (!sessionId || !token) return { ok: false, reason: "faltan credenciales de sesión" };
    if (!isSessionId(sessionId)) return { ok: false, reason: "session_id inválido" };
    const m = /^(\d{1,12})\.[0-9a-f]{64}$/.exec(token);
    if (!m) return { ok: false, reason: "token mal formado" };
    const exp = Number(m[1]);
    if (!safeEqual(token, this.tokenFor(sessionId, exp))) {
      return { ok: false, reason: "token no coincide" };
    }
    if (nowSec >= exp) return { ok: false, reason: "sesión vencida" };
    return { ok: true };
  }

  /** Milisegundos que le quedan a un token ya verificado (según el reloj del canal). */
  sessionRemainingMs(token: string): number {
    return Number(token.split(".")[0]) * 1000 - this.clock();
  }

  verify(req: WebhookRequest, nowSec: number): VerifyResult {
    if (!this.isAllowedOrigin(req.headers.origin)) {
      return { ok: false, reason: "origen no permitido" };
    }
    const sessionId = req.headers[WEB_SESSION_ID_HEADER];
    const session = this.verifySession(sessionId, req.headers[WEB_SESSION_TOKEN_HEADER], nowSec);
    if (!session.ok) return session;
    // El session_id del cuerpo debe ser el de la cabecera ya verificada: así `parse`
    // (que solo ve el cuerpo) no necesita estado compartido entre peticiones.
    if (bodySessionId(req.rawBody) !== sessionId) {
      return { ok: false, reason: "session_id del cuerpo no coincide con la cabecera" };
    }
    return { ok: true };
  }

  parse(rawBody: string): InboundMessage[] {
    const body = parseWebBody(JSON.parse(rawBody));
    return [
      {
        // Prefijo de sesión: dos navegadores pueden generar el mismo id de mensaje.
        id: `${body.session_id}:${body.id}`,
        channel: "web",
        contactId: contactIdFor("web", body.session_id),
        conversationId: `web:${body.session_id}`,
        receivedAt: new Date(this.clock()).toISOString(),
        parts: [{ type: "text", text: body.text }],
      },
    ];
  }

  async send(msg: OutboundMessage): Promise<void> {
    this.hub.publish(msg.conversationId, { id: msg.idempotencyKey, parts: msg.parts });
  }

  private tokenFor(sessionId: string, exp: number): string {
    return `${exp}.${hmacSha256Hex(this.secret, `${sessionId}.${exp}`)}`;
  }
}

/** Valida el cuerpo a mano: entrada externa, nunca confiar en ella. */
export function parseWebBody(data: unknown): WebMessageBody {
  const fail = (why: string): never => {
    throw new Error(`cuerpo web inválido: ${why}`);
  };
  if (typeof data !== "object" || data === null || Array.isArray(data)) return fail("no es objeto");
  const { session_id, id, text } = data as Record<string, unknown>;
  if (typeof session_id !== "string" || !isSessionId(session_id)) return fail("session_id");
  if (typeof id !== "string" || !/^[\w.-]{1,64}$/.test(id)) return fail("id");
  if (typeof text !== "string") return fail("text");
  const clean = text.trim();
  if (clean.length === 0 || clean.length > WEB_MAX_TEXT) {
    return fail(`text debe tener entre 1 y ${WEB_MAX_TEXT} caracteres`);
  }
  return { session_id, id, text: clean };
}

/**
 * Crea el adaptador desde variables de entorno. `undefined` si no hay ninguna
 * (canal apagado); lanza si hay una sola (config a medias).
 */
export function webFromEnv(
  env: Record<string, string | undefined>,
  opts: Pick<WebChannelOptions, "clock" | "hub" | "sessionTtlSec"> = {},
): WebChannel | undefined {
  const secret = env.WEB_SESSION_SECRET;
  const origins = env.WEB_ALLOWED_ORIGINS;
  if (!secret && !origins) return undefined;
  if (!secret || !origins) {
    throw new Error(
      `Canal web a medio configurar: falta ${secret ? "WEB_ALLOWED_ORIGINS" : "WEB_SESSION_SECRET"}`,
    );
  }
  return new WebChannel({
    ...opts,
    sessionSecret: secret,
    allowedOrigins: origins
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean),
  });
}

/** Acepta solo orígenes exactos `esquema://host[:puerto]`, sin ruta ni comodín. */
function normalizeOrigin(raw: string): string {
  const value = raw.trim();
  if (value === "*" || value.includes("*")) {
    throw new Error("WEB_ALLOWED_ORIGINS no admite comodines: lista orígenes exactos");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`origen inválido: ${value}`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== value) {
    throw new Error(`origen inválido (usa esquema://host[:puerto] sin barra final): ${value}`);
  }
  return value;
}

function isSessionId(v: string): boolean {
  return /^[0-9a-f-]{36}$/.test(v);
}

function bodySessionId(rawBody: string): string | undefined {
  try {
    const data: unknown = JSON.parse(rawBody);
    if (typeof data === "object" && data !== null && !Array.isArray(data)) {
      const sid = (data as Record<string, unknown>).session_id;
      return typeof sid === "string" ? sid : undefined;
    }
  } catch {
    // cuerpo no JSON: no hay session_id
  }
  return undefined;
}
