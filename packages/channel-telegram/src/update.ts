import { contactIdFor, type InboundMessage, type Part } from "@bot-gateway/core";
import { isObject } from "./api.ts";

/** Largo máximo de texto y de caption que se acepta al entrar (límite de la Bot API). */
export const TELEGRAM_MAX_TEXT = 4_096;
/** `callback_data` de un botón inline: 1 a 64 bytes. */
export const TELEGRAM_MAX_CALLBACK_DATA_BYTES = 64;

/** Subconjunto del `Update` de la Bot API que el adaptador entiende. */
export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: string;
}

export interface TgUpdate {
  update_id: number;
  message?: unknown;
  edited_message?: unknown;
  callback_query?: unknown;
}

type Fail = (why: string) => never;

/**
 * Traduce un `Update` de la Bot API a mensajes normalizados. Valida la forma a mano
 * (entrada externa, nunca confiar en ella) y lanza si es inválida.
 * Devuelve `[]` para lo que se ignora: `edited_message`, mensajes de bots, tipos no
 * soportados (stickers, encuestas, `channel_post`, `my_chat_member`...).
 * `nowMs` fecha los `callback_query`, que no traen `date` propio.
 */
export function parseTelegramUpdate(data: unknown, nowMs: number): InboundMessage[] {
  const fail: Fail = (why) => {
    throw new Error(`update de Telegram inválido: ${why}`);
  };
  if (!isObject(data)) return fail("no es objeto");
  const updateId = data.update_id;
  if (!isInt(updateId) || updateId < 0) return fail("update_id");
  const id = String(updateId);
  if (data.message !== undefined) return fromMessage(id, data.message, fail);
  if (data.callback_query !== undefined) return fromCallback(id, data.callback_query, nowMs, fail);
  return [];
}

function fromMessage(id: string, m: unknown, fail: Fail): InboundMessage[] {
  if (!isObject(m)) return fail("message");
  const chat = readChat(m.chat, "message.chat", fail);
  if (!isInt(m.date) || m.date < 0) return fail("message.date");
  // Sin `from`: publicaciones de canal reenviadas a un grupo. No hay usuario a quien responder.
  if (m.from === undefined) return [];
  const from = readUser(m.from, "message.from", fail);
  if (from.is_bot) return [];

  const parts: Part[] = [];
  if (m.text !== undefined)
    parts.push({ type: "text", text: readText(m.text, "message.text", fail) });

  const caption =
    m.caption === undefined ? undefined : readText(m.caption, "message.caption", fail);

  if (m.photo !== undefined) {
    const photo = largestPhoto(m.photo, fail);
    parts.push({
      type: "image",
      url: `tg-file:${photo}`,
      mime: "image/jpeg",
      ...(caption ? { caption } : {}),
    });
  }
  if (m.location !== undefined) {
    const loc = m.location;
    if (!isObject(loc) || !isCoord(loc.latitude, 90) || !isCoord(loc.longitude, 180)) {
      return fail("message.location");
    }
    parts.push({ type: "location", lat: loc.latitude as number, lng: loc.longitude as number });
  }
  for (const key of ["voice", "audio"] as const) {
    const media = m[key];
    if (media === undefined) continue;
    if (!isObject(media) || !isFileId(media.file_id)) return fail(`message.${key}`);
    const mime =
      typeof media.mime_type === "string" && /^audio\/[\w.+-]{1,64}$/.test(media.mime_type)
        ? media.mime_type
        : key === "voice"
          ? "audio/ogg"
          : "audio/mpeg";
    parts.push({ type: "audio", url: `tg-file:${media.file_id}`, mime });
    // El caption del audio no tiene campo propio en Part: va como texto.
    if (caption) parts.push({ type: "text", text: caption });
  }
  if (parts.length === 0) return [];

  return [
    {
      id,
      channel: "telegram",
      contactId: contactIdFor("telegram", from.id),
      conversationId: conversationFor(chat.id, from.id),
      receivedAt: new Date(m.date * 1000).toISOString(),
      parts,
      replyContext: { chat_id: String(chat.id) },
    },
  ];
}

function fromCallback(id: string, q: unknown, nowMs: number, fail: Fail): InboundMessage[] {
  if (!isObject(q)) return fail("callback_query");
  if (typeof q.id !== "string" || !/^[\w-]{1,128}$/.test(q.id)) return fail("callback_query.id");
  const from = readUser(q.from, "callback_query.from", fail);
  if (from.is_bot) return [];
  // Sin `data`: botón de juego (`game_short_name`), no soportado.
  if (q.data === undefined) return [];
  const data = q.data;
  if (
    typeof data !== "string" ||
    data.length === 0 ||
    Buffer.byteLength(data, "utf8") > TELEGRAM_MAX_CALLBACK_DATA_BYTES
  ) {
    return fail("callback_query.data");
  }
  // Sin `message`: botón de un mensaje en modo inline. No hay chat donde responder.
  if (q.message === undefined) return [];
  if (!isObject(q.message)) return fail("callback_query.message");
  const chat = readChat(q.message.chat, "callback_query.message.chat", fail);
  const label = buttonLabel(q.message.reply_markup, data) ?? data;

  return [
    {
      id,
      channel: "telegram",
      contactId: contactIdFor("telegram", from.id),
      conversationId: conversationFor(chat.id, from.id),
      receivedAt: new Date(nowMs).toISOString(),
      parts: [{ type: "button_reply", id: data, label }],
      replyContext: { chat_id: String(chat.id), callback_query_id: q.id },
    },
  ];
}

/** Texto del botón pulsado, si el mensaje original trae su teclado inline. */
function buttonLabel(markup: unknown, data: string): string | undefined {
  if (!isObject(markup) || !Array.isArray(markup.inline_keyboard)) return undefined;
  for (const row of markup.inline_keyboard) {
    if (!Array.isArray(row)) continue;
    for (const b of row) {
      if (isObject(b) && b.callback_data === data && typeof b.text === "string" && b.text) {
        return b.text.slice(0, 256);
      }
    }
  }
  return undefined;
}

/** `file_id` de la foto más grande (Telegram manda varias resoluciones). */
function largestPhoto(photo: unknown, fail: Fail): string {
  if (!Array.isArray(photo) || photo.length === 0 || photo.length > 20) {
    return fail("message.photo");
  }
  let best: { fileId: string; area: number } | undefined;
  for (const p of photo) {
    if (!isObject(p) || !isFileId(p.file_id) || !isInt(p.width) || !isInt(p.height)) {
      return fail("message.photo[]");
    }
    const area = p.width * p.height;
    if (!best || area >= best.area) best = { fileId: p.file_id, area };
  }
  return (best as { fileId: string }).fileId;
}

function readUser(u: unknown, path: string, fail: Fail): TgUser {
  if (!isObject(u) || !isInt(u.id) || u.id <= 0 || typeof u.is_bot !== "boolean") {
    return fail(path);
  }
  return { id: u.id, is_bot: u.is_bot };
}

function readChat(c: unknown, path: string, fail: Fail): TgChat {
  if (!isObject(c) || !isInt(c.id) || c.id === 0 || typeof c.type !== "string") {
    return fail(path);
  }
  return { id: c.id, type: c.type };
}

function readText(v: unknown, path: string, fail: Fail): string {
  if (typeof v !== "string" || v.length > TELEGRAM_MAX_TEXT) return fail(path);
  return v;
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

function isCoord(v: unknown, max: number): boolean {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max;
}

function isFileId(v: unknown): v is string {
  return typeof v === "string" && /^[\w-]{1,512}$/.test(v);
}

/**
 * Chat privado: una conversación por chat. Grupo: una por usuario dentro del grupo,
 * para que la memoria, el handoff y el tope de gasto de uno no afecten a los demás.
 * La respuesta sigue yendo al grupo (`replyContext.chat_id`).
 */
export function conversationFor(chatId: number | string, fromId: number | string): string {
  return String(chatId) === String(fromId) ? `telegram:${chatId}` : `telegram:${chatId}:${fromId}`;
}
