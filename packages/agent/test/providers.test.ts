import type { FetchLike, InboundMessage } from "@bot-gateway/core";
import { describe, expect, it } from "vitest";
import { HttpAgent } from "../src/http-agent.ts";
import { OllamaLlm, ollamaAvailable, stripThinking } from "../src/ollama.ts";

type Call = { url: string; init: RequestInit };

function fakeFetch(status: number, body: unknown, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
}

const message: InboundMessage = {
  id: "1",
  channel: "sim",
  contactId: "sim:u1",
  conversationId: "sim:u1",
  receivedAt: "2027-01-01T00:00:00Z",
  parts: [{ type: "text", text: "hola" }],
  replyContext: { interaction_token: "secreto-corto" },
  raw: { telefono: "+51999" },
};

describe("OllamaLlm (fetch simulado)", () => {
  it("llama a /api/chat sin streaming, con system primero, y mide tokens", async () => {
    const calls: Call[] = [];
    const llm = new OllamaLlm({
      model: "deepseek-r1:8b",
      fetch: fakeFetch(
        200,
        {
          message: { content: "<think>razono</think>Hola Ana" },
          prompt_eval_count: 30,
          eval_count: 5,
        },
        calls,
      ),
    });
    const res = await llm.complete({
      system: "sys",
      messages: [{ role: "user", content: "hola" }],
    });
    expect(res).toEqual({
      text: "Hola Ana",
      usage: { model: "deepseek-r1:8b", provider: "ollama", inputTokens: 30, outputTokens: 5 },
    });
    expect(calls[0]?.url).toBe("http://localhost:11434/api/chat");
    const body = JSON.parse(String(calls[0]?.init.body));
    expect(body.stream).toBe(false);
    expect(body.messages[0]).toEqual({ role: "system", content: "sys" });
  });

  it("errores HTTP y respuestas sin contenido lanzan", async () => {
    await expect(
      new OllamaLlm({ fetch: fakeFetch(500, {}) }).complete({ system: "s", messages: [] }),
    ).rejects.toThrow("500");
    await expect(
      new OllamaLlm({ fetch: fakeFetch(200, {}) }).complete({ system: "s", messages: [] }),
    ).rejects.toThrow(/message.content/);
  });

  it("stripThinking y ollamaAvailable", async () => {
    expect(stripThinking("<think>a\nb</think>\n ok")).toBe("ok");
    expect(await ollamaAvailable("http://x", fakeFetch(200, {}))).toBe(true);
    expect(
      await ollamaAvailable("http://x", async () => {
        throw new Error("ECONNREFUSED");
      }),
    ).toBe(false);
  });
});

describe("HttpAgent", () => {
  it("envía mensaje e historial sin payload crudo ni tokens de respuesta", async () => {
    const calls: Call[] = [];
    const agent = new HttpAgent({
      url: "http://localhost:9000/agent",
      fetch: fakeFetch(200, { parts: [{ type: "text", text: "hola" }] }, calls),
    });
    const out = await agent.respond({ message, history: [] });
    expect(out.parts).toEqual([{ type: "text", text: "hola" }]);
    expect(out.usage?.provider).toBe("http");
    const sent = String(calls[0]?.init.body);
    expect(sent).not.toContain("+51999");
    expect(sent).not.toContain("secreto-corto");
  });

  it("rechaza http no local, respuestas inválidas y partes no permitidas", async () => {
    expect(() => new HttpAgent({ url: "http://agente.example.com/x" })).toThrow(/https/);
    const bad = (body: unknown) =>
      new HttpAgent({ url: "https://a.example.com", fetch: fakeFetch(200, body) }).respond({
        message,
        history: [],
      });
    await expect(bad({})).rejects.toThrow(/inválida/);
    await expect(
      bad({ parts: [{ type: "image", url: "javascript:alert(1)", mime: "x" }] }),
    ).rejects.toThrow(/inválida/);
    await expect(
      new HttpAgent({ url: "https://a.example.com", fetch: fakeFetch(503, {}) }).respond({
        message,
        history: [],
      }),
    ).rejects.toThrow("503");
  });
});
