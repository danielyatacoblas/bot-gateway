import {
  assertSecret,
  type Capabilities,
  type ChannelAdapter,
  type FetchLike,
  type InboundMessage,
  type OutboundMessage,
  type Part,
  safeEqual,
  type VerifyResult,
  type WebhookRequest,
} from "@bot-gateway/core";
import { TelegramApi } from "./api.ts";
import {
  parseTelegramUpdate,
  TELEGRAM_MAX_CALLBACK_DATA_BYTES,
  TELEGRAM_MAX_TEXT,
} from "./update.ts";

/** Cabecera que Telegram añade a cada webhook con el `secret_token` de `setWebhook`. */
export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** Límite propio: Telegram admite más, pero un teclado largo se lee mal en el móvil. */
export const TELEGRAM_MAX_BUTTONS = 8;
/** Caption de `sendPhoto` (usuarios sin Premium). Lo que sobre va en un mensaje aparte. */
export const TELEGRAM_MAX_CAPTION = 1_024;

export const TELEGRAM_CAPABILITIES: Capabilities = {
  maxButtons: TELEGRAM_MAX_BUTTONS,
  image: true,
  audio: false,
  location: true,
  maxTextLength: TELEGRAM_MAX_TEXT,
};

/**
 * Valida el `secret_token` del webhook. Telegram admite 1-256 caracteres `A-Za-z0-9_-`;
 * el gateway exige además el mínimo común de secretos (`assertSecret`).
 */
export function assertTelegramSecret(secret: string | undefined): string {
  const s = assertSecret(secret, "TELEGRAM_WEBHOOK_SECRET");
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(s)) {
    throw new Error(
      "TELEGRAM_WEBHOOK_SECRET inválido: Telegram solo admite A-Z, a-z, 0-9, _ y -, hasta 256 caracteres",
    );
  }
  return s;
}

export interface TelegramChannelOptions {
  /** Token de BotFather. Nunca se registra ni aparece en errores. */
  botToken: string;
  /** `secret_token` registrado con `setWebhook` (mín. 32 caracteres). */
  secretToken: string;
  fetch?: FetchLike;
  /** Por defecto `https://api.telegram.org`. Útil para un servidor Bot API propio o un doble. */
  apiBase?: string;
  /** Reloj en ms; fecha los `callback_query`, que no traen `date`. */
  clock?: () => number;
}

export class TelegramChannel implements ChannelAdapter {
  readonly name = "telegram" as const;
  readonly capabilities = TELEGRAM_CAPABILITIES;
  readonly #api: TelegramApi;
  readonly #secret: string;
  readonly #clock: () => number;

  constructor(opts: TelegramChannelOptions) {
    this.#secret = assertTelegramSecret(opts.secretToken);
    this.#api = new TelegramApi(opts);
    this.#clock = opts.clock ?? Date.now;
  }

  /** Telegram no firma el cuerpo: manda el secreto tal cual en una cabecera. */
  verify(req: WebhookRequest): VerifyResult {
    const got = req.headers[TELEGRAM_SECRET_HEADER];
    if (!got) return { ok: false, reason: "falta la cabecera de secret token" };
    if (!safeEqual(got, this.#secret)) return { ok: false, reason: "secret token no coincide" };
    return { ok: true };
  }

  /** Un webhook de Telegram trae un solo `Update`. */
  parse(rawBody: string): InboundMessage[] {
    return this.parseUpdate(JSON.parse(rawBody));
  }

  /** Igual que `parse`, con el `Update` ya decodificado (lo usa el long polling). */
  parseUpdate(update: unknown): InboundMessage[] {
    return parseTelegramUpdate(update, this.#clock());
  }

  /**
   * Envía las partes en orden, una llamada por parte. Si una falla, lanza y el gateway
   * reintenta el mensaje entero: las partes ya enviadas pueden repetirse.
   */
  async send(msg: OutboundMessage): Promise<void> {
    if (msg.channel !== "telegram") throw new Error(`mensaje de canal ${msg.channel}`);
    const chatId = chatIdOf(msg);
    const callbackId = msg.replyContext?.callback_query_id;
    if (callbackId) {
      // Quita el reloj del botón. Es cosmético y caduca a los pocos minutos:
      // si falla no se reintenta el mensaje (lo repetiría entero).
      await this.#api
        .call("answerCallbackQuery", { callback_query_id: callbackId })
        .catch(() => {});
    }
    for (const part of msg.parts) await this.#sendPart(chatId, part);
  }

  async #sendPart(chat_id: number, p: Part): Promise<void> {
    switch (p.type) {
      case "text":
        return this.#text(chat_id, p.text);
      case "buttons": {
        const inline_keyboard = p.options.map((o) => {
          const bytes = Buffer.byteLength(o.id, "utf8");
          if (bytes === 0 || bytes > TELEGRAM_MAX_CALLBACK_DATA_BYTES) {
            throw new Error(
              `id de botón inválido para Telegram: callback_data admite 1-${TELEGRAM_MAX_CALLBACK_DATA_BYTES} bytes`,
            );
          }
          return [{ text: o.label, callback_data: o.id }];
        });
        await this.#api.call("sendMessage", {
          chat_id,
          text: p.text.trim() ? p.text : "Elige una opción:",
          reply_markup: { inline_keyboard },
        });
        return;
      }
      case "image": {
        const photo = p.url.startsWith("tg-file:") ? p.url.slice("tg-file:".length) : p.url;
        const fits = p.caption !== undefined && p.caption.length <= TELEGRAM_MAX_CAPTION;
        await this.#api.call("sendPhoto", {
          chat_id,
          photo,
          ...(fits ? { caption: p.caption } : {}),
        });
        if (p.caption && !fits) await this.#text(chat_id, p.caption);
        return;
      }
      case "location":
        if (p.label) await this.#text(chat_id, p.label);
        await this.#api.call("sendLocation", { chat_id, latitude: p.lat, longitude: p.lng });
        return;
      // `degrade` ya convierte el audio a texto (capabilities.audio = false); esto es defensa.
      case "audio":
        return this.#text(chat_id, p.transcript ?? `Audio: ${p.url}`);
      case "button_reply":
        return this.#text(chat_id, p.label);
    }
  }

  async #text(chat_id: number, text: string): Promise<void> {
    // Telegram rechaza textos vacíos; `degrade` ya partió los largos.
    if (!text.trim()) return;
    await this.#api.call("sendMessage", { chat_id, text });
  }
}

/** `chat_id` del contexto de respuesta, o del `conversationId` (`telegram:<chat_id>`). */
function chatIdOf(msg: OutboundMessage): number {
  const raw = msg.replyContext?.chat_id ?? /^telegram:(-?\d+)$/.exec(msg.conversationId)?.[1];
  if (!raw || !/^-?\d{1,16}$/.test(raw)) throw new Error("no hay chat_id de Telegram válido");
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id === 0) throw new Error("chat_id de Telegram fuera de rango");
  return id;
}

/**
 * Canal desde variables de entorno. `undefined` si no hay ninguna (canal apagado);
 * lanza si hay solo una, para no arrancar a medias.
 */
export function telegramFromEnv(
  env: Record<string, string | undefined>,
  fetch?: FetchLike,
): TelegramChannel | undefined {
  const botToken = env.TELEGRAM_BOT_TOKEN;
  const secretToken = env.TELEGRAM_WEBHOOK_SECRET;
  if (!botToken && !secretToken) return undefined;
  if (!botToken) throw new Error("Telegram a medias: falta TELEGRAM_BOT_TOKEN");
  if (!secretToken) throw new Error("Telegram a medias: falta TELEGRAM_WEBHOOK_SECRET");
  return new TelegramChannel({ botToken, secretToken, ...(fetch ? { fetch } : {}) });
}

export interface TelegramRequestInput {
  /** Se usa como `update_id`. Si no es numérico, se deriva un entero estable (mismo id, mismo update). */
  eventId: string;
  userId: string;
  text: string;
  /** Segundos Unix. */
  nowSec: number;
  /** Por defecto, chat privado (igual al usuario). Negativo = grupo. */
  chatId?: string;
}

/**
 * Arma un webhook de Telegram realista (un `Update` con `message` de texto) y la
 * cabecera de secreto. Para pruebas, el simulador y demos sin bot real.
 */
export function makeTelegramRequest(
  input: TelegramRequestInput,
  secretToken: string,
): WebhookRequest {
  const updateId = toTelegramInt(input.eventId);
  const userId = toTelegramInt(input.userId);
  const chatId = input.chatId === undefined ? userId : toTelegramInt(input.chatId);
  const chat =
    chatId === userId
      ? { id: chatId, first_name: "Usuario", type: "private" }
      : { id: chatId, title: "Grupo de prueba", type: chatId < 0 ? "supergroup" : "group" };
  const update = {
    update_id: updateId,
    message: {
      message_id: updateId % 2_147_483_647 || 1,
      from: { id: userId, is_bot: false, first_name: "Usuario", language_code: "es" },
      chat,
      date: input.nowSec,
      text: input.text,
    },
  };
  return {
    rawBody: JSON.stringify(update),
    headers: { "content-type": "application/json", [TELEGRAM_SECRET_HEADER]: secretToken },
  };
}

/** Entero de Telegram desde un id de texto: numérico tal cual; si no, FNV-1a de 32 bits (> 0). */
function toTelegramInt(value: string): number {
  if (/^-?\d{1,15}$/.test(value) && Number(value) !== 0) return Number(value);
  let h = 0x811c9dc5;
  for (const ch of value) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h || 1;
}
