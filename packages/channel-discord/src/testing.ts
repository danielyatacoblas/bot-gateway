import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import type { WebhookRequest } from "@bot-gateway/core";
import { DISCORD_SIGNATURE_HEADER, DISCORD_TIMESTAMP_HEADER, publicKeyToHex } from "./ed25519.ts";
import { isSnowflake } from "./payload.ts";

/** Id de aplicación ficticio para pruebas y demo. */
export const DISCORD_TEST_APPLICATION_ID = "100000000000000001";

/** Par de claves Ed25519 de prueba. Nunca usar con una app real. */
export function generateTestKeyPair(): { privateKey: KeyObject; publicKeyHex: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKeyHex: publicKeyToHex(publicKey) };
}

/** Firma un cuerpo como lo hace Discord: Ed25519 sobre `${timestamp}${cuerpo}`. */
export function signDiscordBody(
  rawBody: string,
  timestampSec: number,
  privateKey: KeyObject,
): Record<string, string> {
  const signature = sign(null, Buffer.from(`${timestampSec}${rawBody}`, "utf8"), privateKey);
  return {
    "content-type": "application/json",
    [DISCORD_SIGNATURE_HEADER]: signature.toString("hex"),
    [DISCORD_TIMESTAMP_HEADER]: String(timestampSec),
  };
}

/**
 * Interacción de comando `/preguntar texto:<...>` realista y firmada. `eventId`,
 * `userId` y `channelId` deben ser snowflakes (solo dígitos), como en Discord.
 * Sin `channelId`, simula un mensaje directo.
 */
export function makeDiscordRequest(
  input: {
    eventId: string;
    userId: string;
    text: string;
    nowSec: number;
    channelId?: string;
    applicationId?: string;
  },
  privateKey: KeyObject,
): WebhookRequest {
  const applicationId = input.applicationId ?? DISCORD_TEST_APPLICATION_ID;
  for (const [name, value] of [
    ["eventId", input.eventId],
    ["userId", input.userId],
    ["applicationId", applicationId],
    ["channelId", input.channelId ?? "0"],
  ] as const) {
    if (!isSnowflake(value)) throw new Error(`makeDiscordRequest: ${name} debe ser un snowflake`);
  }
  const user = { id: input.userId, username: `usuario${input.userId.slice(-4)}`, bot: false };
  const interaction = {
    id: input.eventId,
    application_id: applicationId,
    type: 2,
    token: `tok_${input.eventId}.prueba`,
    version: 1,
    locale: "es-ES",
    ...(input.channelId
      ? {
          guild_id: "200000000000000001",
          channel_id: input.channelId,
          member: { user, roles: [], nick: null },
          context: 0,
        }
      : { channel_id: "300000000000000001", user, context: 1 }),
    data: {
      id: "400000000000000001",
      name: "preguntar",
      type: 1,
      options: [{ name: "texto", type: 3, value: input.text }],
    },
  };
  const rawBody = JSON.stringify(interaction);
  return { rawBody, headers: signDiscordBody(rawBody, input.nowSec, privateKey) };
}
