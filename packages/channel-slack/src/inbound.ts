import { contactIdFor, type InboundMessage, type Part } from "@bot-gateway/core";

/** Largo máximo aceptado de un texto entrante (límite de mensaje de Slack). */
export const SLACK_MAX_TEXT_IN = 40_000;
/** Largo máximo del `value` de un botón en Block Kit. */
const SLACK_MAX_BUTTON_VALUE = 2_000;

const fail = (why: string): never => {
  throw new Error(`payload slack inválido: ${why}`);
};

/**
 * Decodifica el cuerpo crudo ya verificado:
 * - Events API: JSON.
 * - Interacciones (`block_actions`): form-encoded `payload=<json>`. La firma v0
 *   se calcula sobre ese cuerpo form-encoded crudo, no sobre el JSON interno.
 */
export function decodeSlackBody(rawBody: string): Record<string, unknown> {
  const trimmed = rawBody.trimStart();
  let data: unknown;
  try {
    if (trimmed.startsWith("{")) data = JSON.parse(trimmed);
    else {
      const payload = new URLSearchParams(rawBody).get("payload");
      if (payload === null) return fail("cuerpo sin JSON ni payload=");
      data = JSON.parse(payload);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("payload slack inválido")) throw err;
    return fail("JSON mal formado");
  }
  if (!isObject(data)) return fail("no es un objeto");
  return data;
}

/**
 * Traduce un payload de Slack (ya decodificado) a mensajes normalizados.
 * Devuelve `[]` para lo que se ignora a propósito: mensajes de bots (incluida la
 * respuesta del propio bot, evita bucles), cualquier `subtype` (`message_changed`,
 * `message_deleted`, `bot_message`...), eventos y tipos no soportados.
 * Lanza si la forma no es la documentada.
 */
export function parseSlackPayload(data: unknown): InboundMessage[] {
  if (!isObject(data) || typeof data.type !== "string") return fail("falta type");
  switch (data.type) {
    case "event_callback":
      return parseEventCallback(data);
    case "block_actions":
      return parseBlockActions(data);
    default:
      // url_verification se responde en `control`; el resto no se soporta.
      return [];
  }
}

function parseEventCallback(d: Record<string, unknown>): InboundMessage[] {
  const { event_id, team_id, event, event_time } = d;
  if (!isEventId(event_id)) return fail("event_id");
  if (!isSlackId(team_id)) return fail("team_id");
  if (!isObject(event) || typeof event.type !== "string") return fail("event.type");
  if (event.type !== "message" && event.type !== "app_mention") return [];
  // Mensajes de bots (incluido este) y subtipos (editados, borrados, uniones...) no se responden.
  if (event.subtype !== undefined || event.bot_id !== undefined) return [];

  const { user, channel, text, ts, thread_ts } = event;
  if (!isSlackId(user)) return fail("event.user");
  if (!isSlackId(channel)) return fail("event.channel");
  if (!isTs(ts)) return fail("event.ts");
  if (thread_ts !== undefined && !isTs(thread_ts)) return fail("event.thread_ts");
  if (typeof text !== "string" || text.length > SLACK_MAX_TEXT_IN) return fail("event.text");

  // En app_mention el texto empieza con la mención al bot (`<@U0BOT> hola`): se quita.
  const body = event.type === "app_mention" ? text.replace(/^\s*<@[A-Z0-9]+>\s*/, "") : text;
  if (body.trim() === "") return [];

  const thread = thread_ts ?? ts;
  const sentAt =
    typeof event_time === "number" && Number.isFinite(event_time) ? event_time : Number(ts);
  return [
    {
      id: event_id,
      channel: "slack",
      contactId: contactIdFor("slack", `${team_id}:${user}`),
      conversationId: `slack:${channel}:${thread}`,
      receivedAt: new Date(sentAt * 1000).toISOString(),
      parts: [{ type: "text", text: body }],
      replyContext: { channel, thread_ts: thread },
    },
  ];
}

/**
 * Clic en un botón (payload de interacción). Slack no manda `event_id` aquí; la
 * clave es el `action_ts` del clic, único por acción. Solo se aceptan botones en
 * mensajes; acciones en modales u otros contenedores se ignoran.
 */
function parseBlockActions(d: Record<string, unknown>): InboundMessage[] {
  const { user, team, channel, container, message, actions } = d;
  if (!isObject(user) || !isSlackId(user.id)) return fail("user.id");
  const teamId = isObject(team) && isSlackId(team.id) ? team.id : user.team_id;
  if (!isSlackId(teamId)) return fail("team.id");
  if (!Array.isArray(actions) || actions.length === 0) return fail("actions[]");
  if (!isObject(channel) || !isSlackId(channel.id)) return [];

  const cont = isObject(container) ? container : {};
  const msg = isObject(message) ? message : {};
  const messageTs = cont.message_ts ?? msg.ts;
  if (!isTs(messageTs)) return fail("container.message_ts");
  const thread = cont.thread_ts ?? msg.thread_ts ?? messageTs;
  if (!isTs(thread)) return fail("thread_ts");

  const parts: Part[] = [];
  let actionTs: string | undefined;
  for (const [i, a] of actions.entries()) {
    if (!isObject(a)) return fail(`actions[${i}]`);
    if (a.type !== "button") continue;
    const { action_id, value, text, action_ts } = a;
    if (typeof action_id !== "string" || action_id.length === 0 || action_id.length > 255) {
      return fail(`actions[${i}].action_id`);
    }
    if (
      value !== undefined &&
      (typeof value !== "string" || value.length > SLACK_MAX_BUTTON_VALUE)
    ) {
      return fail(`actions[${i}].value`);
    }
    if (!isTs(action_ts)) return fail(`actions[${i}].action_ts`);
    actionTs ??= action_ts;
    const id = (value as string | undefined) ?? action_id;
    const label = isObject(text) && typeof text.text === "string" ? text.text : id;
    parts.push({ type: "button_reply", id, label });
  }
  if (parts.length === 0 || actionTs === undefined) return [];

  return [
    {
      id: `ba:${channel.id}:${actionTs}`,
      channel: "slack",
      contactId: contactIdFor("slack", `${teamId}:${user.id}`),
      conversationId: `slack:${channel.id}:${thread}`,
      receivedAt: new Date(Number(actionTs) * 1000).toISOString(),
      parts,
      replyContext: { channel: channel.id, thread_ts: thread },
    },
  ];
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Ids de Slack: `T…`, `U…`, `C…`, `D…`, `G…` (mayúsculas y dígitos). */
function isSlackId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(v);
}

function isEventId(v: unknown): v is string {
  return typeof v === "string" && /^[\w-]{1,128}$/.test(v);
}

/** Timestamps de mensaje de Slack: `1355517523.000005`. */
export function isTs(v: unknown): v is string {
  return typeof v === "string" && /^\d{1,12}\.\d{1,9}$/.test(v);
}
