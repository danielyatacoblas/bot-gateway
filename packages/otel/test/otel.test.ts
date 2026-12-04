import { FakeLlm, SimpleAgent } from "@bot-gateway/agent";
import { SimChannel, signSimRequest } from "@bot-gateway/channel-sim";
import { Gateway, SqliteBackend } from "@bot-gateway/core";
import { afterEach, describe, expect, it } from "vitest";
import { setupTracing, type Tracing, tracingFromEnv } from "../src/index.ts";

const SECRET = "o".repeat(32);
let tracing: Tracing | undefined;
afterEach(async () => {
  await tracing?.shutdown();
  tracing = undefined;
});

describe("trazas del gateway", () => {
  it("registra un span por llamada al agente con gen_ai.* y sin texto del usuario", async () => {
    tracing = setupTracing({ exporter: "memory" });
    const db = new SqliteBackend({ path: ":memory:" });
    const gw = new Gateway({
      store: db,
      queue: db,
      agent: new SimpleAgent({ llm: new FakeLlm() }),
      channels: [new SimChannel({ secret: SECRET })],
    });
    const now = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      updates: [{ update_id: "t1", date: now, user: { id: "ana" }, text: "mi DNI es 12345678" }],
    });
    expect(
      gw.handleWebhook("sim", { rawBody: body, headers: signSimRequest(SECRET, body, now) }).status,
    ).toBe(200);
    await gw.drain();

    const spans = tracing.memory?.getFinishedSpans() ?? [];
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toBe("bot_gateway.agent");
    expect(span.attributes).toMatchObject({
      "bot_gateway.channel": "sim",
      "bot_gateway.conversation_id": "sim:ana",
      "gen_ai.provider.name": "fake",
      "gen_ai.request.model": "fake",
    });
    expect(JSON.stringify(span.attributes)).not.toContain("12345678");
    db.close();
  });

  it("tracingFromEnv: none por defecto y rechaza valores desconocidos", async () => {
    tracing = tracingFromEnv({});
    expect(tracing.memory).toBeUndefined();
    expect(() => tracingFromEnv({ OTEL_TRACES_EXPORTER: "zipkin" })).toThrow(/inválido/);
  });
});
