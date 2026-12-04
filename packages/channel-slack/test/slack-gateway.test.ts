import { readFileSync } from "node:fs";
import {
  type Agent,
  type FetchLike,
  Gateway,
  type InboundMessage,
  SqliteBackend,
} from "@bot-gateway/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeSlackRequest,
  parseSocketEnvelope,
  SLACK_RETRY_HEADER,
  SlackChannel,
  SlackSocketHandler,
  signSlackRequest,
} from "../src/index.ts";

const SECRET = "s".repeat(32);
const TOKEN = "xoxb-000-token-sintetico-de-prueba";
const NOW_SEC = 1_800_000_000;

function fixture(name: string): string {
  return readFileSync(new URL(`../../../fixtures/slack/${name}`, import.meta.url), "utf8");
}

/** Agente falso: responde eco del texto. */
const echoAgent: Agent = {
  async respond({ message }) {
    const p = message.parts[0];
    return { parts: [{ type: "text", text: `eco: ${p?.type === "text" ? p.text : ""}` }] };
  },
};

describe("Socket Mode", () => {
  it("parsea events_api con ack por envelope_id", () => {
    const env = parseSocketEnvelope(fixture("socket-events-api.json"));
    expect(env.type).toBe("events_api");
    expect(env.envelopeId).toBe("00000000-0000-0000-0000-000000000001");
    expect(JSON.parse(env.ack)).toEqual({ envelope_id: "00000000-0000-0000-0000-000000000001" });
    expect(env.payload).toMatchObject({ type: "event_callback", event_id: "Ev000000006" });
  });

  it("hello y disconnect no llevan ack", () => {
    expect(parseSocketEnvelope(fixture("socket-hello.json"))).toEqual({
      type: "hello",
      envelopeId: "",
      ack: "",
    });
    expect(parseSocketEnvelope('{"type":"disconnect","reason":"refresh_requested"}')).toEqual({
      type: "disconnect",
      envelopeId: "",
      ack: "",
      reason: "refresh_requested",
    });
  });

  it("interactive entrega el payload; tipos no soportados solo se acusan", () => {
    const payload = JSON.parse(fixture("block-actions.json"));
    const env = parseSocketEnvelope(
      JSON.stringify({ envelope_id: "e-2", type: "interactive", payload }),
    );
    expect(env.payload).toEqual(payload);
    expect(
      parseSocketEnvelope('{"envelope_id":"e-3","type":"slash_commands","payload":{}}'),
    ).toEqual({
      type: "slash_commands",
      envelopeId: "e-3",
      ack: '{"envelope_id":"e-3"}',
    });
  });

  it.each([
    ["no JSON", "x"],
    ["sin type", "{}"],
    ["sin envelope_id", '{"type":"events_api","payload":{}}'],
    ["sin payload", '{"type":"events_api","envelope_id":"e"}'],
  ])("rechaza sobre inválido: %s", (_n, raw) => {
    expect(() => parseSocketEnvelope(raw)).toThrow(/sobre de Socket Mode inválido/);
  });

  it("handleFrame devuelve el ack y entrega los mensajes a acceptPulled", () => {
    const ch = new SlackChannel({ botToken: TOKEN, signingSecret: SECRET });
    const pulled: { channel: string; messages: InboundMessage[] }[] = [];
    const sink = {
      acceptPulled: (channel: string, messages: InboundMessage[]) =>
        pulled.push({ channel, messages }),
    };
    const handler = new SlackSocketHandler(ch);

    expect(handler.handleFrame(fixture("socket-events-api.json"), sink)).toBe(
      '{"envelope_id":"00000000-0000-0000-0000-000000000001"}',
    );
    expect(pulled).toHaveLength(1);
    expect(pulled[0]?.channel).toBe("slack");
    expect(pulled[0]?.messages[0]).toMatchObject({
      id: "Ev000000006",
      conversationId: "slack:D000:1800000200.000600",
      parts: [{ type: "text", text: "Hola desde Socket Mode" }],
    });

    expect(handler.handleFrame(fixture("socket-hello.json"), sink)).toBeUndefined();
    expect(pulled).toHaveLength(1);
  });

  it("payload interno inválido: acusa igual y avisa por onError", () => {
    const ch = new SlackChannel({ botToken: TOKEN, signingSecret: SECRET });
    const errors: unknown[] = [];
    const handler = new SlackSocketHandler(ch, { onError: (e) => errors.push(e) });
    const sink = { acceptPulled: () => expect.fail("no debe entregar") };
    const raw = JSON.stringify({
      envelope_id: "e-9",
      type: "events_api",
      payload: { type: "event_callback" },
    });
    expect(handler.handleFrame(raw, sink)).toBe('{"envelope_id":"e-9"}');
    expect(errors).toHaveLength(1);
  });
});

describe("Integración con Gateway + SQLite", () => {
  let db: SqliteBackend;
  let gw: Gateway;
  let calls: Record<string, unknown>[];
  const nowMs = NOW_SEC * 1000;

  beforeEach(() => {
    calls = [];
    const fetch: FetchLike = async (url, init) => {
      expect(url).toBe("https://slack.com/api/chat.postMessage");
      calls.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, ts: "1800000001.000100" });
    };
    db = new SqliteBackend({ path: ":memory:" });
    gw = new Gateway({
      store: db,
      queue: db,
      agent: echoAgent,
      channels: [new SlackChannel({ botToken: TOKEN, signingSecret: SECRET, fetch })],
      clock: () => nowMs,
    });
  });
  afterEach(() => db.close());

  it("un evento → una llamada a chat.postMessage en el hilo", async () => {
    const req = makeSlackRequest(
      { eventId: "Ev1", userId: "U000", text: "hola", nowSec: NOW_SEC },
      SECRET,
    );
    expect(gw.handleWebhook("slack", req)).toEqual({
      status: 200,
      body: { ok: true, accepted: 1, duplicates: 0 },
    });
    await gw.drain();
    expect(calls).toEqual([{ channel: "C000", thread_ts: `${NOW_SEC}.000100`, text: "eco: hola" }]);
  });

  it("el reintento de Slack con el mismo event_id produce una sola respuesta", async () => {
    const input = { eventId: "Ev2", userId: "U000", text: "hola", nowSec: NOW_SEC };
    gw.handleWebhook("slack", makeSlackRequest(input, SECRET));
    const retry = makeSlackRequest(input, SECRET);
    retry.headers[SLACK_RETRY_HEADER] = "1";
    expect(gw.handleWebhook("slack", retry).body).toMatchObject({ accepted: 0, duplicates: 1 });
    await gw.drain();
    expect(calls).toHaveLength(1);
  });

  it("firma mala → 401 y nada encolado", async () => {
    const req = makeSlackRequest(
      { eventId: "Ev3", userId: "U000", text: "hola", nowSec: NOW_SEC },
      "o".repeat(32),
    );
    expect(gw.handleWebhook("slack", req).status).toBe(401);
    await gw.drain();
    expect(calls).toHaveLength(0);
  });

  it("url_verification devuelve el challenge", () => {
    const rawBody = fixture("url-verification.json");
    expect(
      gw.handleWebhook("slack", { rawBody, headers: signSlackRequest(SECRET, rawBody, NOW_SEC) }),
    ).toEqual({
      status: 200,
      body: { challenge: "desafio-sintetico-0123456789abcdef" },
    });
  });

  it("la respuesta del propio bot no genera otra respuesta", async () => {
    const rawBody = fixture("message-bot.json");
    const res = gw.handleWebhook("slack", {
      rawBody,
      headers: signSlackRequest(SECRET, rawBody, NOW_SEC),
    });
    expect(res.body).toMatchObject({ accepted: 0 });
    await gw.drain();
    expect(calls).toHaveLength(0);
  });

  it("Socket Mode entra por acceptPulled con la misma idempotencia", async () => {
    const handler = new SlackSocketHandler(
      new SlackChannel({ botToken: TOKEN, signingSecret: SECRET }),
    );
    const frame = fixture("socket-events-api.json");
    handler.handleFrame(frame, gw);
    handler.handleFrame(frame, gw); // reintento de Slack (mismo event_id)
    await gw.drain();
    expect(calls).toEqual([
      { channel: "D000", thread_ts: "1800000200.000600", text: "eco: Hola desde Socket Mode" },
    ]);
  });
});
