import { signSimRequest } from "@bot-gateway/channel-sim";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { clientIp, createApp } from "../src/app.ts";
import { buildLlm, buildRuntime, loadConfig, type Runtime } from "../src/runtime.ts";

const SECRET = "w".repeat(40);
let rt: Runtime;
afterEach(() => rt?.store.close());

function setup() {
  rt = buildRuntime({ dbPath: ":memory:", llmProvider: "fake", simSecret: SECRET });
  return createApp(rt.gateway, { maxBodyBytes: 2_000 });
}

function post(app: ReturnType<typeof createApp>, body: string, headers: Record<string, string>) {
  return app.request("/webhooks/sim", { method: "POST", body, headers });
}

const update = (id: string) =>
  JSON.stringify({
    updates: [
      { update_id: id, date: Math.floor(Date.now() / 1000), user: { id: "ana" }, text: "hola" },
    ],
  });

describe("servidor HTTP", () => {
  it("/health lista los canales", async () => {
    const res = await setup().request("/health");
    expect(await res.json()).toEqual({ ok: true, channels: ["sim"] });
  });

  it("webhook firmado da 200 y encola", async () => {
    const app = setup();
    const body = update("e1");
    const res = await post(app, body, signSimRequest(SECRET, body, Math.floor(Date.now() / 1000)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accepted: 1, duplicates: 0 });
  });

  it("webhook sin firma o con firma mala da 401", async () => {
    const app = setup();
    const body = update("e1");
    expect((await post(app, body, { "content-type": "application/json" })).status).toBe(401);
    const wrong = signSimRequest("otro".repeat(10), body, Math.floor(Date.now() / 1000));
    const res = await post(app, body, wrong);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "firma inválida" });
    expect(rt.store.count("inbound", "pending")).toBe(0);
  });

  it("la firma se calcula sobre los bytes crudos: re-serializar el JSON la rompe", async () => {
    const app = setup();
    const body = update("e1");
    const headers = signSimRequest(SECRET, body, Math.floor(Date.now() / 1000));
    const reformatted = JSON.stringify(JSON.parse(body), null, 2);
    expect((await post(app, reformatted, headers)).status).toBe(401);
  });

  it("cuerpo demasiado grande da 413 y canal desconocido 404", async () => {
    const app = setup();
    const big = "x".repeat(3_000);
    expect(
      (await post(app, big, signSimRequest(SECRET, big, Math.floor(Date.now() / 1000)))).status,
    ).toBe(413);
    expect((await app.request("/webhooks/telegram", { method: "POST", body: "{}" })).status).toBe(
      404,
    );
    expect((await app.request("/nada")).status).toBe(404);
  });
});

describe("panel y canal web montados", () => {
  it("panel sin credenciales da 401 (no 500) y con ellas responde", async () => {
    rt = buildRuntime({ dbPath: ":memory:", llmProvider: "fake", simSecret: SECRET });
    const password = "x".repeat(40);
    const app = createApp(rt.gateway, { panel: { store: rt.store, password } });
    expect((await app.request("/panel")).status).toBe(401);
    const auth = `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
    expect((await app.request("/panel", { headers: { authorization: auth } })).status).toBe(200);
  });

  it("monta /web/session con lista blanca y límite por IP", async () => {
    rt = buildRuntime({
      dbPath: ":memory:",
      llmProvider: "fake",
      env: { WEB_SESSION_SECRET: "w".repeat(40), WEB_ALLOWED_ORIGINS: "http://localhost:5173" },
    });
    const app = createApp(rt.gateway, { ...(rt.web ? { web: rt.web } : {}) });
    const ask = (origin: string) =>
      app.request("/web/session", {
        method: "POST",
        headers: { origin, "x-forwarded-for": "1.2.3.4" },
      });
    expect((await ask("https://evil.example")).status).toBe(403);
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await ask("http://localhost:5173")).status);
    expect(codes.slice(0, 9).every((c) => c === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });
});

describe("clientIp", () => {
  it("ignora X-Forwarded-For sin proxy declarado y usa el último salto con proxy", async () => {
    const probe = (trust: boolean) => {
      const app = new Hono();
      app.get("/ip", (c) => c.text(clientIp(c, trust)));
      return app.request("/ip", { headers: { "x-forwarded-for": "6.6.6.6, 10.0.0.9" } });
    };
    expect(await (await probe(false)).text()).toBe("desconocida");
    expect(await (await probe(true)).text()).toBe("10.0.0.9");
  });
});

describe("configuración", () => {
  it("sin canales no arranca; un secreto débil tampoco", () => {
    expect(() => buildRuntime({ dbPath: ":memory:", llmProvider: "fake" })).toThrow(/ningún canal/);
    expect(() => loadConfig({ SIM_WEBHOOK_SECRET: "corto" })).toThrow(/SIM_WEBHOOK_SECRET/);
  });

  it("usa el LLM falso por defecto y valida el proveedor", () => {
    expect(loadConfig({ SIM_WEBHOOK_SECRET: SECRET })).toMatchObject({
      llmProvider: "fake",
      port: 8787,
    });
    expect(() => loadConfig({ SIM_WEBHOOK_SECRET: SECRET, LLM_PROVIDER: "openai" })).toThrow(
      /LLM_PROVIDER/,
    );
  });

  it("Claude queda pendiente sin ALLOW_PAID_LLM y con topes por defecto si se habilita", () => {
    expect(() => loadConfig({ LLM_PROVIDER: "claude" })).toThrow(/pendiente: requiere gasto/);
    expect(() => buildLlm("claude", {})).toThrow(/pendiente: requiere gasto/);
    const cfg = loadConfig({ LLM_PROVIDER: "claude", ALLOW_PAID_LLM: "true" });
    expect(cfg.budget).toEqual({ perConversationUsd: 0.05, perDayUsd: 1 });
  });

  it("Ollama y agente http se configuran sin gasto", () => {
    expect(buildLlm("ollama", { OLLAMA_MODEL: "qwen2.5:3b" })).toMatchObject({
      model: "qwen2.5:3b",
    });
    expect(() => loadConfig({ LLM_PROVIDER: "http" })).toThrow(/AGENT_HTTP_URL/);
  });

  it("registra los canales reales cuyo entorno está completo y rechaza los a medias", () => {
    const env = {
      TELEGRAM_BOT_TOKEN: "123456:ABC-fake-token-for-tests",
      TELEGRAM_WEBHOOK_SECRET: "t".repeat(32),
      SLACK_BOT_TOKEN: "xoxb-fake",
      SLACK_SIGNING_SECRET: "s".repeat(32),
    };
    const local = buildRuntime({ dbPath: ":memory:", llmProvider: "fake", env });
    expect(local.gateway.channelNames().sort()).toEqual(["slack", "telegram"]);
    local.store.close();
    expect(() =>
      buildRuntime({ dbPath: ":memory:", llmProvider: "fake", env: { SLACK_BOT_TOKEN: "xoxb-x" } }),
    ).toThrow();
  });
});
