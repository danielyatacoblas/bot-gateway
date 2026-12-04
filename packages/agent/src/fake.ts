import type { LlmClient, LlmRequest, LlmResult } from "./llm.ts";

/**
 * Doble determinista del LLM: sin red, sin costo. Responde por reglas y usa el
 * historial que recibe, así las pruebas comprueban que la memoria llega al modelo.
 */
export class FakeLlm implements LlmClient {
  readonly calls: LlmRequest[] = [];

  async complete(req: LlmRequest): Promise<LlmResult> {
    this.calls.push(req);
    const last = req.messages.at(-1);
    if (last?.role !== "user") throw new Error("el último mensaje debe ser del usuario");
    const text = reply(last.content, req.messages.slice(0, -1));
    return {
      text,
      usage: {
        model: "fake",
        provider: "fake",
        inputTokens: approxTokens(req.system + req.messages.map((m) => m.content).join(" ")),
        outputTokens: approxTokens(text),
      },
    };
  }
}

const NAME_RE = /me llamo\s+([\p{L}-]+)/iu;

function reply(input: string, earlier: LlmRequest["messages"]): string {
  const said = NAME_RE.exec(input);
  if (said) return `Mucho gusto, ${said[1]}. Lo recordaré.`;

  if (/c[oó]mo me llamo/i.test(input)) {
    for (const m of [...earlier].reverse()) {
      const found = m.role === "user" ? NAME_RE.exec(m.content) : null;
      if (found) return `Te llamas ${found[1]}.`;
    }
    return "Aún no me dijiste tu nombre.";
  }

  if (/qu[eé] te dije antes/i.test(input)) {
    const prev = [...earlier].reverse().find((m) => m.role === "user");
    return prev ? `Antes dijiste: "${prev.content}".` : "Es tu primer mensaje.";
  }

  const turn = earlier.filter((m) => m.role === "user").length + 1;
  return `(turno ${turn}) Recibí: ${input}`;
}

function approxTokens(s: string): number {
  return Math.ceil(s.length / 4);
}
