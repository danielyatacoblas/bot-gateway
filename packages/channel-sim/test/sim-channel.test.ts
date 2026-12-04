import { describe, expect, it } from "vitest";
import {
  SIM_SIGNATURE_HEADER,
  SIM_TIMESTAMP_HEADER,
  SimChannel,
  signSimRequest,
} from "../src/index.ts";

const SECRET = "q".repeat(32);
const NOW = 1_800_000_000;

describe("SimChannel", () => {
  const ch = new SimChannel({ secret: SECRET });

  it("no arranca sin secreto suficiente", () => {
    expect(() => new SimChannel({ secret: "" })).toThrow(/SIM_WEBHOOK_SECRET/);
  });

  it("verifica la firma del simulador", () => {
    const body = '{"updates":[]}';
    const headers = signSimRequest(SECRET, body, NOW);
    expect(ch.verify({ rawBody: body, headers }, NOW)).toEqual({ ok: true });
    expect(
      ch.verify({ rawBody: body, headers: { ...headers, [SIM_SIGNATURE_HEADER]: "v1=00" } }, NOW)
        .ok,
    ).toBe(false);
    expect(
      ch.verify({ rawBody: body, headers: { [SIM_TIMESTAMP_HEADER]: String(NOW) } }, NOW).ok,
    ).toBe(false);
  });

  it("normaliza un lote de actualizaciones", () => {
    const out = ch.parse(
      JSON.stringify({
        updates: [
          { update_id: "u-1", date: NOW, user: { id: "ana" }, text: "hola" },
          {
            update_id: "u-2",
            date: NOW,
            user: { id: "ana" },
            chat_id: "grupo-1",
            button_reply: { id: "s", label: "Sí" },
          },
        ],
      }),
    );
    expect(out).toEqual([
      {
        id: "u-1",
        channel: "sim",
        contactId: "sim:ana",
        conversationId: "sim:ana",
        receivedAt: new Date(NOW * 1000).toISOString(),
        parts: [{ type: "text", text: "hola" }],
      },
      {
        id: "u-2",
        channel: "sim",
        contactId: "sim:ana",
        conversationId: "sim:grupo-1",
        receivedAt: new Date(NOW * 1000).toISOString(),
        parts: [{ type: "button_reply", id: "s", label: "Sí" }],
      },
    ]);
  });

  it.each([
    ["sin updates", {}],
    ["lote vacío", { updates: [] }],
    [
      "id con caracteres raros",
      { updates: [{ update_id: "a b", date: NOW, user: { id: "x" }, text: "t" }] },
    ],
    ["sin contenido", { updates: [{ update_id: "a", date: NOW, user: { id: "x" } }] }],
    [
      "texto demasiado largo",
      { updates: [{ update_id: "a", date: NOW, user: { id: "x" }, text: "x".repeat(4097) }] },
    ],
    [
      "fecha no numérica",
      { updates: [{ update_id: "a", date: "hoy", user: { id: "x" }, text: "t" }] },
    ],
  ])("rechaza payload inválido: %s", (_name, payload) => {
    expect(() => ch.parse(JSON.stringify(payload))).toThrow(/payload sim inválido/);
  });

  it("send guarda por conversación y avisa al callback", async () => {
    const seen: string[] = [];
    const c = new SimChannel({ secret: SECRET, onSend: (m) => void seen.push(m.conversationId) });
    await c.send({
      channel: "sim",
      conversationId: "sim:ana",
      parts: [{ type: "text", text: "x" }],
      idempotencyKey: "k",
    });
    expect(c.sent.get("sim:ana")).toHaveLength(1);
    expect(seen).toEqual(["sim:ana"]);
  });
});
