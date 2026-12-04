import type { Agent, AgentInput, AgentOutput, FetchLike, Part } from "@bot-gateway/core";

export interface HttpAgentOptions {
  url: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Cabeceras extra (p. ej. autorización del agente externo). Nunca se registran. */
  headers?: Record<string, string>;
}

/**
 * Agente externo por contrato HTTP/JSON: `POST url` con
 * `{ message, history }` y respuesta `{ parts, usage? }`. Así se conecta Agent Forge
 * u otro servicio sin importar sus paquetes.
 */
export class HttpAgent implements Agent {
  private readonly url: string;
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string>;

  constructor(opts: HttpAgentOptions) {
    const u = new URL(opts.url);
    if (u.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) {
      throw new Error("el agente externo debe usar https (salvo localhost)");
    }
    this.url = opts.url;
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.headers = opts.headers ?? {};
  }

  async respond(input: AgentInput): Promise<AgentOutput> {
    const { raw: _raw, replyContext: _ctx, ...message } = input.message;
    const res = await this.fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      // Ni payload crudo ni tokens de respuesta salen hacia el agente externo.
      body: JSON.stringify({ message, history: input.history }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`agente externo respondió ${res.status}`);
    const data = (await res.json()) as { parts?: unknown; usage?: AgentOutput["usage"] };
    if (!Array.isArray(data.parts) || !data.parts.every(isTextOrButtons)) {
      throw new Error("respuesta del agente externo inválida: se espera { parts: Part[] }");
    }
    const usage = data.usage
      ? { ...data.usage, provider: "http" as const }
      : { model: "http-agent", provider: "http" as const, inputTokens: 0, outputTokens: 0 };
    return { parts: data.parts as Part[], usage };
  }
}

/** Solo partes que un agente externo puede devolver con seguridad. */
function isTextOrButtons(p: unknown): boolean {
  if (typeof p !== "object" || p === null) return false;
  const part = p as Record<string, unknown>;
  if (part.type === "text") return typeof part.text === "string";
  if (part.type === "buttons") {
    return (
      typeof part.text === "string" &&
      Array.isArray(part.options) &&
      part.options.every(
        (o) =>
          typeof o === "object" &&
          o !== null &&
          typeof (o as { id?: unknown }).id === "string" &&
          typeof (o as { label?: unknown }).label === "string",
      )
    );
  }
  return false;
}
