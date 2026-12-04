import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeLlm } from "@bot-gateway/agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultWidgetPath, exportDemo, SCRIPT, toSnake } from "../src/index.ts";

let dir: string;
const read = async (rel: string) => JSON.parse(await readFile(join(dir, rel), "utf8"));
const CHANNELS = ["sim", "telegram", "whatsapp", "slack", "discord", "web"];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "bot-gateway-demo-"));
  await exportDemo({
    outDir: dir,
    llm: new FakeLlm(),
    source: "synthetic",
    widgetPath: defaultWidgetPath(),
  });
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("demo export (CONTRATO-DEMO)", () => {
  it("manifest con items de conversación, traza y widget, source honesto", async () => {
    const m = await read("manifest.json");
    expect(m.project).toBe("bot-gateway");
    expect(m.repo_url).toBeNull();
    expect(m.items).toHaveLength(CHANNELS.length * 2 + 1);
    for (const item of m.items) expect(item.source).toBe("synthetic");
    expect(JSON.stringify(m)).not.toMatch(/"source":\s*"(live|claude|gemini)/i);
  });

  it("el mismo agente en 6 canales, con memoria y handoff al final", async () => {
    for (const ch of CHANNELS) {
      const c = await read(`conversations/${ch}-demo-ana.json`);
      const said = c.turns
        .filter((t: { role: string }) => t.role === "assistant")
        .map((t: { text: string }) => t.text);
      expect(said).toHaveLength(SCRIPT.length);
      expect(said[2]).toBe("Te llamas Ana.");
      expect(c.mode_after).toBe("human");
      expect(c.turns[0].webhook.response.status).toBe(200);
      for (const t of c.turns.filter((x: { role: string }) => x.role === "assistant")) {
        expect(t.outbound.length).toBeGreaterThan(0);
      }
    }
  });

  it("trazas en el formato común con costo 0 y equivalente Haiku 5.5 con fuente", async () => {
    const t = await read("traces/whatsapp-demo-ana.json");
    expect(t.steps.some((s: { type: string }) => s.type === "llm")).toBe(true);
    expect(t.metrics.cost_usd_estimated).toBe(0);
    expect(t.metrics.equivalent_if_claude_haiku_5_5_usd_estimated).toBeGreaterThan(0);
    expect(t.metrics.equivalent_price_source).toMatch(/pricing/);
  });

  it("no exporta tokens, firmas ni contexto de respuesta", async () => {
    const all = await Promise.all(
      CHANNELS.map((ch) => readFile(join(dir, `conversations/${ch}-demo-ana.json`), "utf8")),
    );
    const text = all.join("\n");
    expect(text).not.toMatch(/DEMO_fake_token|xoxb-demo|DEMO_FAKE_ACCESS_TOKEN|interaction_token/);
    expect(text).not.toMatch(/sha256=[0-9a-f]{64}|v0=[0-9a-f]{64}|v1=[0-9a-f]{64}/);
  });

  it("copia el widget y toSnake solo cambia claves", async () => {
    expect(await readFile(join(dir, "widget/widget.js"), "utf8")).toContain("bot-gateway-chat");
    expect(toSnake({ contactId: "x", parts: [{ mimeType: "a" }] })).toEqual({
      contact_id: "x",
      parts: [{ mime_type: "a" }],
    });
  });
});
