import type { KeyObject } from "node:crypto";
import {
  type Capabilities,
  type ChannelAdapter,
  contactIdFor,
  type FetchLike,
  type InboundMessage,
  type OutboundMessage,
  type Part,
  PermanentError,
  partsToText,
  type VerifyResult,
  type WebhookRequest,
  type WebhookResponse,
} from "@bot-gateway/core";
import { publicKeyFromHex, verifyDiscordSignature } from "./ed25519.ts";
import {
  isInteractionToken,
  isSnowflake,
  type ParsedInteraction,
  parseInteraction,
  ResponseType,
} from "./payload.ts";

export const DISCORD_API_BASE = "https://discord.com/api/v10";
/** Vida del token de interacción: los follow-ups y ediciones valen 15 min. */
export const DISCORD_TOKEN_TTL_MS = 15 * 60_000;
export const DISCORD_MAX_TEXT = 2_000;
/** Una action row admite 5 botones. */
export const DISCORD_MAX_BUTTONS = 5;
const DISCORD_MAX_LABEL = 80;

export const DISCORD_CAPABILITIES: Capabilities = {
  maxButtons: DISCORD_MAX_BUTTONS,
  image: true,
  audio: false,
  location: false,
  maxTextLength: DISCORD_MAX_TEXT,
};

/** Claves de `replyContext` que escribe `parse` y lee `send`. */
export const REPLY_CONTEXT_KEYS = {
  applicationId: "application_id",
  token: "interaction_token",
  at: "interaction_at",
  kind: "interaction_kind",
} as const;

export interface DiscordChannelOptions {
  /** Clave pública de la app (hex, 32 bytes), del portal de desarrolladores. */
  publicKey: string;
  applicationId: string;
  fetch?: FetchLike;
  /** Por defecto `https://discord.com/api/v10`. */
  apiBase?: string;
  /** Reloj en ms; inyectable para pruebas. */
  clock?: () => number;
  /** Tolerancia del timestamp firmado, en segundos. Por defecto 300. */
  toleranceSec?: number;
}

/** Cuerpo de un mensaje de webhook de Discord (edición o follow-up). */
interface DiscordMessageBody {
  content?: string;
  components?: unknown[];
  embeds?: unknown[];
  allowed_mentions: { parse: string[] };
}

/** Error de la API de Discord. Nunca incluye la URL: lleva el token de la interacción. */
export class DiscordApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Segundos, solo en 429. */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "DiscordApiError";
  }
}

/** El token de 15 min venció: reintentar no sirve. */
export class DiscordTokenExpiredError extends PermanentError {
  constructor(message: string) {
    super(message);
    this.name = "DiscordTokenExpiredError";
  }
}

/**
 * Adaptador de Discord por interacciones HTTP (no usa el gateway WebSocket).
 *
 * Flujo: Discord exige respuesta inicial en menos de 3 s. El gateway verifica,
 * encola y responde con `ackBody` (`{type: 5}` en comandos: "pensando…";
 * `{type: 6}` en botones). El worker llama al agente y `send` publica la
 * respuesta con el token de la interacción, que vale 15 min.
 */
export class DiscordChannel implements ChannelAdapter {
  readonly name = "discord" as const;
  readonly capabilities = DISCORD_CAPABILITIES;
  readonly applicationId: string;
  private readonly publicKey: KeyObject;
  private readonly fetchFn: FetchLike;
  private readonly apiBase: string;
  private readonly clock: () => number;
  private readonly toleranceSec: number;
  /**
   * Mensajes ya publicados por respuesta (`idempotencyKey`), para que un reintento
   * tras un fallo parcial no duplique follow-ups. Solo en memoria: tras reiniciar
   * el proceso, un reintento puede repetir trozos ya enviados.
   */
  private readonly progress = new Map<string, { sent: number; at: number }>();

  constructor(opts: DiscordChannelOptions) {
    this.publicKey = publicKeyFromHex(opts.publicKey);
    if (!isSnowflake(opts.applicationId)) {
      throw new Error("DISCORD_APPLICATION_ID inválido: se espera un snowflake numérico.");
    }
    this.applicationId = opts.applicationId;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.apiBase = (opts.apiBase ?? DISCORD_API_BASE).replace(/\/+$/, "");
    this.clock = opts.clock ?? Date.now;
    this.toleranceSec = opts.toleranceSec ?? 300;
  }

  verify(req: WebhookRequest, nowSec: number): VerifyResult {
    return verifyDiscordSignature({
      publicKey: this.publicKey,
      req,
      nowSec,
      toleranceSec: this.toleranceSec,
    });
  }

  /** PING → PONG. Autocompletado → lista vacía (no se ofrece; responder evita el error en el cliente). */
  control(rawBody: string): WebhookResponse | undefined {
    const it = this.parseOwn(rawBody);
    if (it.kind === "ping") return { status: 200, body: { type: ResponseType.PONG } };
    if (it.kind === "autocomplete") {
      return {
        status: 200,
        body: { type: ResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT, data: { choices: [] } },
      };
    }
    return undefined;
  }

  parse(rawBody: string): InboundMessage[] {
    const it = this.parseOwn(rawBody);
    if (it.kind !== "command" && it.kind !== "component") return [];
    const at = new Date(this.clock()).toISOString();
    const parts: Part[] =
      it.kind === "command"
        ? [{ type: "text", text: it.text }]
        : [{ type: "button_reply", id: it.customId, label: it.label }];
    return [
      {
        id: it.id,
        channel: "discord",
        contactId: contactIdFor("discord", it.user.id),
        conversationId:
          it.dm || it.channelId === undefined
            ? `discord:dm:${it.user.id}`
            : // Canal de servidor: una conversación por usuario (memoria, handoff y gasto aislados).
              `discord:${it.channelId}:${it.user.id}`,
        receivedAt: at,
        parts,
        replyContext: {
          [REPLY_CONTEXT_KEYS.applicationId]: it.applicationId,
          [REPLY_CONTEXT_KEYS.token]: it.token,
          // Hora de recepción: el token nace al crearse la interacción, segundos antes.
          [REPLY_CONTEXT_KEYS.at]: at,
          [REPLY_CONTEXT_KEYS.kind]: it.kind,
        },
      },
    ];
  }

  /**
   * Acuse diferido: comando → `{type: 5}` (el usuario ve "pensando…");
   * botón → `{type: 6}` (sin estado de carga). Lista vacía (tipo no soportado)
   * → mensaje efímero, para que el usuario no vea "la interacción falló".
   */
  ackBody(messages: InboundMessage[]): Record<string, unknown> {
    const first = messages[0];
    if (!first) {
      return {
        type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: { content: "Este tipo de interacción no está soportado.", flags: 64 },
      };
    }
    return first.parts.some((p) => p.type === "button_reply")
      ? { type: ResponseType.DEFERRED_UPDATE_MESSAGE }
      : { type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE };
  }

  /**
   * Publica la respuesta. En comandos, el primer mensaje edita la respuesta
   * diferida (`PATCH …/messages/@original`) y el resto va por follow-up
   * (`POST …/webhooks/{app}/{token}`). En botones todo va por follow-up: editar
   * `@original` reemplazaría el mensaje que tenía el botón (la respuesta anterior).
   *
   * Con el token vencido (más de 15 min) lanza `DiscordTokenExpiredError` sin
   * llamar a la API. El gateway reintenta todo error y marca el trabajo `dead`
   * al agotar los intentos; aquí cada reintento falla rápido y sin red.
   */
  async send(msg: OutboundMessage): Promise<void> {
    const ctx = msg.replyContext ?? {};
    const appId = ctx[REPLY_CONTEXT_KEYS.applicationId];
    const token = ctx[REPLY_CONTEXT_KEYS.token];
    const atIso = ctx[REPLY_CONTEXT_KEYS.at];
    if (!isSnowflake(appId) || !isInteractionToken(token) || !atIso) {
      throw new Error("respuesta de Discord sin replyContext válido (application_id, token, hora)");
    }
    if (appId !== this.applicationId) {
      throw new Error("application_id del replyContext no coincide con el de este adaptador");
    }
    const at = Date.parse(atIso);
    if (Number.isNaN(at)) throw new Error("interaction_at inválido en replyContext");
    const now = this.clock();
    this.pruneProgress(now);
    if (now - at > DISCORD_TOKEN_TTL_MS) {
      throw new DiscordTokenExpiredError(
        `token de interacción de Discord vencido (${Math.round((now - at) / 60_000)} min > 15 min): ` +
          "no se puede responder; reintentar no sirve",
      );
    }

    const bodies = toDiscordMessages(msg.parts);
    if (bodies.length === 0) throw new Error("respuesta de Discord sin contenido");
    const editOriginal = ctx[REPLY_CONTEXT_KEYS.kind] !== "component";
    const done = this.progress.get(msg.idempotencyKey)?.sent ?? 0;
    const hook = `${this.apiBase}/webhooks/${appId}/${token}`;

    for (let i = done; i < bodies.length; i++) {
      const patch = editOriginal && i === 0;
      const op = patch ? "PATCH @original" : "POST follow-up";
      await this.call(
        patch ? `${hook}/messages/@original` : hook,
        patch ? "PATCH" : "POST",
        bodies[i],
        op,
        token,
      );
      this.progress.set(msg.idempotencyKey, { sent: i + 1, at });
    }
    this.progress.delete(msg.idempotencyKey);
  }

  private async call(
    url: string,
    method: "PATCH" | "POST",
    body: DiscordMessageBody | undefined,
    op: string,
    token: string,
  ): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(`fallo de red al llamar a Discord (${op}): ${redact(String(err), token)}`);
    }
    if (res.ok) return;
    if (res.status === 429) {
      const retryAfter = await readRetryAfter(res);
      throw new DiscordApiError(
        `Discord limitó la tasa (429) en ${op}; retry_after=${retryAfter ?? "?"} s`,
        429,
        retryAfter,
      );
    }
    throw new DiscordApiError(`Discord respondió ${res.status} en ${op}`, res.status);
  }

  /** Parsea y exige que la interacción sea de esta aplicación. */
  private parseOwn(rawBody: string): ParsedInteraction {
    const it = parseInteraction(JSON.parse(rawBody));
    if (it.applicationId !== this.applicationId) {
      throw new Error("interacción de Discord inválida: application_id ajeno");
    }
    return it;
  }

  private pruneProgress(now: number): void {
    for (const [key, entry] of this.progress) {
      if (now - entry.at > DISCORD_TOKEN_TTL_MS) this.progress.delete(key);
    }
  }
}

/** Un mensaje de Discord por parte. Lo no soportado ya llega degradado a texto. */
export function toDiscordMessages(parts: Part[]): DiscordMessageBody[] {
  // Sin menciones: el texto lo escribe un LLM y no debe poder hacer @everyone.
  const noMentions = { parse: [] as string[] };
  return parts.flatMap((p): DiscordMessageBody[] => {
    switch (p.type) {
      case "text":
        return p.text.trim() === ""
          ? []
          : [{ content: clip(p.text, DISCORD_MAX_TEXT), allowed_mentions: noMentions }];
      case "buttons":
        return [
          {
            content: clip(p.text, DISCORD_MAX_TEXT),
            components: [
              {
                type: 1,
                components: p.options.slice(0, DISCORD_MAX_BUTTONS).map((o) => ({
                  type: 2,
                  style: 1,
                  label: clip(o.label, DISCORD_MAX_LABEL),
                  custom_id: o.id.slice(0, 100),
                })),
              },
            ],
            allowed_mentions: noMentions,
          },
        ];
      case "image":
        return [
          {
            embeds: [
              {
                image: { url: p.url },
                ...(p.caption ? { description: clip(p.caption, 4_096) } : {}),
              },
            ],
            allowed_mentions: noMentions,
          },
        ];
      default: {
        const text = partsToText([p]);
        return text === ""
          ? []
          : [{ content: clip(text, DISCORD_MAX_TEXT), allowed_mentions: noMentions }];
      }
    }
  });
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function redact(text: string, token: string): string {
  return text.split(token).join("[token]");
}

async function readRetryAfter(res: Response): Promise<number | undefined> {
  try {
    const data = (await res.json()) as { retry_after?: unknown };
    if (typeof data.retry_after === "number") return data.retry_after;
  } catch {
    // Cuerpo no JSON: se usa la cabecera.
  }
  const header = Number(res.headers.get("retry-after"));
  return Number.isFinite(header) && header > 0 ? header : undefined;
}

/**
 * Crea el adaptador desde variables de entorno. Devuelve `undefined` si el canal
 * no está configurado (faltan ambas) y lanza si la configuración está a medias.
 */
export function discordFromEnv(
  env: Record<string, string | undefined>,
  fetchFn?: FetchLike,
): DiscordChannel | undefined {
  const publicKey = env.DISCORD_PUBLIC_KEY?.trim() || undefined;
  const applicationId = env.DISCORD_APPLICATION_ID?.trim() || undefined;
  if (!publicKey && !applicationId) return undefined;
  if (!publicKey || !applicationId) {
    throw new Error(
      "Discord a medio configurar: se requieren DISCORD_PUBLIC_KEY y DISCORD_APPLICATION_ID.",
    );
  }
  return new DiscordChannel({ publicKey, applicationId, ...(fetchFn ? { fetch: fetchFn } : {}) });
}
