import {
  type Agent,
  type AgentInput,
  Gateway,
  partsToText,
  SqliteBackend,
} from "@bot-gateway/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeWhatsAppRequest,
  signWhatsAppBody,
  WA_SIGNATURE_HEADER,
  WhatsAppChannel,
} from "../src/index.ts";
import {
  ACCESS_TOKEN,
  APP_SECRET,
  type Call,
  fixture,
  NOW,
  PHONE_ID,
  recordingFetch,
  VERIFY_TOKEN,
} from "./helpers.ts";

/** Agente falso: repite el texto. Sin LLM, sin red. */
class EchoAgent implements Agent {
  readonly inputs: AgentInput[] = [];
  async respond(input: AgentInput) {
    this.inputs.push(input);
    return { parts: [{ type: "text" as const, text: `eco: ${partsToText(input.message.parts)}` }] };
  }
}

const USER = "51900000001";

describe("WhatsApp + Gateway (SQLite en memoria)", () => {
  let db: SqliteBackend;
  let gateway: Gateway;
  let calls: Call[];
  let agent: EchoAgent;

  beforeEach(() => {
    const rec = recordingFetch();
    calls = rec.calls;
    agent = new EchoAgent();
    db = new SqliteBackend({ path: ":memory:" });
    const clock = () => NOW * 1000 + 5_000;
    gateway = new Gateway({
      store: db,
      queue: db,
      agent,
      clock,
      channels: [
        new WhatsAppChannel({
          accessToken: ACCESS_TOKEN,
          appSecret: APP_SECRET,
          verifyToken: VERIFY_TOKEN,
          phoneNumberId: PHONE_ID,
          fetch: rec.fetch,
          clock,
        }),
      ],
    });
  });

  afterEach(() => db.close());

  const request = (eventId: string, text = "hola") =>
    makeWhatsAppRequest({ eventId, userId: USER, text, nowSec: NOW }, APP_SECRET);

  it("un mensaje firmado produce una llamada saliente tras drain()", async () => {
    const res = gateway.handleWebhook("whatsapp", request("wamid.int1"));
    expect(res).toEqual({ status: 200, body: { ok: true, accepted: 1, duplicates: 0 } });
    await gateway.drain();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/v23.0/${PHONE_ID}/messages`);
    expect(calls[0]!.body).toMatchObject({
      to: USER,
      type: "text",
      text: { body: "eco: hola" },
    });
  });

  it("el mismo wamid dos veces responde una sola vez (reintento de Meta)", async () => {
    gateway.handleWebhook("whatsapp", request("wamid.dup"));
    const again = gateway.handleWebhook("whatsapp", request("wamid.dup"));
    expect(again.body).toEqual({ ok: true, accepted: 0, duplicates: 1 });
    await gateway.drain();
    expect(calls).toHaveLength(1);
    expect(agent.inputs).toHaveLength(1);
  });

  it("firma mala = 401 y nada encolado", async () => {
    const req = request("wamid.bad");
    const res = gateway.handleWebhook("whatsapp", {
      ...req,
      headers: { ...req.headers, [WA_SIGNATURE_HEADER]: `sha256=${"0".repeat(64)}` },
    });
    expect(res.status).toBe(401);
    await gateway.drain();
    expect(calls).toHaveLength(0);
  });

  it("lote con statuses + mensaje: 1 aceptado", async () => {
    const statuses = JSON.parse(fixture("statuses.json"));
    const text = JSON.parse(fixture("text.json"));
    // Ajusta la hora del mensaje para que la ventana de 24 h esté abierta.
    text.entry[0].changes[0].value.messages[0].timestamp = String(NOW);
    statuses.entry[0].changes.push(text.entry[0].changes[0]);
    const rawBody = JSON.stringify(statuses);
    const res = gateway.handleWebhook("whatsapp", {
      rawBody,
      headers: { [WA_SIGNATURE_HEADER]: signWhatsAppBody(APP_SECRET, rawBody) },
    });
    expect(res).toEqual({ status: 200, body: { ok: true, accepted: 1, duplicates: 0 } });
    await gateway.drain();
    expect(calls).toHaveLength(1);
  });

  it("GET de verificación pasa por el gateway", () => {
    const query = JSON.parse(fixture("verify-get.json")) as Record<string, string>;
    expect(gateway.handleSubscribe("whatsapp", query)).toEqual({
      status: 200,
      body: "1158201444",
    });
  });
});
