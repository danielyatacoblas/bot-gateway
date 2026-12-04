import { contactIdFor, type InboundMessage, type Part } from "@bot-gateway/core";

/**
 * Webhook de WhatsApp Cloud API (campo `messages`). Solo se tipa lo que se usa;
 * el resto del payload se ignora. Forma documentada en
 * developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples.
 */
export const WA_OBJECT = "whatsapp_business_account";
/** Meta puede mandar lotes de hasta 1.000 actualizaciones por request. */
export const WA_MAX_MESSAGES = 1_000;
export const WA_MAX_TEXT = 4_096;

const WAMID_RE = /^[\w.:=+/-]{1,256}$/;
const PHONE_RE = /^\d{5,20}$/;
const TS_RE = /^\d{1,12}$/;
const REPLY_ID_RE = /^[\s\S]{1,256}$/;

/** Error de forma del payload. El gateway lo convierte en 400. */
export class WhatsAppPayloadError extends Error {
  constructor(why: string) {
    super(`payload whatsapp inválido: ${why}`);
    this.name = "WhatsAppPayloadError";
  }
}

const fail = (why: string): never => {
  throw new WhatsAppPayloadError(why);
};

/**
 * Valida el payload a mano (entrada externa) y lo traduce a mensajes normalizados.
 * Ignora `statuses`, campos distintos de `messages` y tipos de mensaje no soportados.
 */
export function parseWhatsAppPayload(data: unknown): InboundMessage[] {
  if (!isObject(data)) return fail("el cuerpo no es un objeto");
  if (data.object !== WA_OBJECT) return fail(`object debe ser "${WA_OBJECT}"`);
  if (!Array.isArray(data.entry) || data.entry.length === 0) return fail("falta entry[]");

  const out: InboundMessage[] = [];
  let seen = 0;
  for (const [i, entry] of data.entry.entries()) {
    if (!isObject(entry) || !Array.isArray(entry.changes)) return fail(`entry[${i}].changes`);
    for (const [j, change] of entry.changes.entries()) {
      const at = `entry[${i}].changes[${j}]`;
      if (!isObject(change) || !isObject(change.value)) return fail(`${at}.value`);
      // Otros campos suscritos (account_update, templates, etc.) no traen mensajes.
      if (change.field !== undefined && change.field !== "messages") continue;
      const value = change.value;
      if (value.messages === undefined) continue; // solo statuses u otros eventos
      if (!Array.isArray(value.messages)) return fail(`${at}.value.messages`);
      seen += value.messages.length;
      if (seen > WA_MAX_MESSAGES) return fail(`más de ${WA_MAX_MESSAGES} mensajes en un lote`);
      const meta = value.metadata;
      if (!isObject(meta) || !isString(meta.phone_number_id, PHONE_RE)) {
        return fail(`${at}.value.metadata.phone_number_id`);
      }
      const phoneNumberId = meta.phone_number_id;
      for (const [k, m] of value.messages.entries()) {
        const msg = toInbound(m, phoneNumberId, `${at}.value.messages[${k}]`);
        if (msg) out.push(msg);
      }
    }
  }
  return out;
}

function toInbound(m: unknown, phoneNumberId: string, at: string): InboundMessage | undefined {
  if (!isObject(m)) return fail(`${at} no es objeto`);
  const { id, from, timestamp, type } = m;
  if (!isString(id, WAMID_RE)) fail(`${at}.id`);
  if (!isString(from, PHONE_RE)) fail(`${at}.from`);
  if (!isString(timestamp, TS_RE)) fail(`${at}.timestamp`);
  if (typeof type !== "string") fail(`${at}.type`);

  const parts = toParts(m, type as string, at);
  if (!parts) return undefined; // tipo no soportado: se ignora sin error

  const user = from as string;
  const ts = timestamp as string;
  return {
    id: id as string,
    channel: "whatsapp",
    contactId: contactIdFor("whatsapp", user),
    conversationId: `whatsapp:${user}`,
    receivedAt: new Date(Number(ts) * 1000).toISOString(),
    parts,
    replyContext: { to: user, user_ts: ts, phone_number_id: phoneNumberId },
  };
}

function toParts(m: Record<string, unknown>, type: string, at: string): Part[] | undefined {
  switch (type) {
    case "text": {
      const t = m.text;
      if (!isObject(t) || typeof t.body !== "string" || t.body.length > WA_MAX_TEXT) {
        return fail(`${at}.text.body`);
      }
      return [{ type: "text", text: t.body }];
    }
    case "interactive": {
      const it = m.interactive;
      if (!isObject(it)) return fail(`${at}.interactive`);
      const reply =
        it.type === "button_reply"
          ? it.button_reply
          : it.type === "list_reply"
            ? it.list_reply
            : undefined;
      if (reply === undefined) return undefined; // nfm_reply y otros: no soportados
      if (!isObject(reply) || !isString(reply.id, REPLY_ID_RE) || typeof reply.title !== "string") {
        return fail(`${at}.interactive.${it.type}`);
      }
      return [{ type: "button_reply", id: reply.id as string, label: reply.title }];
    }
    case "button": {
      // Respuesta rápida a un botón de plantilla.
      const b = m.button;
      if (!isObject(b) || !isString(b.payload, REPLY_ID_RE) || typeof b.text !== "string") {
        return fail(`${at}.button`);
      }
      return [{ type: "button_reply", id: b.payload as string, label: b.text }];
    }
    case "image": {
      const media = parseMedia(m.image, `${at}.image`);
      return [
        {
          type: "image",
          url: `wa-media:${media.id}`,
          mime: media.mime,
          ...(media.caption !== undefined ? { caption: media.caption } : {}),
        },
      ];
    }
    case "audio": {
      const media = parseMedia(m.audio, `${at}.audio`);
      return [{ type: "audio", url: `wa-media:${media.id}`, mime: media.mime }];
    }
    case "location": {
      const l = m.location;
      if (!isObject(l) || !isCoord(l.latitude, 90) || !isCoord(l.longitude, 180)) {
        return fail(`${at}.location`);
      }
      const label = typeof l.name === "string" && l.name ? l.name : l.address;
      return [
        {
          type: "location",
          lat: l.latitude as number,
          lng: l.longitude as number,
          ...(typeof label === "string" && label ? { label } : {}),
        },
      ];
    }
    default:
      // sticker, video, document, reaction, contacts, system, unsupported...
      return undefined;
  }
}

function parseMedia(v: unknown, at: string): { id: string; mime: string; caption?: string } {
  if (!isObject(v) || !isString(v.id, /^[\w.-]{1,128}$/) || typeof v.mime_type !== "string") {
    return fail(at);
  }
  if (v.caption !== undefined && typeof v.caption !== "string") return fail(`${at}.caption`);
  return {
    id: v.id as string,
    // "audio/ogg; codecs=opus" -> se conserva tal cual: es el mime que da Meta.
    mime: v.mime_type,
    ...(typeof v.caption === "string" ? { caption: v.caption } : {}),
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isString(v: unknown, re: RegExp): v is string {
  return typeof v === "string" && re.test(v);
}

function isCoord(v: unknown, max: number): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max;
}
