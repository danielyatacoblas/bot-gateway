import { createPublicKey, type KeyObject, verify } from "node:crypto";
import type { VerifyResult, WebhookRequest } from "@bot-gateway/core";

export const DISCORD_SIGNATURE_HEADER = "x-signature-ed25519";
export const DISCORD_TIMESTAMP_HEADER = "x-signature-timestamp";

/**
 * Prefijo DER de una clave pública Ed25519 en formato SPKI. Discord entrega la
 * clave pública como 32 bytes en hex; `node:crypto` la acepta envuelta en SPKI.
 */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const HEX_32_BYTES = /^[0-9a-fA-F]{64}$/;
const HEX_64_BYTES = /^[0-9a-fA-F]{128}$/;

/** Convierte la clave pública hex de Discord (32 bytes) en `KeyObject`. Lanza si no es válida. */
export function publicKeyFromHex(hex: string, name = "DISCORD_PUBLIC_KEY"): KeyObject {
  if (!HEX_32_BYTES.test(hex)) {
    throw new Error(`${name} inválida: se esperan 64 caracteres hex (32 bytes de Ed25519).`);
  }
  const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, "hex")]);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

/** Clave pública en hex de 32 bytes (forma en que Discord la muestra en el portal). */
export function publicKeyToHex(key: KeyObject): string {
  const der = key.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("hex");
}

/**
 * Verifica una interacción de Discord:
 *   Ed25519(clave pública de la app, `${x-signature-timestamp}${cuerpo crudo}`) == x-signature-ed25519
 *
 * Discord exige responder 401 si la firma falla (y lo prueba al registrar la URL).
 * Defensa extra, no exigida por Discord: el timestamp debe estar dentro de
 * `toleranceSec` (por defecto 5 min) respecto del reloj local. La firma cubre el
 * timestamp, así que un atacante no puede renovarlo; esto acota la ventana en que
 * una petición capturada podría repetirse. La idempotencia por id de interacción
 * del gateway cubre las repeticiones dentro de la ventana.
 */
export function verifyDiscordSignature(opts: {
  publicKey: KeyObject;
  req: WebhookRequest;
  /** Segundos Unix. */
  nowSec: number;
  toleranceSec: number;
}): VerifyResult {
  const { publicKey, req, nowSec, toleranceSec } = opts;
  const signature = req.headers[DISCORD_SIGNATURE_HEADER];
  const timestamp = req.headers[DISCORD_TIMESTAMP_HEADER];
  if (!signature || !timestamp) return { ok: false, reason: "faltan cabeceras de firma" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "timestamp inválido" };
  if (Math.abs(nowSec - Number(timestamp)) > toleranceSec) {
    return { ok: false, reason: "timestamp fuera de ventana" };
  }
  if (!HEX_64_BYTES.test(signature)) return { ok: false, reason: "firma con forma inválida" };
  let valid = false;
  try {
    valid = verify(
      null,
      Buffer.from(`${timestamp}${req.rawBody}`, "utf8"),
      publicKey,
      Buffer.from(signature, "hex"),
    );
  } catch {
    valid = false;
  }
  return valid ? { ok: true } : { ok: false, reason: "firma no coincide" };
}
