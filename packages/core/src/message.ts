/**
 * Modelo común de mensajes. Todo canal se traduce a estos tipos al entrar
 * y desde ellos al salir. See docs/architecture.md.
 */

export const CHANNELS = ["whatsapp", "telegram", "discord", "slack", "web", "sim"] as const;
export type Channel = (typeof CHANNELS)[number];

export type Part =
  | { type: "text"; text: string }
  | { type: "image"; url: string; mime: string; caption?: string }
  | { type: "audio"; url: string; mime: string; transcript?: string }
  | { type: "location"; lat: number; lng: number; label?: string }
  | { type: "buttons"; text: string; options: { id: string; label: string }[] }
  | { type: "button_reply"; id: string; label: string };

export interface InboundMessage {
  /** Id estable del canal. Junto con `channel` es la clave de idempotencia. */
  id: string;
  channel: Channel;
  /** `canal:id_del_usuario`, estable entre conversaciones. */
  contactId: string;
  conversationId: string;
  /** ISO 8601. */
  receivedAt: string;
  parts: Part[];
  /**
   * Datos que el adaptador necesita para responder y no caben en los ids
   * (Slack: `channel` y `thread_ts`; Discord: `application_id` y token de la interacción).
   * El gateway lo copia tal cual a la respuesta. Puede contener tokens de corta vida.
   */
  replyContext?: Record<string, string>;
  /** Payload original. Solo en modo debug: puede tener datos personales. */
  raw?: unknown;
}

export interface OutboundMessage {
  channel: Channel;
  conversationId: string;
  replyTo?: string;
  replyContext?: Record<string, string>;
  /** El adaptador degrada lo que el canal no soporte. */
  parts: Part[];
  idempotencyKey: string;
}

/** Clave de idempotencia de un evento entrante. */
export function inboundKey(msg: Pick<InboundMessage, "channel" | "id">): string {
  return `${msg.channel}:${msg.id}`;
}

export function contactIdFor(channel: Channel, userId: string | number): string {
  return `${channel}:${userId}`;
}

/** Texto plano de un mensaje, para memoria y para el agente. */
export function partsToText(parts: Part[]): string {
  return parts.map(partToText).join("\n").trim();
}

function partToText(p: Part): string {
  switch (p.type) {
    case "text":
      return p.text;
    case "image":
      return p.caption ? `[imagen] ${p.caption}` : "[imagen]";
    case "audio":
      return p.transcript ? `[audio] ${p.transcript}` : "[audio]";
    case "location":
      return `[ubicación] ${p.label ?? `${p.lat},${p.lng}`}`;
    case "buttons":
      return `${p.text}\n${p.options.map((o) => `- ${o.label}`).join("\n")}`;
    case "button_reply":
      return p.label;
  }
}
