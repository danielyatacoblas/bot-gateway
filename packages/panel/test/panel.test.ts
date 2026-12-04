import { FakeLlm, SimpleAgent } from "@bot-gateway/agent";
import { SimChannel, signSimRequest } from "@bot-gateway/channel-sim";
import { Gateway, SqliteBackend } from "@bot-gateway/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { panelRoutes } from "../src/index.ts";

const SECRET = "p".repeat(32);
const PASSWORD = "contraseña-del-panel-de-32-chars!";
const AUTH = { authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}` };
const ORIGIN = "http://localhost";

let db: SqliteBackend;
let sim: SimChannel;
let gw: Gateway;
let app: ReturnType<typeof panelRoutes>;

async function userSays(id: string, text: string) {
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    updates: [{ update_id: id, date: now, user: { id: "ana" }, text }],
  });
  gw.handleWebhook("sim", { rawBody: body, headers: signSimRequest(SECRET, body, now) });
  await gw.drain();
}

const form = (data: Record<string, string>, origin = ORIGIN) => ({
  method: "POST",
  headers: { ...AUTH, origin, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(data).toString(),
});

beforeEach(() => {
  db = new SqliteBackend({ path: ":memory:" });
  sim = new SimChannel({ secret: SECRET });
  gw = new Gateway({
    store: db,
    queue: db,
    agent: new SimpleAgent({ llm: new FakeLlm() }),
    channels: [sim],
  });
  app = panelRoutes({ gateway: gw, store: db, password: PASSWORD, allowedOrigins: [ORIGIN] });
});
afterEach(() => db.close());

describe("panel", () => {
  it("exige contraseña fuerte y autenticación", async () => {
    expect(() => panelRoutes({ gateway: gw, store: db, password: "corta" })).toThrow(
      /PANEL_PASSWORD/,
    );
    expect((await app.request("/panel")).status).toBe(401);
    expect((await app.request("/panel/api/conversations")).status).toBe(401);
  });

  it("lista conversaciones con costo y escapa el HTML", async () => {
    await userSays("1", "<script>alert(1)</script>");
    const res = await app.request("/panel/c/sim%3Aana", { headers: AUTH });
    const page = await res.text();
    expect(res.status).toBe(200);
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain("&lt;script&gt;");
    const list = await (await app.request("/panel", { headers: AUTH })).text();
    expect(list).toContain("sim:ana");
    expect(list).toContain("equivalente si fuera Claude Haiku 5.5");
  });

  it("tomar, responder como humano y devolver al bot", async () => {
    await userSays("1", "hola");
    expect((await app.request("/panel/c/sim%3Aana/reply", form({ text: "x" }))).status).toBe(409);
    expect((await app.request("/panel/c/sim%3Aana/take", form({}))).status).toBe(303);
    expect(db.conversation("sim:ana")?.mode).toBe("human");
    expect(
      (await app.request("/panel/c/sim%3Aana/reply", form({ text: "Hola, soy Sofía" }))).status,
    ).toBe(303);
    await gw.drain();
    expect(sim.sent.get("sim:ana")?.at(-1)?.parts).toEqual([
      { type: "text", text: "Hola, soy Sofía" },
    ]);
    await app.request("/panel/c/sim%3Aana/release", form({}));
    expect(db.conversation("sim:ana")?.mode).toBe("bot");
  });

  it("prohíbe enmarcar el panel (clickjacking) y no cachea", async () => {
    for (const path of ["/panel", "/panel/api/conversations"]) {
      const res = await app.request(path, { headers: AUTH });
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("rechaza formularios de otro origen (CSRF)", async () => {
    await userSays("1", "hola");
    const res = await app.request("/panel/c/sim%3Aana/take", form({}, "https://atacante.example"));
    expect(res.status).toBe(403);
    expect(db.conversation("sim:ana")?.mode).toBe("bot");
  });

  it("API JSON y exportación JSONL sin contexto de respuesta", async () => {
    await userSays("1", "hola");
    const convs = (await (
      await app.request("/panel/api/conversations", { headers: AUTH })
    ).json()) as { id: string }[];
    expect(convs[0]?.id).toBe("sim:ana");
    expect(convs[0]).not.toHaveProperty("replyContext");
    const jsonl = await (await app.request("/panel/api/export.jsonl", { headers: AUTH })).text();
    const row = JSON.parse(jsonl.trim().split("\n")[0]!);
    expect(row.turns).toHaveLength(2);
    expect(row).not.toHaveProperty("replyContext");
  });
});
