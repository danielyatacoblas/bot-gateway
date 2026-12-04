import { readFileSync } from "node:fs";
import type { FetchLike } from "@bot-gateway/core";

export const APP_SECRET = "a".repeat(32);
export const VERIFY_TOKEN = "token-de-verificacion-falso-0000000000";
export const ACCESS_TOKEN = "EAAG-token-falso-de-prueba-NO-REAL";
export const PHONE_ID = "100000000000001";
/** 2027-01-15, segundos Unix. */
export const NOW = 1_800_000_000;

export function fixture(name: string): string {
  return readFileSync(new URL(`../../../fixtures/whatsapp/${name}`, import.meta.url), "utf8");
}

export interface Call {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

/** `fetch` falso que graba cada llamada y responde lo que se le indique. */
export function recordingFetch(
  respond: () => Response = () =>
    new Response(JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: "wamid.x" }] }), {
      status: 200,
    }),
): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return respond();
  };
  return { fetch, calls };
}
