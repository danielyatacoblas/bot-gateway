import type { Usage } from "@bot-gateway/core";

export interface LlmMessage {
  role: "user" | "assistant";
  content: string;
}

export interface LlmRequest {
  system: string;
  /** Alterna user/assistant y empieza en user. */
  messages: LlmMessage[];
}

export interface LlmResult {
  text: string;
  usage: Usage;
  /** El modelo se negó a responder (stop_reason "refusal"). */
  refused?: boolean;
}

/** Proveedor LLM. Implementaciones: Claude (real) y FakeLlm (pruebas y demo sin costo). */
export interface LlmClient {
  complete(req: LlmRequest): Promise<LlmResult>;
}
