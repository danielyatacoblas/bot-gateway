import { readFileSync } from "node:fs";
import type { FetchLike } from "@bot-gateway/core";

/** Token falso con la forma de BotFather. No corresponde a ningún bot. */
export const TOKEN = "123456789:TEST_fake_token_only_for_tests_x";
export const SECRET = "s".repeat(40);
export const API = "https://api.telegram.test";

export function fixture(name: string): string {
  return readFileSync(new URL(`../../../fixtures/telegram/${name}`, import.meta.url), "utf8");
}

export interface Call {
  url: string;
  method: string;
  /** Método de la Bot API (último segmento de la URL). */
  api: string;
  body: Record<string, unknown>;
}

type Reply = { status?: number; json: unknown } | Error;

/**
 * `fetch` falso que graba las llamadas. `respond` decide la respuesta por método;
 * por defecto `{ ok: true, result: true }`.
 */
export function recordingFetch(
  respond: (api: string, body: Record<string, unknown>) => Reply = () => ({
    json: { ok: true, result: true },
  }),
): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const api = url.slice(url.lastIndexOf("/") + 1);
    calls.push({ url, method: init.method ?? "GET", api, body });
    const r = respond(api, body);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.json), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls };
}
