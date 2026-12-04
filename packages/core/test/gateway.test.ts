import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Agent, AgentInput, ChannelAdapter } from "../src/contracts.ts";
import { Gateway, SYSTEM_TEXT } from "../src/gateway.ts";
import type { Channel, InboundMessage, OutboundMessage } from "../src/message.ts";
import { signV1, verifyV1 } from "../src/signature.ts";
import { SqliteBackend } from "../src/sqlite.ts";

const SECRET = "k".repeat(32);

/** Canal mínimo de prueba: cuerpo `{id, user, text}` firmado con v1. */
class TestChannel implements ChannelAdapter {
  constructor(readonly name: Channel = "web") {}
  readonly capabilities = {
    maxButtons: 0,
    image: false,
    audio: false,
    location: false,
    maxTextLength: 100,
  };
  readonly sent: OutboundMessage[] = [];
  failSends = 0;

  verify(req: { rawBody: string; headers: Record<string, string | undefined> }, nowSec: number) {
    return verifyV1({
      secret: SECRET,
      rawBody: req.rawBody,
      signature: req.headers["x-sig"],
      timestamp: req.headers["x-ts"],
      now: nowSec,
    });
  }
  parse(rawBody: string): InboundMessage[] {
    const b = JSON.parse(rawBody) as { id: string; user: string; text: string };
    if (typeof b.id !== "string") throw new Error("sin id");
    return [
      {
        id: b.id,
        channel: this.name,
        contactId: `${this.name}:${b.user}`,
        conversationId: `${this.name}:${b.user}`,
        receivedAt: "2027-01-01T00:00:00Z",
        parts: [{ type: "text", text: b.text }],
      },
    ];
  }
  async send(msg: OutboundMessage) {
    if (this.failSends > 0) {
      this.failSends--;
      throw new Error("canal caído");
    }
    this.sent.push(msg);
  }
}

class EchoAgent implements Agent {
  readonly inputs: AgentInput[] = [];
  failNext = 0;
  async respond(input: AgentInput) {
    this.inputs.push(input);
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("LLM caído");
    }
    const text = input.message.parts[0]?.type === "text" ? input.message.parts[0].text : "";
    return {
      parts: [
        { type: "text" as const, text: `eco: ${text}` },
        {
          type: "buttons" as const,
          text: "¿Algo más?",
          options: [
            { id: "s", label: "Sí" },
            { id: "n", label: "No" },
          ],
        },
      ],
      usage: { model: "eco", inputTokens: 1, outputTokens: 1 },
    };
  }
}

let now = 1_800_000_000_000;
let db: SqliteBackend;
let channel: TestChannel;
let agent: EchoAgent;
let gw: Gateway;

function req(body: object, opts: { secret?: string; tsSec?: number } = {}) {
  const rawBody = JSON.stringify(body);
  const ts = opts.tsSec ?? Math.floor(now / 1000);
  return {
    rawBody,
    headers: { "x-ts": String(ts), "x-sig": signV1(opts.secret ?? SECRET, ts, rawBody) },
  };
}

beforeEach(() => {
  db = new SqliteBackend({ path: ":memory:", maxAttempts: 3, baseBackoffMs: 10 });
  channel = new TestChannel();
  agent = new EchoAgent();
  gw = new Gateway({ store: db, queue: db, agent, channels: [channel], clock: () => now });
});
afterEach(() => db.close());

describe("webhook", () => {
  it("acepta un evento firmado y lo encola sin llamar al agente", () => {
    const res = gw.handleWebhook("web", req({ id: "e1", user: "u1", text: "hola" }));
    expect(res).toEqual({ status: 200, body: { ok: true, accepted: 1, duplicates: 0 } });
    expect(agent.inputs).toHaveLength(0);
    expect(db.count("inbound", "pending")).toBe(1);
  });

  it("firma inválida da 401 y no encola nada", () => {
    const res = gw.handleWebhook(
      "web",
      req({ id: "e1", user: "u1", text: "hola" }, { secret: "z".repeat(32) }),
    );
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "firma inválida" });
    expect(db.count("inbound", "pending")).toBe(0);
  });

  it("timestamp viejo da 401", () => {
    const res = gw.handleWebhook(
      "web",
      req({ id: "e1", user: "u1", text: "hola" }, { tsSec: Math.floor(now / 1000) - 3600 }),
    );
    expect(res.status).toBe(401);
  });

  it("canal desconocido da 404 y payload roto firmado da 400", () => {
    expect(gw.handleWebhook("telegram", req({})).status).toBe(404);
    expect(gw.handleWebhook("web", req({ nada: true })).status).toBe(400);
  });

  it("dos eventos iguales producen una sola respuesta", async () => {
    const body = { id: "e1", user: "u1", text: "hola" };
    gw.handleWebhook("web", req(body));
    const dup = gw.handleWebhook("web", req(body));
    expect(dup.body).toEqual({ ok: true, accepted: 0, duplicates: 1 });
    await gw.drain();
    expect(agent.inputs).toHaveLength(1);
    expect(channel.sent).toHaveLength(1);
  });

  it("no permite registrar un canal sin verify", () => {
    const bad = { ...channel, verify: undefined } as unknown as ChannelAdapter;
    expect(() => new Gateway({ store: db, queue: db, agent, channels: [bad] })).toThrow(
      /firma es obligatoria/,
    );
  });
});

describe("worker", () => {
  it("responde por el canal con las partes degradadas y guarda memoria", async () => {
    gw.handleWebhook("web", req({ id: "e1", user: "u1", text: "hola" }));
    await gw.drain();
    expect(channel.sent[0]?.parts).toEqual([
      { type: "text", text: "eco: hola" },
      { type: "text", text: "¿Algo más?\n1. Sí\n2. No" },
    ]);
    expect(channel.sent[0]?.replyTo).toBe("e1");

    gw.handleWebhook("web", req({ id: "e2", user: "u1", text: "otra vez" }));
    await gw.drain();
    expect(agent.inputs[1]?.history.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(agent.inputs[1]?.history[0]?.text).toBe("hola");
  });

  it("si el agente falla, reintenta después de la espera", async () => {
    agent.failNext = 1;
    gw.handleWebhook("web", req({ id: "e1", user: "u1", text: "hola" }));
    await gw.drain();
    expect(channel.sent).toHaveLength(0);
    now += 10;
    await gw.drain();
    expect(channel.sent).toHaveLength(1);
    expect(db.history("web:u1", 10)).toHaveLength(2); // sin turnos duplicados
  });

  it("si el envío falla, reintenta el envío sin volver a llamar al agente", async () => {
    channel.failSends = 1;
    gw.handleWebhook("web", req({ id: "e1", user: "u1", text: "hola" }));
    await gw.drain();
    expect(channel.sent).toHaveLength(0);
    now += 10;
    await gw.drain();
    expect(channel.sent).toHaveLength(1);
    expect(agent.inputs).toHaveLength(1);
  });

  it("start() procesa en segundo plano y se detiene limpio", async () => {
    const stop = gw.start({ intervalMs: 5 });
    gw.handleWebhook("web", req({ id: "e1", user: "u1", text: "hola" }));
    await expect.poll(() => channel.sent.length, { timeout: 2_000 }).toBe(1);
    await stop();
  });
});

describe("reglas antes del LLM", () => {
  function gwWith(opts: Partial<ConstructorParameters<typeof Gateway>[0]>) {
    return new Gateway({
      store: db,
      queue: db,
      agent,
      channels: [channel],
      clock: () => now,
      ...opts,
    });
  }
  const send = (g: Gateway, id: string, text: string, user = "u1") =>
    g.handleWebhook("web", req({ id, user, text }));

  it("handoff: pasa a humano, avisa sin LLM y luego el bot calla", async () => {
    send(gw, "e1", "quiero hablar con una persona");
    await gw.drain();
    expect(agent.inputs).toHaveLength(0);
    expect(channel.sent[0]?.parts[0]).toEqual({ type: "text", text: SYSTEM_TEXT.handoff });
    expect(db.conversation("web:u1")?.mode).toBe("human");

    send(gw, "e2", "¿hola?");
    await gw.drain();
    expect(agent.inputs).toHaveLength(0);
    expect(channel.sent).toHaveLength(1);
    expect(db.history("web:u1", 10).at(-1)?.text).toBe("¿hola?");
  });

  it("respuesta humana sale por el canal con el contexto de la última entrada; release devuelve al bot", async () => {
    send(gw, "e1", "hola");
    await gw.drain();
    gw.takeOver("web:u1");
    gw.replyAsHuman("web:u1", "Hola, soy Sofía");
    await gw.drain();
    expect(channel.sent.at(-1)?.parts).toEqual([{ type: "text", text: "Hola, soy Sofía" }]);
    gw.release("web:u1");
    send(gw, "e2", "gracias");
    await gw.drain();
    expect(agent.inputs).toHaveLength(2);
  });

  it("límite de ritmo por contacto: responde sin LLM al pasarse", async () => {
    const g = gwWith({
      rateLimit: {
        perContact: { capacity: 2, refillPerSec: 0 },
        global: { capacity: 100, refillPerSec: 0 },
      },
    });
    for (const id of ["a", "b", "c"]) send(g, id, "hola");
    await g.drain();
    expect(agent.inputs).toHaveLength(2);
    expect(channel.sent.at(-1)?.parts[0]).toEqual({ type: "text", text: SYSTEM_TEXT.rateLimited });
    send(g, "d", "hola", "u2"); // otro contacto no se ve afectado
    await g.drain();
    expect(agent.inputs).toHaveLength(3);
  });

  it("el cubo global es por canal: un canal saturado no silencia a otro", async () => {
    const sim = new TestChannel("sim");
    const g = gwWith({
      channels: [channel, sim],
      rateLimit: {
        perContact: { capacity: 10, refillPerSec: 0 },
        global: { capacity: 2, refillPerSec: 0 },
      },
    });
    for (const [i, u] of ["a", "b", "c"].entries()) send(g, `w${i}`, "hola", u);
    await g.drain();
    expect(channel.sent.at(-1)?.parts[0]).toEqual({ type: "text", text: SYSTEM_TEXT.rateLimited });
    g.handleWebhook("sim", req({ id: "s1", user: "z", text: "hola" }));
    await g.drain();
    expect(sim.sent[0]?.parts[0]).toEqual({ type: "text", text: "eco: hola" });
  });

  it("tope de gasto por conversación corta antes de llamar al LLM", async () => {
    const paid: Agent = {
      async respond() {
        return {
          parts: [{ type: "text", text: "caro" }],
          usage: {
            model: "claude-haiku-5-5",
            provider: "anthropic",
            inputTokens: 1_000_000,
            outputTokens: 0,
          },
        };
      },
    };
    const g = gwWith({ agent: paid, budget: { perConversationUsd: 0.15 } });
    send(g, "a", "uno");
    await g.drain();
    expect(db.conversation("web:u1")?.costUsd).toBeCloseTo(0.1);
    send(g, "b", "dos");
    await g.drain();
    expect(db.conversation("web:u1")?.costUsd).toBeCloseTo(0.2);
    send(g, "c", "tres");
    await g.drain();
    expect(channel.sent.at(-1)?.parts[0]).toEqual({ type: "text", text: SYSTEM_TEXT.overBudget });
    expect(db.conversation("web:u1")?.costUsd).toBeCloseTo(0.2);
  });

  it("tope diario global", async () => {
    const paid: Agent = {
      async respond() {
        return {
          parts: [{ type: "text", text: "x" }],
          usage: {
            model: "claude-sonnet-5-5",
            provider: "anthropic",
            inputTokens: 0,
            outputTokens: 100_000,
          },
        };
      },
    };
    const g = gwWith({ agent: paid, budget: { perDayUsd: 1 } });
    send(g, "a", "uno", "u1");
    await g.drain();
    send(g, "b", "dos", "u2");
    await g.drain();
    expect(channel.sent.at(-1)?.parts[0]).toEqual({ type: "text", text: SYSTEM_TEXT.overBudget });
  });

  it("Ollama y dobles cuestan 0 pero guardan el equivalente Haiku 5.5", async () => {
    const local: Agent = {
      async respond() {
        return {
          parts: [{ type: "text", text: "x" }],
          usage: {
            model: "llama3.2:3b",
            provider: "ollama",
            inputTokens: 1_000_000,
            outputTokens: 0,
          },
        };
      },
    };
    const g = gwWith({ agent: local });
    send(g, "a", "uno");
    await g.drain();
    const c = db.conversation("web:u1")!;
    expect(c.costUsd).toBe(0);
    expect(c.equivalentUsd).toBeCloseTo(0.1);
  });
});
