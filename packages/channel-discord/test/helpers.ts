import { readFileSync } from "node:fs";
import type { FetchLike } from "@bot-gateway/core";

const FIXTURES = new URL("../../../fixtures/discord/", import.meta.url);

/** Cuerpo crudo de un fixture, tal como llegaría al webhook. */
export function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), "utf8");
}

export interface RecordedCall {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

/** `fetch` falso que graba las llamadas y responde con lo que diga `respond`. */
export function recordingFetch(respond: (call: RecordedCall) => Response = () => ok()): {
  fetch: FetchLike;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call: RecordedCall = {
      url,
      method: String(init.method),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    };
    calls.push(call);
    return respond(call);
  };
  return { fetch, calls };
}

export function ok(): Response {
  return new Response(JSON.stringify({ id: "700000000000000001" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
