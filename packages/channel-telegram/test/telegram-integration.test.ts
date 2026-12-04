import {
  type Agent,
  type AgentInput,
  Gateway,
  partsToText,
  SqliteBackend,
} from "@bot-gateway/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTelegramRequest, TelegramChannel } from "../src/index.ts";
import { API, type Call, recordingFetch, SECRET, TOKEN } from "./helpers.ts";

class EchoAgent implements Agent {
  readonly inputs: AgentInput[] = [];
  async respond(input: AgentInput) {
    this.inputs.push(input);
    return { parts: [{ type: "text" as const, text: `eco: ${partsToText(input.message.parts)}` }] };
  }
}

const NOW_SEC = 1_764_000_000;
let db: SqliteBackend;
let gw: Gateway;
let calls: Call[];
let agent: EchoAgent;

beforeEach(() => {
  const rec = recordingFetch();
  calls = rec.calls;
  db = new SqliteBackend({ path: ":memory:" });
  agent = new EchoAgent();
  const channel = new TelegramChannel({
    botToken: TOKEN,
    secretToken: SECRET,
    apiBase: API,
    fetch: rec.fetch,
  });
  gw = new Gateway({
    store: db,
    queue: db,
    agent,
    channels: [channel],
    clock: () => NOW_SEC * 1000,
  });
});
afterEach(() => db.close());

const request = (secret = SECRET) =>
  makeTelegramRequest(
    { eventId: "900", userId: "100000001", text: "hola", nowSec: NOW_SEC },
    secret,
  );

describe("Telegram + Gateway + SQLite", () => {
  it("un update produce exactamente un sendMessage", async () => {
    expect(gw.handleWebhook("telegram", request())).toEqual({
      status: 200,
      body: { ok: true, accepted: 1, duplicates: 0 },
    });
    await gw.drain();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      api: "sendMessage",
      body: { chat_id: 100000001, text: "eco: hola" },
    });
  });

  it("el mismo update dos veces da una sola respuesta", async () => {
    gw.handleWebhook("telegram", request());
    expect(gw.handleWebhook("telegram", request()).body).toMatchObject({
      accepted: 0,
      duplicates: 1,
    });
    await gw.drain();
    expect(agent.inputs).toHaveLength(1);
    expect(calls.filter((c) => c.api === "sendMessage")).toHaveLength(1);
  });

  it("secreto malo: 401 y nada encolado", async () => {
    expect(gw.handleWebhook("telegram", request("x".repeat(40))).status).toBe(401);
    await gw.drain();
    expect(calls).toHaveLength(0);
    expect(db.count("inbound", "pending")).toBe(0);
  });
});
