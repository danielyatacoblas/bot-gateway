import { describe, expect, it } from "vitest";
import {
  WEB_SESSION_ID_HEADER,
  WEB_SESSION_TOKEN_HEADER,
  WebChannel,
  WebHub,
  webFromEnv,
} from "../src/index.ts";

const SECRET = "w".repeat(32);
const ORIGIN = "https://demo.ejemplo.com";
const T0 = 1_800_000_000_000;

function makeChannel(now = { ms: T0 }) {
  return new WebChannel({
    sessionSecret: SECRET,
    allowedOrigins: [ORIGIN, "http://localhost:5173"],
    sessionTtlSec: 600,
    clock: () => now.ms,
  });
}

function signedRequest(ch: WebChannel, body: Record<string, unknown>, origin = ORIGIN) {
  const s = ch.issueSession(origin)!;
  const rawBody = JSON.stringify({ session_id: s.sessionId, ...body });
  return {
    session: s,
    req: {
      rawBody,
      headers: {
        origin,
        [WEB_SESSION_ID_HEADER]: s.sessionId,
        [WEB_SESSION_TOKEN_HEADER]: s.token,
      },
    },
  };
}

describe("WebChannel: configuración", () => {
  it("exige secreto largo y orígenes exactos", () => {
    expect(() => new WebChannel({ sessionSecret: "corto", allowedOrigins: [ORIGIN] })).toThrow(
      /WEB_SESSION_SECRET/,
    );
    expect(() => new WebChannel({ sessionSecret: SECRET, allowedOrigins: ["*"] })).toThrow(
      /comodines/,
    );
    expect(() => new WebChannel({ sessionSecret: SECRET, allowedOrigins: [`${ORIGIN}/`] })).toThrow(
      /origen inválido/,
    );
    expect(() => new WebChannel({ sessionSecret: SECRET, allowedOrigins: [] })).toThrow(/vacío/);
  });

  it("webFromEnv: apagado, a medias y completo", () => {
    expect(webFromEnv({})).toBeUndefined();
    expect(() => webFromEnv({ WEB_SESSION_SECRET: SECRET })).toThrow(/WEB_ALLOWED_ORIGINS/);
    expect(() => webFromEnv({ WEB_ALLOWED_ORIGINS: ORIGIN })).toThrow(/WEB_SESSION_SECRET/);
    const ch = webFromEnv({
      WEB_SESSION_SECRET: SECRET,
      WEB_ALLOWED_ORIGINS: ` ${ORIGIN} , http://localhost:5173 `,
    });
    expect(ch?.isAllowedOrigin(ORIGIN)).toBe(true);
    expect(ch?.isAllowedOrigin("http://localhost:5173")).toBe(true);
  });
});

describe("WebChannel: sesión", () => {
  it("emite solo a orígenes permitidos (comparación exacta)", () => {
    const ch = makeChannel();
    expect(ch.issueSession(ORIGIN)).toMatchObject({ expiresAt: T0 / 1000 + 600 });
    expect(ch.issueSession(undefined)).toBeUndefined();
    expect(ch.issueSession("https://evil.com")).toBeUndefined();
    expect(ch.issueSession(`${ORIGIN}.evil.com`)).toBeUndefined();
    expect(ch.issueSession("http://demo.ejemplo.com")).toBeUndefined();
  });

  it("token válido, vencido, alterado y de otra sesión", () => {
    const now = { ms: T0 };
    const ch = makeChannel(now);
    const a = ch.issueSession(ORIGIN)!;
    const b = ch.issueSession(ORIGIN)!;
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(ch.verifySession(a.sessionId, a.token)).toEqual({ ok: true });

    // Alterado: cambia un carácter de la firma o extiende el vencimiento.
    const last = a.token.at(-1) === "0" ? "1" : "0";
    expect(ch.verifySession(a.sessionId, a.token.slice(0, -1) + last).ok).toBe(false);
    const [exp, mac] = a.token.split(".");
    expect(ch.verifySession(a.sessionId, `${Number(exp) + 3600}.${mac}`).ok).toBe(false);
    expect(ch.verifySession(a.sessionId, "basura").ok).toBe(false);

    // De otra sesión.
    expect(ch.verifySession(a.sessionId, b.token).ok).toBe(false);

    // Firmado con otro secreto.
    const other = new WebChannel({ sessionSecret: "z".repeat(32), allowedOrigins: [ORIGIN] });
    expect(ch.verifySession(a.sessionId, other.issueSession(ORIGIN)!.token).ok).toBe(false);

    // Vencido.
    now.ms = T0 + 600_000;
    expect(ch.verifySession(a.sessionId, a.token)).toEqual({ ok: false, reason: "sesión vencida" });
  });
});

describe("WebChannel: verify y parse", () => {
  it("acepta una petición firmada y la normaliza con el session_id verificado", () => {
    const ch = makeChannel();
    const { session, req } = signedRequest(ch, { id: "m-1", text: "  hola  " });
    expect(ch.verify(req, T0 / 1000)).toEqual({ ok: true });
    expect(ch.parse(req.rawBody)).toEqual([
      {
        id: `${session.sessionId}:m-1`,
        channel: "web",
        contactId: `web:${session.sessionId}`,
        conversationId: `web:${session.sessionId}`,
        receivedAt: new Date(T0).toISOString(),
        parts: [{ type: "text", text: "hola" }],
      },
    ]);
  });

  it("rechaza origen no permitido, sin token y session_id distinto a la cabecera", () => {
    const ch = makeChannel();
    const { req } = signedRequest(ch, { id: "m-1", text: "hola" });
    expect(
      ch.verify({ ...req, headers: { ...req.headers, origin: "https://evil.com" } }, 0).ok,
    ).toBe(false);
    expect(ch.verify({ ...req, headers: { origin: ORIGIN } }, T0 / 1000).ok).toBe(false);

    const other = ch.issueSession(ORIGIN)!;
    const forged = JSON.stringify({ session_id: other.sessionId, id: "m-1", text: "hola" });
    expect(ch.verify({ ...req, rawBody: forged }, T0 / 1000)).toEqual({
      ok: false,
      reason: "session_id del cuerpo no coincide con la cabecera",
    });
    expect(ch.verify({ ...req, rawBody: "no es json" }, T0 / 1000).ok).toBe(false);
  });

  it.each([
    ["texto vacío", { text: "   " }],
    ["texto largo", { text: "x".repeat(2001) }],
    ["texto no string", { text: 3 }],
    ["id con espacios", { id: "a b" }],
    ["sin session_id", { session_id: undefined }],
  ])("parse lanza: %s", (_name, patch) => {
    const sid = "00000000-0000-4000-8000-000000000000";
    const body = { session_id: sid, id: "m-1", text: "hola", ...patch };
    expect(() => makeChannel().parse(JSON.stringify(body))).toThrow(/cuerpo web inválido/);
  });

  it("send publica en el hub de la conversación", async () => {
    const hub = new WebHub();
    const ch = new WebChannel({ sessionSecret: SECRET, allowedOrigins: [ORIGIN], hub });
    await ch.send({
      channel: "web",
      conversationId: "web:x",
      parts: [{ type: "text", text: "hola" }],
      idempotencyKey: "reply:1",
    });
    expect(hub.buffered("web:x")).toEqual([
      { id: "reply:1", parts: [{ type: "text", text: "hola" }] },
    ]);
  });
});

describe("WebHub", () => {
  it("entrega a suscriptores, guarda buffer acotado y lo vacía al conectar", () => {
    const hub = new WebHub({ maxBufferPerConversation: 2, maxBufferedConversations: 2 });
    for (const n of [1, 2, 3]) hub.publish("c1", { id: `e${n}`, parts: [] });
    expect(hub.buffered("c1").map((e) => e.id)).toEqual(["e2", "e3"]);

    const got: string[] = [];
    const off = hub.subscribe("c1", (e) => got.push(e.id));
    expect(got).toEqual(["e2", "e3"]);
    expect(hub.buffered("c1")).toEqual([]);
    hub.publish("c1", { id: "e4", parts: [] });
    expect(got).toEqual(["e2", "e3", "e4"]);
    off();
    expect(hub.subscriberCount("c1")).toBe(0);

    // Límite de conversaciones con buffer: se descarta la más vieja.
    hub.publish("a", { id: "a", parts: [] });
    hub.publish("b", { id: "b", parts: [] });
    hub.publish("c", { id: "c", parts: [] });
    expect(hub.buffered("a")).toEqual([]);
    expect(hub.buffered("c")).toHaveLength(1);
  });

  it("un suscriptor que lanza no bloquea a los demás", () => {
    const hub = new WebHub();
    const got: string[] = [];
    hub.subscribe("c", () => {
      throw new Error("cerrado");
    });
    hub.subscribe("c", (e) => got.push(e.id));
    expect(hub.publish("c", { id: "x", parts: [] })).toBe(1);
    expect(got).toEqual(["x"]);
  });
});
