import Anthropic from "@anthropic-ai/sdk";
import type { LlmClient, LlmRequest, LlmResult } from "./llm.ts";

/** Solo la parte del SDK que se usa; permite inyectar un doble en pruebas. */
export interface MessagesApi {
  create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
}

export interface ClaudeOptions {
  /** Por defecto `new Anthropic().messages` (lee ANTHROPIC_API_KEY o el perfil de `ant auth login`). */
  messages?: MessagesApi;
  /** Por defecto Haiku 5.5: el más barato con calidad suficiente para chat. */
  model?: string;
  maxTokens?: number;
  /** Chat corto: `low` basta y gasta menos. */
  effort?: Anthropic.OutputConfig["effort"];
}

export const DEFAULT_CLAUDE_MODEL = "claude-haiku-5-5";
export const REFUSAL_TEXT = "No puedo ayudar con eso. ¿Hay otra cosa en la que te ayude?";

export class ClaudeLlm implements LlmClient {
  private readonly messages: MessagesApi;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly effort: Anthropic.OutputConfig["effort"];

  constructor(opts: ClaudeOptions = {}) {
    this.messages = opts.messages ?? new Anthropic().messages;
    this.model = opts.model ?? DEFAULT_CLAUDE_MODEL;
    this.maxTokens = opts.maxTokens ?? 2_048;
    this.effort = opts.effort ?? "low";
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: this.maxTokens,
      system: req.system,
      messages: req.messages.map(
        (m): Anthropic.MessageParam => ({ role: m.role, content: m.content }),
      ),
      output_config: { effort: this.effort },
    };
    // Los errores del SDK (RateLimitError, APIConnectionError...) se propagan:
    // el worker marca el trabajo como fallido y la cola reintenta con espera.
    const res = await this.messages.create(params);
    const usage = {
      model: res.model,
      provider: "anthropic" as const,
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
    };
    if (res.stop_reason === "refusal") {
      return { text: REFUSAL_TEXT, usage, refused: true };
    }
    const text = res.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("")
      .trim();
    return { text, usage };
  }
}
