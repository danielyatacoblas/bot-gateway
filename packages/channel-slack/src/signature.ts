import { hmacSha256Hex, safeEqual, type VerifyResult } from "@bot-gateway/core";

export const SLACK_SIGNATURE_HEADER = "x-slack-signature";
export const SLACK_TIMESTAMP_HEADER = "x-slack-request-timestamp";
/** Slack reintenta un evento sin acuse con esta cabecera (1, 2, 3). La idempotencia por `event_id` lo absorbe. */
export const SLACK_RETRY_HEADER = "x-slack-retry-num";
/** Ventana anti-repetición: Slack recomienda rechazar timestamps de más de 5 minutos. */
export const SLACK_DEFAULT_TOLERANCE_SEC = 300;

/**
 * Firma v0 de Slack:
 *   firma = "v0=" + hex(HMAC-SHA256(signingSecret, `v0:${timestamp}:${cuerpoCrudo}`))
 * El cuerpo es el crudo tal como llegó: JSON en Events API y form-encoded
 * (`payload=<json>`) en interacciones. La firma se calcula igual en ambos casos.
 */
export function signSlack(secret: string, timestampSec: number | string, rawBody: string): string {
  return `v0=${hmacSha256Hex(secret, `v0:${timestampSec}:${rawBody}`)}`;
}

export function verifySlack(opts: {
  secret: string;
  rawBody: string;
  signature: string | undefined;
  timestamp: string | undefined;
  /** Segundos Unix. */
  now: number;
  toleranceSec?: number;
}): VerifyResult {
  const { secret, rawBody, signature, timestamp, now } = opts;
  const toleranceSec = opts.toleranceSec ?? SLACK_DEFAULT_TOLERANCE_SEC;
  if (!signature || !timestamp) return { ok: false, reason: "faltan cabeceras de firma" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "timestamp inválido" };
  // Se revisa la ventana antes que la firma: un cuerpo viejo bien firmado también se rechaza.
  if (Math.abs(now - Number(timestamp)) > toleranceSec) {
    return { ok: false, reason: "timestamp fuera de ventana" };
  }
  if (!safeEqual(signature, signSlack(secret, timestamp, rawBody))) {
    return { ok: false, reason: "firma no coincide" };
  }
  return { ok: true };
}

/** Cabeceras firmadas para un cuerpo. Lo usan las pruebas y `makeSlackRequest`. */
export function signSlackRequest(
  secret: string,
  rawBody: string,
  timestampSec: number,
  contentType = "application/json",
): Record<string, string> {
  return {
    "content-type": contentType,
    [SLACK_TIMESTAMP_HEADER]: String(timestampSec),
    [SLACK_SIGNATURE_HEADER]: signSlack(secret, timestampSec, rawBody),
  };
}
