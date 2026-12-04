/**
 * Forma de las interacciones de Discord que usa este adaptador, y su validación
 * a mano: es entrada externa, nunca confiar en ella aunque la firma sea válida.
 * Referencia: https://docs.discord.com/developers/interactions/receiving-and-responding
 */

export const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
  MODAL_SUBMIT: 5,
} as const;

export const ResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
} as const;

/** Tipos de opción de comando que importan aquí. */
const OPTION_SUB_COMMAND = 1;
const OPTION_SUB_COMMAND_GROUP = 2;
const OPTION_STRING = 3;

/** Largo máximo de una opción string en Discord. */
export const DISCORD_MAX_OPTION_TEXT = 6_000;

export interface DiscordUser {
  id: string;
  username?: string;
}

/** Interacción ya validada, reducida a lo que el adaptador usa. */
export type ParsedInteraction =
  | { kind: "ping"; id: string; applicationId: string }
  | { kind: "autocomplete"; id: string; applicationId: string }
  | { kind: "ignored"; id: string; applicationId: string; type: number }
  | {
      kind: "command";
      id: string;
      applicationId: string;
      token: string;
      user: DiscordUser;
      /** `undefined` en mensajes directos. */
      channelId: string | undefined;
      dm: boolean;
      text: string;
    }
  | {
      kind: "component";
      id: string;
      applicationId: string;
      token: string;
      user: DiscordUser;
      channelId: string | undefined;
      dm: boolean;
      customId: string;
      label: string;
    };

const SNOWFLAKE = /^\d{1,20}$/;
/** Los tokens de interacción son base64url con puntos; se limitan para poder ir en una URL. */
const TOKEN = /^[A-Za-z0-9._-]{1,500}$/;

export function isSnowflake(v: unknown): v is string {
  return typeof v === "string" && SNOWFLAKE.test(v);
}

export function isInteractionToken(v: unknown): v is string {
  return typeof v === "string" && TOKEN.test(v);
}

export function parseInteraction(data: unknown): ParsedInteraction {
  const fail = (why: string): never => {
    throw new Error(`interacción de Discord inválida: ${why}`);
  };
  if (!isObject(data)) return fail("no es objeto");
  const { id, application_id, type, token } = data;
  if (!isSnowflake(id)) return fail("id");
  if (!isSnowflake(application_id)) return fail("application_id");
  if (typeof type !== "number" || !Number.isInteger(type)) return fail("type");

  if (type === InteractionType.PING) return { kind: "ping", id, applicationId: application_id };
  if (type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
    return { kind: "autocomplete", id, applicationId: application_id };
  }
  if (type !== InteractionType.APPLICATION_COMMAND && type !== InteractionType.MESSAGE_COMPONENT) {
    return { kind: "ignored", id, applicationId: application_id, type };
  }

  if (!isInteractionToken(token)) return fail("token");
  // En servidores llega `member.user`; en mensajes directos, `user`.
  const member = data.member;
  const rawUser = isObject(member) ? member.user : data.user;
  if (!isObject(rawUser) || !isSnowflake(rawUser.id)) return fail("usuario");
  const user: DiscordUser = {
    id: rawUser.id,
    ...(typeof rawUser.username === "string" ? { username: rawUser.username } : {}),
  };
  const dm = !isObject(member);
  const channelObj = data.channel;
  const channelId =
    data.channel_id ?? (isObject(channelObj) ? (channelObj.id as unknown) : undefined);
  if (channelId !== undefined && !isSnowflake(channelId)) return fail("channel_id");
  if (!dm && channelId === undefined) return fail("falta channel_id en interacción de servidor");
  const payloadData = data.data;
  if (!isObject(payloadData)) return fail("data");
  const base = { id, applicationId: application_id, token, user, channelId, dm };

  if (type === InteractionType.APPLICATION_COMMAND) {
    const name = payloadData.name;
    if (typeof name !== "string" || !/^[\w-]{1,32}$/u.test(name)) return fail("data.name");
    const text = firstStringOption(payloadData.options, 0) ?? `/${name}`;
    if (text.length > DISCORD_MAX_OPTION_TEXT) return fail("texto demasiado largo");
    return { kind: "command", ...base, text };
  }

  const customId = payloadData.custom_id;
  if (typeof customId !== "string" || customId.length === 0 || customId.length > 100) {
    return fail("data.custom_id");
  }
  const values = payloadData.values;
  const selected =
    Array.isArray(values) && values.every((v) => typeof v === "string") && values.length > 0
      ? (values as string[]).join(", ")
      : undefined;
  const label = findComponentLabel(data.message, customId, 0) ?? selected ?? customId;
  return { kind: "component", ...base, customId, label };
}

/** Primera opción string, bajando por subcomandos. */
function firstStringOption(options: unknown, depth: number): string | undefined {
  if (!Array.isArray(options) || depth > 3) return undefined;
  for (const opt of options) {
    if (!isObject(opt)) continue;
    if (opt.type === OPTION_STRING && typeof opt.value === "string" && opt.value.trim() !== "") {
      return opt.value;
    }
    if (opt.type === OPTION_SUB_COMMAND || opt.type === OPTION_SUB_COMMAND_GROUP) {
      const nested = firstStringOption(opt.options, depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

/** Busca la etiqueta del botón pulsado en los componentes del mensaje original. */
function findComponentLabel(node: unknown, customId: string, depth: number): string | undefined {
  if (depth > 6) return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findComponentLabel(child, customId, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isObject(node)) return undefined;
  if (node.custom_id === customId && typeof node.label === "string" && node.label !== "") {
    return node.label;
  }
  return findComponentLabel(node.components, customId, depth + 1);
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
