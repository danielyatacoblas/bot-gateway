import { type Agent, type AgentInput, Gateway, SqliteBackend } from "@bot-gateway/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DISCORD_TEST_APPLICATION_ID,
  DiscordChannel,
  generateTestKeyPair,
  makeDiscordRequest,
  signDiscordBody,
} from "../src/index.ts";
import { fixture, type RecordedCall, recordingFetch } from "./helpers.ts";

const keys = generateTestKeyPair();

class FakeAgent implements Agent {
  readonly inputs: AgentInput[] = [];
  async respond(input: AgentInput) {
    this.inputs.push(input);
    const first = input.message.parts[0];
    return {
      parts: [{ type: "text" as const, text: `eco: ${first?.type === "text" ? first.text : ""}` }],
    };
  }
}

let now = 1_800_000_000_000;
let db: SqliteBackend;
let agent: FakeAgent;
let gw: Gateway;
let calls: RecordedCall[];

const nowSec = () => Math.floor(now / 1000);
const command = (eventId = "1300000000000000020") =>
  makeDiscordRequest(
    {
      eventId,
      userId: "500000000000000020",
      text: "¿abren hoy?",
      nowSec: nowSec(),
      channelId: "300000000000000020",
    },
    keys.privateKey,
  );

beforeEach(() => {
  now = 1_800_000_000_000;
  db = new SqliteBackend({ path: ":memory:", maxAttempts: 2, baseBackoffMs: 10 });
  agent = new FakeAgent();
  const rec = recordingFetch();
  calls = rec.calls;
  const discord = new DiscordChannel({
    publicKey: keys.publicKeyHex,
    applicationId: DISCORD_TEST_APPLICATION_ID,
    fetch: rec.fetch,
    clock: () => now,
  });
  gw = new Gateway({ store: db, queue: db, agent, channels: [discord], clock: () => now });
});

afterEach(() => db.close());

describe("Discord + Gateway", () => {
  it("comando: acuse {type:5} sin llamar al agente; tras drain, un PATCH a @original", async () => {
    expect(gw.handleWebhook("discord", command())).toEqual({ status: 200, body: { type: 5 } });
    expect(agent.inputs).toHaveLength(0);
    expect(calls).toHaveLength(0);

    await gw.drain();
    expect(agent.inputs).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.url).toMatch(
      /\/webhooks\/100000000000000001\/tok_1300000000000000020\.prueba\/messages\/@original$/,
    );
    expect(calls[0]?.body).toMatchObject({ content: "eco: ¿abren hoy?" });
  });

  it("la misma interacción dos veces → una sola respuesta", async () => {
    const req = command();
    expect(gw.handleWebhook("discord", req).status).toBe(200);
    expect(gw.handleWebhook("discord", req)).toEqual({ status: 200, body: { type: 5 } });
    await gw.drain();
    expect(agent.inputs).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("firma mala → 401 y nada encolado", async () => {
    const req = command();
    const bad = { ...req, rawBody: req.rawBody.replace("¿abren hoy?", "otra cosa") };
    expect(gw.handleWebhook("discord", bad)).toEqual({
      status: 401,
      body: { error: "firma inválida" },
    });
    await gw.drain();
    expect(agent.inputs).toHaveLength(0);
  });

  it("PING → {type:1}", () => {
    const raw = fixture("ping.json");
    expect(
      gw.handleWebhook("discord", {
        rawBody: raw,
        headers: signDiscordBody(raw, nowSec(), keys.privateKey),
      }),
    ).toEqual({ status: 200, body: { type: 1 } });
  });

  it("botón: acuse {type:6} y respuesta por follow-up", async () => {
    const raw = fixture("component-button.json");
    const res = gw.handleWebhook("discord", {
      rawBody: raw,
      headers: signDiscordBody(raw, nowSec(), keys.privateKey),
    });
    expect(res).toEqual({ status: 200, body: { type: 6 } });
    await gw.drain();
    expect(calls.map((c) => c.method)).toEqual(["POST"]);
  });

  it("respuesta que llega con el token vencido: sin llamadas y el trabajo termina dead", async () => {
    gw.handleWebhook("discord", command());
    // El agente "tarda" 16 min: se simula moviendo el reloj antes de procesar.
    await gw.processInboundOnce();
    now += 16 * 60_000;
    await gw.drain();
    now += 60_000;
    await gw.drain();
    expect(calls).toHaveLength(0);
    expect(db.count("outbound", "dead")).toBe(1);
  });
});
