import {
  type Agent,
  type AgentInput,
  type AgentOutput,
  Gateway,
  partsToText,
  SqliteBackend,
} from "@bot-gateway/core";
import type { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WEB_SESSION_ID_HEADER, WEB_SESSION_TOKEN_HEADER, WebChannel } from "../src/index.ts";
import { webRoutes } from "../src/routes.ts";

const SECRET = "w".repeat(32);
const ORIGIN = "https://demo.ejemplo.com";

class EchoAgent implements Agent {
  async respond({ message }: AgentInput): Promise<AgentOutput> {
    return { parts: [{ type: "text", text: `eco: ${partsToText(message.parts)}` }] };
  }
}

let db: SqliteBackend;
let channel: WebChannel;
let gateway: Gateway;
let app: Hono;

beforeEach(() => {
  db = new SqliteBackend({ path: ":memory:" });
  channel = new WebChannel({ sessionSecret: SECRET, allowedOrigins: [ORIGIN] });
  gateway = new Gateway({ store: db, queue: db, agent: new EchoAgent(), channels: [channel] });
  app = webRoutes(gateway, channel, { heartbeatMs: 50 });
});
afterEach(() => db.close());

async function newSession(origin = ORIGIN) {
  const res = await app.request("/web/session", { method: "POST", headers: { origin } });
  return {
    res,
    body: (await res.json()) as { session_id: string; token: string; expires_at: number },
  };
}

function postMessage(s: { session_id: string; token: string }, text: string, id = "m-1") {
  return app.request("/web/messages", {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      [WEB_SESSION_ID_HEADER]: s.session_id,
      [WEB_SESSION_TOKEN_HEADER]: s.token,
    },
    body: JSON.stringify({ session_id: s.session_id, id, text }),
  });
}

/** Lee el stream SSE hasta ver `marker` o agotar el tiempo; luego cancela. */
async function readUntil(res: Response, marker: string, timeoutMs = 2_000): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (!text.includes(marker) && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), deadline - Date.now())),
      ]);
      if (!chunk || chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  return text;
}

describe("webRoutes: CORS", () => {
  it("preflight permitido hace eco del origen exacto, sin credenciales", async () => {
    const res = await app.request("/web/messages", {
      method: "OPTIONS",
      headers: { origin: ORIGIN, "access-control-request-method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-allow-headers")).toContain(WEB_SESSION_TOKEN_HEADER);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("vary")).toContain("Origin");
  });

  it("preflight denegado para otro origen", async () => {
    const res = await app.request("/web/messages", {
      method: "OPTIONS",
      headers: { origin: "https://evil.com" },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("webRoutes: sesión y mensajes", () => {
  it("POST /web/session emite sesión solo al origen permitido", async () => {
    const ok = await newSession();
    expect(ok.res.status).toBe(200);
    expect(ok.res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(channel.verifySession(ok.body.session_id, ok.body.token)).toEqual({ ok: true });

    const denied = await app.request("/web/session", {
      method: "POST",
      headers: { origin: "https://evil.com" },
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("POST /web/messages firmado encola; tras drain la respuesta llega al suscriptor", async () => {
    const { body: s } = await newSession();
    const got: string[] = [];
    const off = channel.hub.subscribe(`web:${s.session_id}`, (e) => got.push(partsToText(e.parts)));

    const res = await postMessage(s, "hola");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accepted: 1, duplicates: 0 });
    expect(db.count("inbound", "pending")).toBe(1);

    // Reintento del navegador con el mismo id: deduplicado.
    expect(await (await postMessage(s, "hola")).json()).toMatchObject({ duplicates: 1 });

    await gateway.drain();
    expect(got).toEqual(["eco: hola"]);
    off();
  });

  it("sin suscriptor, la respuesta queda en el buffer del hub", async () => {
    const { body: s } = await newSession();
    await postMessage(s, "nadie escucha");
    await gateway.drain();
    expect(channel.hub.buffered(`web:${s.session_id}`).map((e) => partsToText(e.parts))).toEqual([
      "eco: nadie escucha",
    ]);
  });

  it("sin token responde 401 y no encola", async () => {
    const { body: s } = await newSession();
    const res = await app.request("/web/messages", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ session_id: s.session_id, id: "m-1", text: "hola" }),
    });
    expect(res.status).toBe(401);
    expect(db.count("inbound", "pending")).toBe(0);
  });

  it("texto vacío firmado responde 400", async () => {
    const { body: s } = await newSession();
    expect((await postMessage(s, "   ")).status).toBe(400);
  });
});

describe("webRoutes: SSE", () => {
  it("rechaza token inválido u origen no permitido", async () => {
    const { body: s } = await newSession();
    expect((await app.request(`/web/events?session_id=${s.session_id}&token=x`)).status).toBe(401);
    const q = `session_id=${s.session_id}&token=${encodeURIComponent(s.token)}`;
    const evil = await app.request(`/web/events?${q}`, { headers: { origin: "https://evil.com" } });
    expect(evil.status).toBe(403);
  });

  it("responde text/event-stream y emite event: reply", async () => {
    const { body: s } = await newSession();
    const q = `session_id=${s.session_id}&token=${encodeURIComponent(s.token)}`;
    const res = await app.request(`/web/events?${q}`, { headers: { origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);

    await postMessage(s, "por sse");
    await gateway.drain();
    const text = await readUntil(res, "event: reply");
    expect(text).toContain("event: reply");
    expect(text).toContain(JSON.stringify({ parts: [{ type: "text", text: "eco: por sse" }] }));
    // Al cancelar el lector, la ruta se da de baja del hub.
    expect(channel.hub.subscriberCount(`web:${s.session_id}`)).toBe(0);
  });

  it("limita streams por sesión (2) y no deja listeners colgando", async () => {
    const { body: s } = await newSession();
    const q = `session_id=${s.session_id}&token=${encodeURIComponent(s.token)}`;
    const a = await app.request(`/web/events?${q}`);
    const b = await app.request(`/web/events?${q}`);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await app.request(`/web/events?${q}`)).status).toBe(429);
    await a.body?.cancel();
    expect(channel.hub.subscriberCount(`web:${s.session_id}`)).toBe(1);
    const c = await app.request(`/web/events?${q}`);
    expect(c.status).toBe(200);
    await b.body?.cancel();
    await c.body?.cancel();
    expect(channel.hub.subscriberCount(`web:${s.session_id}`)).toBe(0);
  });

  it("tope global de streams da 503", async () => {
    const small = webRoutes(gateway, channel, { heartbeatMs: 50, maxStreams: 1 });
    const { body: s1 } = await newSession();
    const { body: s2 } = await newSession();
    const q = (s: { session_id: string; token: string }) =>
      `/web/events?session_id=${s.session_id}&token=${encodeURIComponent(s.token)}`;
    const first = await small.request(q(s1));
    expect(first.status).toBe(200);
    expect((await small.request(q(s2))).status).toBe(503);
    await first.body?.cancel();
    const again = await small.request(q(s2));
    expect(again.status).toBe(200);
    await again.body?.cancel();
  });

  it("entrega el buffer pendiente al conectar y manda heartbeat", async () => {
    const { body: s } = await newSession();
    await postMessage(s, "antes de conectar");
    await gateway.drain();
    const q = `session_id=${s.session_id}&token=${encodeURIComponent(s.token)}`;
    const res = await app.request(`/web/events?${q}`);
    const text = await readUntil(res, ": ping");
    expect(text).toContain("eco: antes de conectar");
    expect(text).toContain(": ping");
  });
});
