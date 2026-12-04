import type { InboundMessage } from "@bot-gateway/core";
import { describe, expect, it } from "vitest";
import { type PulledSink, TelegramChannel, TelegramPoller } from "../src/index.ts";
import { API, fixture, recordingFetch, SECRET, TOKEN } from "./helpers.ts";

/** Gateway falso: registra cada `acceptPulled` y deduplica por id como el store real. */
class FakeGateway implements PulledSink {
  readonly calls: { channel: string; ids: string[] }[] = [];
  readonly #seen = new Set<string>();

  acceptPulled(channel: string, messages: InboundMessage[]) {
    this.calls.push({ channel, ids: messages.map((m) => m.id) });
    let accepted = 0;
    for (const m of messages) if (!this.#seen.has(m.id) && this.#seen.add(m.id)) accepted++;
    return { accepted, duplicates: messages.length - accepted };
  }
}

const channel = new TelegramChannel({ botToken: TOKEN, secretToken: SECRET, apiBase: API });
const updates = JSON.parse(fixture("get-updates.json")).result as { update_id: number }[];
const [u10, u11] = updates;
const u12 = { ...u11, update_id: 800000012 };

/** `fetch` que devuelve un lote distinto en cada `getUpdates`. */
function batches(...lots: unknown[][]) {
  let i = 0;
  return recordingFetch((api) =>
    api === "getUpdates"
      ? { json: { ok: true, result: lots[i++] ?? [] } }
      : { json: { ok: true, result: true } },
  );
}

describe("TelegramPoller", () => {
  it("pide getUpdates con offset que avanza y entrega al gateway", async () => {
    const { fetch, calls } = batches([u10, u11], [u12], []);
    const gateway = new FakeGateway();
    const poller = new TelegramPoller({
      botToken: TOKEN,
      apiBase: API,
      fetch,
      channel,
      gateway,
      timeoutSec: 5,
    });

    expect(await poller.pollOnce()).toEqual({
      received: 2,
      accepted: 2,
      duplicates: 0,
      skipped: 0,
      invalid: 0,
    });
    expect(poller.offset).toBe(800000012);
    await poller.pollOnce();
    expect(poller.offset).toBe(800000013);
    await poller.pollOnce();
    expect(poller.offset).toBe(800000013);

    expect(calls[0]).toMatchObject({
      url: `${API}/bot${TOKEN}/getUpdates`,
      body: { timeout: 5, allowed_updates: ["message", "callback_query"] },
    });
    expect(calls[0]?.body).not.toHaveProperty("offset");
    expect(calls.slice(1).map((c) => c.body.offset)).toEqual([800000012, 800000013]);
    expect(gateway.calls).toEqual([
      { channel: "telegram", ids: ["800000010", "800000011"] },
      { channel: "telegram", ids: ["800000012"] },
    ]);
  });

  it("no re-acepta updates repetidos por Telegram", async () => {
    const { fetch } = batches([u10, u11], [u11, u12]);
    const gateway = new FakeGateway();
    const poller = new TelegramPoller({ botToken: TOKEN, apiBase: API, fetch, channel, gateway });
    await poller.pollOnce();
    expect(await poller.pollOnce()).toMatchObject({ received: 2, accepted: 1, skipped: 1 });
    expect(gateway.calls[1]?.ids).toEqual(["800000012"]);
  });

  it("salta updates inválidos sin atascarse", async () => {
    const { fetch } = batches([{ update_id: 800000020, message: { chat: "x" } }, u12]);
    const gateway = new FakeGateway();
    const poller = new TelegramPoller({ botToken: TOKEN, apiBase: API, fetch, channel, gateway });
    expect(await poller.pollOnce()).toMatchObject({ accepted: 1, invalid: 1 });
    expect(poller.offset).toBe(800000021);
  });

  it("si getUpdates falla lanza sin el token y no avanza el offset", async () => {
    const { fetch } = recordingFetch(() => ({
      status: 409,
      json: {
        ok: false,
        error_code: 409,
        description: "Conflict: can't use getUpdates method while webhook is active",
      },
    }));
    const poller = new TelegramPoller({
      botToken: TOKEN,
      apiBase: API,
      fetch,
      channel,
      gateway: new FakeGateway(),
    });
    const err = await poller.pollOnce().catch((e: unknown) => e);
    expect(String(err)).toMatch(/409.*webhook is active/);
    expect(String(err)).not.toContain(TOKEN);
    expect(poller.offset).toBeUndefined();
  });

  it("start/stop: el bucle procesa y se detiene", async () => {
    const { fetch, calls } = batches([u10], [u11]);
    const gateway = new FakeGateway();
    const poller = new TelegramPoller({
      botToken: TOKEN,
      apiBase: API,
      fetch,
      channel,
      gateway,
      retryDelayMs: 1,
    });
    poller.start();
    expect(poller.running).toBe(true);
    await expect.poll(() => gateway.calls.length).toBe(2);
    await poller.stop();
    expect(poller.running).toBe(false);
    const n = calls.length;
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.length).toBe(n);
  });

  it("deleteWebhook llama al método de la Bot API", async () => {
    const { fetch, calls } = recordingFetch();
    const poller = new TelegramPoller({
      botToken: TOKEN,
      apiBase: API,
      fetch,
      channel,
      gateway: new FakeGateway(),
    });
    await poller.deleteWebhook(true);
    expect(calls).toEqual([
      expect.objectContaining({ api: "deleteWebhook", body: { drop_pending_updates: true } }),
    ]);
  });
});
