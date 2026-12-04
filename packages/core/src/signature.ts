import { createHmac, timingSafeEqual } from "node:crypto";

/** Secreto mínimo aceptado. Un secreto corto se rechaza al arrancar, no en producción. */
export const MIN_SECRET_LENGTH = 32;

export function assertSecret(secret: string | undefined, name: string): string {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `${name} falta o es corto: se exigen al menos ${MIN_SECRET_LENGTH} caracteres. ` +
        "La verificación de firma es obligatoria; no hay modo sin firma.",
    );
  }
  return secret;
}

export function hmacSha256Hex(secret: string, data: string): string {
  return createHmac("sha256", secret).update(data, "utf8").digest("hex");
}

/** Comparación en tiempo constante. Falso si difieren en largo. */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * Esquema de firma "v1" (canal simulador y, más adelante, widget web):
 *   firma = "v1=" + hex(HMAC-SHA256(secreto, `${timestamp}.${cuerpo}`))
 * Mismo patrón que Slack (`v0:ts:body`): el timestamp en la firma impide reenviar
 * un cuerpo viejo, y la tolerancia limita la ventana de repetición.
 */
export function signV1(secret: string, timestamp: number, rawBody: string): string {
  return `v1=${hmacSha256Hex(secret, `${timestamp}.${rawBody}`)}`;
}

export function verifyV1(opts: {
  secret: string;
  rawBody: string;
  signature: string | undefined;
  timestamp: string | undefined;
  /** Segundos Unix. */
  now: number;
  toleranceSec?: number;
}): VerifyResult {
  const { secret, rawBody, signature, timestamp, now, toleranceSec = 300 } = opts;
  if (!signature || !timestamp) return { ok: false, reason: "faltan cabeceras de firma" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "timestamp inválido" };
  const ts = Number(timestamp);
  if (Math.abs(now - ts) > toleranceSec) return { ok: false, reason: "timestamp fuera de ventana" };
  if (!safeEqual(signature, signV1(secret, ts, rawBody))) {
    return { ok: false, reason: "firma no coincide" };
  }
  return { ok: true };
}
