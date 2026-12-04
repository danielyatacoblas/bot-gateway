import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TurnReply } from "../src/contracts.ts";
import type { InboundMessage } from "../src/message.ts";
import { SqliteBackend } from "../src/sqlite.ts";

const T0 = 1_800_000_000_000;

function inbound(id: string, text = "hola", conv = "sim:u1"): InboundMessage {
  return {
    id,
    channel: "sim",
    contactId: "sim:u1",
    conversationId: conv,
    receivedAt: new Date(T0).toISOString(),
    parts: [{ type: "text", text }],
  };
}

let db: SqliteBackend;
beforeEach(() => {
  db = new SqliteBackend({ path: ":memory:", maxAttempts: 3, baseBackoffMs: 1_000 });
});
afterEach(() => db.close());

describe("idempotencia", () => {
  it("dos eventos iguales encolan un solo trabajo", () => {
    expect(db.acceptInbound(inbound("evt-1"), T0)).toBe(true);
    expect(db.acceptInbound(inbound("evt-1"), T0 + 5)).toBe(false);
    expect(db.count("inbound", "pending")).toBe(1);
  });

  it("el mismo id en otro canal es otro evento", () => {
    db.acceptInbound(inbound("evt-1"), T0);
    expect(db.acceptInbound({ ...inbound("evt-1"), channel: "web" }, T0)).toBe(true);
    expect(db.count("inbound", "pending")).toBe(2);
  });

  it("el duplicado sigue rechazado después de procesar el original", () => {
    db.acceptInbound(inbound("evt-1"), T0);
    const job = db.claim("inbound", T0);
    db.complete(job!.id);
    expect(db.acceptInbound(inbound("evt-1"), T0 + 60_000)).toBe(false);
  });

  it("no persiste el payload crudo", () => {
    db.acceptInbound({ ...inbound("evt-1"), raw: { telefono: "+51999" } }, T0);
    const job = db.claim<InboundMessage>("inbound", T0);
    expect(job?.payload.raw).toBeUndefined();
  });
});

describe("cola", () => {
  it("entrega en orden y no entrega dos veces el mismo trabajo", () => {
    db.acceptInbound(inbound("a"), T0);
    db.acceptInbound(inbound("b"), T0);
    const first = db.claim<InboundMessage>("inbound", T0);
    const second = db.claim<InboundMessage>("inbound", T0);
    expect(first?.payload.id).toBe("a");
    expect(second?.payload.id).toBe("b");
    expect(db.claim("inbound", T0)).toBeUndefined();
  });

  it("reintenta con espera exponencial y marca dead al agotar intentos", () => {
    db.acceptInbound(inbound("a"), T0);
    let job = db.claim("inbound", T0)!;
    expect(db.fail(job.id, "boom", T0)).toBe("pending");
    expect(db.claim("inbound", T0 + 999)).toBeUndefined(); // espera 1 s
    job = db.claim("inbound", T0 + 1_000)!;
    expect(job.attempts).toBe(1);
    expect(db.fail(job.id, "boom", T0 + 1_000)).toBe("pending");
    expect(db.claim("inbound", T0 + 2_999)).toBeUndefined(); // espera 2 s
    job = db.claim("inbound", T0 + 3_000)!;
    expect(db.fail(job.id, "boom", T0 + 3_000)).toBe("dead");
    expect(db.claim("inbound", T0 + 1e9)).toBeUndefined();
    expect(db.count("inbound", "dead")).toBe(1);
  });

  it("recupera trabajos de un worker caído", () => {
    db.acceptInbound(inbound("a"), T0);
    db.claim("inbound", T0);
    expect(db.requeueStale(T0 + 1_000, 5_000)).toBe(0);
    expect(db.requeueStale(T0 + 10_000, 5_000)).toBe(1);
    expect(db.claim("inbound", T0 + 10_000)?.attempts).toBe(1);
  });
});

describe("commitTurn, memoria y conversaciones", () => {
  const reply = (key: string, text = "respuesta", extra: Partial<TurnReply> = {}): TurnReply => ({
    message: {
      channel: "sim",
      conversationId: "sim:u1",
      parts: [{ type: "text", text }],
      idempotencyKey: key,
    },
    text,
    ...extra,
  });

  function turn(id: string, userText: string, r?: TurnReply, nowMs = T0) {
    const msg = { ...inbound(id, userText), replyContext: { chat_id: "42" } };
    db.acceptInbound(msg, nowMs);
    const job = db.claim<InboundMessage>("inbound", nowMs)!;
    db.commitTurn({
      inboundJobId: job.id,
      message: msg,
      userText,
      ...(r ? { reply: r } : {}),
      nowMs,
    });
  }

  it("guarda ambos turnos, encola la respuesta y completa la entrada en una transacción", () => {
    turn(
      "a",
      "me llamo Ana",
      reply("reply:sim:a", "Mucho gusto", {
        usage: { model: "fake", provider: "fake", inputTokens: 10, outputTokens: 3 },
      }),
    );
    expect(db.count("inbound", "done")).toBe(1);
    expect(db.count("outbound", "pending")).toBe(1);
    expect(db.history("sim:u1", 10).map((t) => [t.role, t.text])).toEqual([
      ["user", "me llamo Ana"],
      ["assistant", "Mucho gusto"],
    ]);
  });

  it("sin respuesta (modo humano) solo guarda el turno del usuario", () => {
    turn("a", "hola");
    expect(db.count("inbound", "done")).toBe(1);
    expect(db.count("outbound", "pending")).toBe(0);
    expect(db.history("sim:u1", 10)).toHaveLength(1);
  });

  it("la respuesta es idempotente por clave", () => {
    turn("a", "x", reply("misma"));
    turn("b", "x", reply("misma"));
    expect(db.count("outbound", "pending")).toBe(1);
  });

  it("history devuelve los últimos N en orden cronológico y separa conversaciones", () => {
    for (let i = 0; i < 4; i++) turn(`m${i}`, `t${i}`, reply(`r${i}`, `r${i}`), T0 + i);
    expect(db.history("sim:u1", 3).map((t) => t.text)).toEqual(["r2", "t3", "r3"]);
    expect(db.history("sim:otro", 10)).toEqual([]);
  });

  it("acumula costo y equivalente por conversación y por día", () => {
    turn("a", "x", reply("r1", "y", { costUsd: 0.002, equivalentUsd: 0.001 }), T0);
    turn("b", "x", reply("r2", "y", { costUsd: 0.003, equivalentUsd: 0.001 }), T0 + 10);
    const c = db.conversation("sim:u1")!;
    expect(c.costUsd).toBeCloseTo(0.005);
    expect(c.equivalentUsd).toBeCloseTo(0.002);
    expect(c.turns).toBe(4);
    expect(c.replyContext).toEqual({ chat_id: "42" });
    expect(db.costSince(T0 + 5)).toBeCloseTo(0.003);
    expect(db.listConversations(10).map((x) => x.id)).toEqual(["sim:u1"]);
  });

  it("modo humano y respuesta humana", () => {
    turn("a", "hola", reply("r1"));
    db.setMode("sim:u1", "human", T0 + 1);
    expect(db.conversation("sim:u1")?.mode).toBe("human");
    db.commitReply({ reply: reply("h1", "Hola, soy Sofía"), nowMs: T0 + 2 });
    expect(db.history("sim:u1", 10).at(-1)?.text).toBe("Hola, soy Sofía");
    expect(db.count("outbound", "pending")).toBe(2);
    expect(() => db.setMode("sim:nadie", "human", T0)).toThrow(/no existe/);
  });
});
