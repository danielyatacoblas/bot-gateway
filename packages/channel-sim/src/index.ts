import {
  assertSecret,
  type Capabilities,
  type ChannelAdapter,
  contactIdFor,
  type InboundMessage,
  type OutboundMessage,
  type Part,
  signV1,
  type VerifyResult,
  verifyV1,
  type WebhookRequest,
} from "@bot-gateway/core";

/**
 * Payload del canal simulador. Imita la forma de un webhook real (lote de
 * actualizaciones con id propio), para que el gateway trate al simulador igual
 * que a Telegram o WhatsApp.
 */
export interface SimUpdate {
  update_id: string;
  /** Segundos Unix. */
  date: number;
  user: { id: string; name?: string };
  /** Por defecto, chat privado: igual al id del usuario. */
  chat_id?: string;
  text?: string;
  button_reply?: { id: string; label: string };
}

export interface SimPayload {
  updates: SimUpdate[];
}

export const SIM_SIGNATURE_HEADER = "x-sim-signature";
export const SIM_TIMESTAMP_HEADER = "x-sim-timestamp";
export const SIM_MAX_UPDATES = 100;
export const SIM_MAX_TEXT = 4_096;

export const SIM_CAPABILITIES: Capabilities = {
  maxButtons: 3,
  image: true,
  audio: false,
  location: true,
  maxTextLength: SIM_MAX_TEXT,
};

/** Firma un cuerpo para el canal sim. Lo usan el simulador y las pruebas. */
export function signSimRequest(
  secret: string,
  rawBody: string,
  timestampSec: number,
): Record<string, string> {
  return {
    "content-type": "application/json",
    [SIM_TIMESTAMP_HEADER]: String(timestampSec),
    [SIM_SIGNATURE_HEADER]: signV1(secret, timestampSec, rawBody),
  };
}

export interface SimChannelOptions {
  /** Secreto HMAC compartido con el simulador (mín. 32 caracteres). */
  secret: string;
  /** Se llama con cada respuesta enviada (la CLI la imprime). */
  onSend?: (msg: OutboundMessage) => void | Promise<void>;
  toleranceSec?: number;
}

export class SimChannel implements ChannelAdapter {
  readonly name = "sim" as const;
  readonly capabilities = SIM_CAPABILITIES;
  /** Respuestas enviadas, por conversación. */
  readonly sent = new Map<string, OutboundMessage[]>();
  private readonly secret: string;
  private readonly onSend: SimChannelOptions["onSend"];
  private readonly toleranceSec: number;

  constructor(opts: SimChannelOptions) {
    this.secret = assertSecret(opts.secret, "SIM_WEBHOOK_SECRET");
    this.onSend = opts.onSend;
    this.toleranceSec = opts.toleranceSec ?? 300;
  }

  verify(req: WebhookRequest, nowSec: number): VerifyResult {
    return verifyV1({
      secret: this.secret,
      rawBody: req.rawBody,
      signature: req.headers[SIM_SIGNATURE_HEADER],
      timestamp: req.headers[SIM_TIMESTAMP_HEADER],
      now: nowSec,
      toleranceSec: this.toleranceSec,
    });
  }

  parse(rawBody: string): InboundMessage[] {
    const payload = parseSimPayload(JSON.parse(rawBody));
    return payload.updates.map((u) => {
      const parts: Part[] = [];
      if (u.text) parts.push({ type: "text", text: u.text });
      if (u.button_reply) parts.push({ type: "button_reply", ...u.button_reply });
      return {
        id: u.update_id,
        channel: "sim",
        contactId: contactIdFor("sim", u.user.id),
        conversationId: `sim:${u.chat_id ?? u.user.id}`,
        receivedAt: new Date(u.date * 1000).toISOString(),
        parts,
      };
    });
  }

  async send(msg: OutboundMessage): Promise<void> {
    const list = this.sent.get(msg.conversationId) ?? [];
    list.push(msg);
    this.sent.set(msg.conversationId, list);
    await this.onSend?.(msg);
  }
}

/** Valida la forma del payload a mano: entrada externa, nunca confiar en ella. */
export function parseSimPayload(data: unknown): SimPayload {
  const fail = (why: string): never => {
    throw new Error(`payload sim inválido: ${why}`);
  };
  if (!isObject(data) || !Array.isArray(data.updates)) return fail("falta updates[]");
  if (data.updates.length === 0 || data.updates.length > SIM_MAX_UPDATES) {
    return fail(`updates debe tener entre 1 y ${SIM_MAX_UPDATES}`);
  }
  const updates = data.updates.map((u, i): SimUpdate => {
    if (!isObject(u)) return fail(`updates[${i}] no es objeto`);
    const { update_id, date, user, chat_id, text, button_reply } = u;
    if (!isId(update_id)) fail(`updates[${i}].update_id`);
    if (typeof date !== "number" || !Number.isFinite(date)) fail(`updates[${i}].date`);
    if (!isObject(user) || !isId(user.id)) fail(`updates[${i}].user.id`);
    if (chat_id !== undefined && !isId(chat_id)) fail(`updates[${i}].chat_id`);
    if (text !== undefined && (typeof text !== "string" || text.length > SIM_MAX_TEXT)) {
      fail(`updates[${i}].text`);
    }
    if (
      button_reply !== undefined &&
      !(isObject(button_reply) && isId(button_reply.id) && typeof button_reply.label === "string")
    ) {
      fail(`updates[${i}].button_reply`);
    }
    if (text === undefined && button_reply === undefined) fail(`updates[${i}] sin contenido`);
    const userObj = user as { id: string; name?: unknown };
    return {
      update_id: update_id as string,
      date: date as number,
      user: {
        id: userObj.id,
        ...(typeof userObj.name === "string" ? { name: userObj.name } : {}),
      },
      ...(chat_id !== undefined ? { chat_id: chat_id as string } : {}),
      ...(text !== undefined ? { text: text as string } : {}),
      ...(button_reply !== undefined
        ? { button_reply: button_reply as { id: string; label: string } }
        : {}),
    };
  });
  return { updates };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isId(v: unknown): v is string {
  return typeof v === "string" && /^[\w:.-]{1,128}$/.test(v);
}
