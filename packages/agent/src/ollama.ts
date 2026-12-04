import type { FetchLike } from "@bot-gateway/core";
import type { LlmClient, LlmRequest, LlmResult } from "./llm.ts";

export interface OllamaOptions {
  /** Por defecto `http://localhost:11434`. */
  baseUrl?: string;
  /** Modelo ya descargado con `ollama pull`. */
  model?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export const DEFAULT_OLLAMA_MODEL = "llama3.2:3b";

/**
 * Ollama local: salidas reales sin costo (regla de cero gasto). `source` = `ollama:<modelo>`.
 * Quita los bloques `<think>` de modelos de razonamiento (deepseek-r1, qwq).
 */
export class OllamaLlm implements LlmClient {
  readonly model: string;
  private readonly baseUrl: string;
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: OllamaOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://localhost:11434").replace(/\/$/, "");
    this.model = opts.model ?? DEFAULT_OLLAMA_MODEL;
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 120_000;
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const res = await this.fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        stream: false,
        messages: [{ role: "system", content: req.system }, ...req.messages],
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Ollama respondió ${res.status}`);
    const data = (await res.json()) as {
      message?: { content?: string };
      prompt_eval_count?: number;
      eval_count?: number;
    };
    const raw = data.message?.content;
    if (typeof raw !== "string") throw new Error("respuesta de Ollama sin message.content");
    return {
      text: stripThinking(raw),
      usage: {
        model: this.model,
        provider: "ollama",
        inputTokens: data.prompt_eval_count ?? 0,
        outputTokens: data.eval_count ?? 0,
      },
    };
  }
}

export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

/** ¿Hay un Ollama escuchando? Para decidir entre `ollama:*` y `synthetic` en la demo. */
export async function ollamaAvailable(
  baseUrl = "http://localhost:11434",
  fetchFn: FetchLike = (u, i) => fetch(u, i),
): Promise<boolean> {
  try {
    const res = await fetchFn(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(1_500) });
    return res.ok;
  } catch {
    return false;
  }
}
