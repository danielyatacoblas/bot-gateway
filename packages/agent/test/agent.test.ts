import type Anthropic from "@anthropic-ai/sdk";
import type { InboundMessage, Turn } from "@bot-gateway/core";
import { describe, expect, it } from "vitest";
import { ClaudeLlm, DEFAULT_CLAUDE_MODEL, type MessagesApi, REFUSAL_TEXT } from "../src/claude.ts";
import { FakeLlm } from "../src/fake.ts";
import { DEFAULT_SYSTEM_PROMPT, SimpleAgent, toLlmMessages } from "../src/simple-agent.ts";

const msg = (text: string): InboundMessage => ({
  id: "1",
  channel: "sim",
  contactId: "sim:u1",
  conversationId: "sim:u1",
  receivedAt: "2027-01-01T00:00:00Z",
  parts: [{ type: "text", text }],
});
const turn = (role: Turn["role"], text: string): Turn => ({
  role,
  text,
  at: "2027-01-01T00:00:00Z",
});

/** Doble del SDK: guarda la petición y devuelve una respuesta fija. Nunca toca la red. */
function mockMessages(
  response: Partial<Anthropic.Message>,
): MessagesApi & { calls: Anthropic.MessageCreateParamsNonStreaming[] } {
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  return {
    calls,
    async create(params) {
      calls.push(params);
      return {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: DEFAULT_CLAUDE_MODEL,
        stop_reason: "end_turn",
        content: [],
        usage: { input_tokens: 42, output_tokens: 7 },
        ...response,
      } as Anthropic.Message;
    },
  };
}

describe("SimpleAgent", () => {
  it("manda historial + mensaje actual al LLM y devuelve texto con uso", async () => {
    const llm = new FakeLlm();
    const agent = new SimpleAgent({ llm });
    const out = await agent.respond({
      message: msg("¿cómo me llamo?"),
      history: [turn("user", "me llamo Ana"), turn("assistant", "Mucho gusto, Ana.")],
    });
    expect(out.parts).toEqual([{ type: "text", text: "Te llamas Ana." }]);
    expect(out.usage?.model).toBe("fake");
    expect(llm.calls[0]?.system).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(llm.calls[0]?.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  it("toLlmMessages empieza en user y une roles seguidos", () => {
    expect(
      toLlmMessages([
        { role: "assistant", content: "a0" },
        { role: "user", content: "u1" },
        { role: "user", content: "u2" },
        { role: "assistant", content: "a1" },
      ]),
    ).toEqual([
      { role: "user", content: "u1\nu2" },
      { role: "assistant", content: "a1" },
    ]);
  });
});

describe("ClaudeLlm (SDK simulado)", () => {
  it("usa Haiku 5.5, effort low, el system y el historial", async () => {
    const messages = mockMessages({
      content: [{ type: "text", text: "Hola Ana", citations: null } as Anthropic.TextBlock],
    });
    const llm = new ClaudeLlm({ messages });
    const res = await llm.complete({
      system: "sys",
      messages: [
        { role: "user", content: "me llamo Ana" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "hola" },
      ],
    });
    expect(res).toEqual({
      text: "Hola Ana",
      usage: {
        model: DEFAULT_CLAUDE_MODEL,
        provider: "anthropic",
        inputTokens: 42,
        outputTokens: 7,
      },
    });
    const sent = messages.calls[0]!;
    expect(sent.model).toBe("claude-haiku-5-5");
    expect(sent.system).toBe("sys");
    expect(sent.output_config).toEqual({ effort: "low" });
    expect(sent.messages).toHaveLength(3);
    expect(sent).not.toHaveProperty("temperature");
  });

  it("ignora bloques que no son texto (thinking)", async () => {
    const messages = mockMessages({
      content: [
        { type: "thinking", thinking: "", signature: "x" } as Anthropic.ThinkingBlock,
        { type: "text", text: "respuesta", citations: null } as Anthropic.TextBlock,
      ],
    });
    expect(
      (
        await new ClaudeLlm({ messages }).complete({
          system: "s",
          messages: [{ role: "user", content: "x" }],
        })
      ).text,
    ).toBe("respuesta");
  });

  it("maneja la negativa del modelo sin romper la conversación", async () => {
    const messages = mockMessages({ stop_reason: "refusal", content: [] });
    const res = await new ClaudeLlm({ messages }).complete({
      system: "s",
      messages: [{ role: "user", content: "x" }],
    });
    expect(res.refused).toBe(true);
    expect(res.text).toBe(REFUSAL_TEXT);
  });

  it("propaga errores del SDK para que la cola reintente", async () => {
    const messages: MessagesApi = {
      create: async () => {
        throw new Error("429");
      },
    };
    await expect(
      new ClaudeLlm({ messages }).complete({
        system: "s",
        messages: [{ role: "user", content: "x" }],
      }),
    ).rejects.toThrow("429");
  });
});
