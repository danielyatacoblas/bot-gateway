import type { Capabilities } from "./capabilities.ts";
import type { Channel, InboundMessage, OutboundMessage, Part } from "./message.ts";
import type { VerifyResult } from "./signature.ts";

/** Petición HTTP cruda tal como llega al webhook. El cuerpo va sin parsear: la firma se calcula sobre él. */
export interface WebhookRequest {
  rawBody: string;
  /** Nombres de cabecera en minúsculas. */
  headers: Record<string, string | undefined>;
}

/** Respuesta HTTP que el gateway devuelve al canal. `body` objeto = JSON; string = texto plano. */
export interface WebhookResponse {
  status: number;
  body: Record<string, unknown> | string;
}

/** `fetch` inyectable: los adaptadores lo reciben para que las pruebas graben las llamadas salientes. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Adaptador de canal. `verify` es obligatorio: el gateway lo llama antes de
 * parsear (y antes de `control`) y no existe forma de registrar un canal sin él.
 */
export interface ChannelAdapter {
  readonly name: Channel;
  readonly capabilities: Capabilities;
  verify(req: WebhookRequest, nowSec: number): VerifyResult;
  /** Traduce un payload ya verificado a mensajes normalizados. Puede ser un lote o vacío (eventos ignorados). */
  parse(rawBody: string): InboundMessage[];
  /** Envía un mensaje ya degradado. Lanza si falla; el gateway reintenta. */
  send(msg: OutboundMessage): Promise<void>;
  /**
   * Opcional. Mensajes de control que se responden en el acto, ya verificados
   * (PING de Discord, `url_verification` de Slack). Si devuelve algo, no se parsea.
   */
  control?(rawBody: string): WebhookResponse | undefined;
  /** Opcional. Cuerpo del 200 de acuse (Discord exige `{ type: 5 }` en menos de 3 s). */
  ackBody?(messages: InboundMessage[]): Record<string, unknown>;
  /** Opcional. Verificación GET de la suscripción (WhatsApp: `hub.challenge`). */
  subscribe?(query: Record<string, string | undefined>): WebhookResponse;
}

export interface Turn {
  role: "user" | "assistant";
  text: string;
  at: string;
}

/** Quién generó la respuesta. Base del `source` honesto de las trazas. */
export type Provider = "anthropic" | "ollama" | "fake" | "http" | "system" | "human";

export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Sin proveedor se trata como desconocido: costo 0 y sin precio. */
  provider?: Provider;
}

export interface AgentInput {
  message: InboundMessage;
  /** Turnos previos de la conversación, del más viejo al más nuevo. */
  history: Turn[];
}

export interface AgentOutput {
  parts: Part[];
  usage?: Usage;
}

export interface Agent {
  respond(input: AgentInput): Promise<AgentOutput>;
}

export type JobKind = "inbound" | "outbound";
export type JobStatus = "pending" | "processing" | "done" | "dead";

export interface Job<T = unknown> {
  id: number;
  kind: JobKind;
  payload: T;
  attempts: number;
}

/** Cola con reintentos. Implementación por defecto: SQLite. */
export interface Queue {
  /** Toma el trabajo pendiente más viejo de ese tipo y lo marca en proceso. */
  claim<T>(kind: JobKind, nowMs: number): Job<T> | undefined;
  complete(id: number): void;
  /** Reintenta con espera, o lo marca `dead` al pasar `maxAttempts`. */
  fail(id: number, error: string, nowMs: number, opts?: { permanent?: boolean }): JobStatus;
  /** Devuelve a pendiente los trabajos en proceso más viejos que `staleMs` (worker caído). */
  requeueStale(nowMs: number, staleMs: number): number;
  count(kind: JobKind, status: JobStatus): number;
}

/** Estado: idempotencia, memoria por conversación y escritura atómica de un turno. */
export interface Store {
  /**
   * Guarda la clave de idempotencia y encola el mensaje en una sola transacción.
   * Devuelve `false` si el evento ya se había visto (no encola nada).
   */
  acceptInbound(msg: InboundMessage, nowMs: number): boolean;
  history(conversationId: string, limit: number): Turn[];
  /**
   * Cierra un turno de forma atómica: guarda el turno del usuario, y si hay `reply`
   * el del asistente; encola la respuesta (idempotente por `idempotencyKey`), actualiza
   * la conversación y completa el trabajo de entrada. Sin `reply` (modo humano) solo guarda.
   */
  commitTurn(args: {
    inboundJobId: number;
    message: InboundMessage;
    userText: string;
    reply?: TurnReply;
    nowMs: number;
  }): void;
  /** Respuesta fuera de un turno (agente humano desde el panel). */
  commitReply(args: { reply: TurnReply; nowMs: number }): void;
  conversation(id: string): ConversationInfo | undefined;
  listConversations(limit: number): ConversationInfo[];
  setMode(conversationId: string, mode: ConversationMode, nowMs: number): void;
  /** Suma de costo estimado (USD) desde `sinceMs`, para el tope diario. */
  costSince(sinceMs: number): number;
  close(): void;
}

export interface TurnReply {
  message: OutboundMessage;
  text: string;
  usage?: Usage;
  costUsd?: number;
  /** Costo equivalente si fuera el modelo de referencia (estimación, para Ollama y dobles). */
  equivalentUsd?: number;
}

export type ConversationMode = "bot" | "human";

export interface ConversationInfo {
  id: string;
  channel: Channel;
  contactId: string;
  mode: ConversationMode;
  turns: number;
  costUsd: number;
  equivalentUsd: number;
  lastAt: string;
  /** Contexto de la última entrada, para que un humano pueda responder. */
  replyContext?: Record<string, string>;
}
