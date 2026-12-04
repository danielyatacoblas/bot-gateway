import { SpanStatusCode, trace } from "@opentelemetry/api";
import { degrade } from "./capabilities.ts";
import type {
  Agent,
  AgentOutput,
  ChannelAdapter,
  ConversationInfo,
  Queue,
  Store,
  TurnReply,
  WebhookRequest,
  WebhookResponse,
} from "./contracts.ts";
import { estimateCost } from "./cost.ts";
import { isPermanent } from "./errors.ts";
import { type Logger, silentLogger } from "./logger.ts";
import { type InboundMessage, inboundKey, type OutboundMessage, partsToText } from "./message.ts";
import { DEFAULT_RATE_LIMIT, type RateLimitConfig, RateLimiter } from "./ratelimit.ts";

/** Respuestas del sistema: no llaman al LLM, no cuestan. */
export const SYSTEM_TEXT = {
  rateLimited: "Vas muy rápido. Espera unos segundos y vuelve a escribir.",
  overBudget: "Este asistente alcanzó su límite de uso por ahora. Intenta más tarde.",
  handoff: "Te paso con una persona del equipo. Te responderá por este mismo chat.",
} as const;

export interface BudgetConfig {
  /** Tope de costo estimado por conversación (USD). */
  perConversationUsd?: number;
  /** Tope de costo estimado por día UTC, todo el gateway (USD). */
  perDayUsd?: number;
}

const tracer = trace.getTracer("bot-gateway");

export interface GatewayOptions {
  store: Store;
  queue: Queue;
  agent: Agent;
  channels: ChannelAdapter[];
  /** Turnos de memoria que ve el agente. */
  historyLimit?: number;
  /** Reloj en ms; inyectable para pruebas. */
  clock?: () => number;
  logger?: Logger;
  /** Límite por contacto y global. `false` lo apaga (solo pruebas). */
  rateLimit?: RateLimitConfig | false;
  /** Topes de gasto (OWASP LLM10). Al superarlos se responde sin llamar al LLM. */
  budget?: BudgetConfig;
  /** Si el mensaje coincide, la conversación pasa a un humano. `null` lo apaga. */
  handoffPattern?: RegExp | null;
}

/**
 * Núcleo del gateway. El webhook solo verifica, deduplica y encola (responde rápido);
 * el worker llama al agente y envía la respuesta después.
 */
export class Gateway {
  private readonly channels = new Map<string, ChannelAdapter>();
  private readonly store: Store;
  private readonly queue: Queue;
  private readonly agent: Agent;
  private readonly historyLimit: number;
  private readonly clock: () => number;
  private readonly log: Logger;
  /** Un limitador por canal: el cubo "global" de un canal abusado no silencia a los demás. */
  private readonly limiters = new Map<string, RateLimiter>();
  private readonly rateLimit: RateLimitConfig | undefined;
  private readonly budget: BudgetConfig;
  private readonly handoffPattern: RegExp | null;

  constructor(opts: GatewayOptions) {
    this.store = opts.store;
    this.queue = opts.queue;
    this.agent = opts.agent;
    this.historyLimit = opts.historyLimit ?? 20;
    this.clock = opts.clock ?? Date.now;
    this.log = opts.logger ?? silentLogger;
    this.rateLimit = opts.rateLimit === false ? undefined : (opts.rateLimit ?? DEFAULT_RATE_LIMIT);
    this.budget = opts.budget ?? {};
    this.handoffPattern =
      opts.handoffPattern === undefined
        ? /\b(hablar con (una )?persona|agente humano|humano por favor)\b/i
        : opts.handoffPattern;
    for (const ch of opts.channels) {
      if (typeof ch.verify !== "function") {
        throw new Error(`el canal ${ch.name} no implementa verify(): la firma es obligatoria`);
      }
      if (this.channels.has(ch.name)) throw new Error(`canal ${ch.name} registrado dos veces`);
      this.channels.set(ch.name, ch);
    }
  }

  channelNames(): string[] {
    return [...this.channels.keys()];
  }

  handleWebhook(channel: string, req: WebhookRequest): WebhookResponse {
    const adapter = this.channels.get(channel);
    if (!adapter) return { status: 404, body: { error: "canal desconocido" } };

    const nowMs = this.clock();
    const verified = adapter.verify(req, Math.floor(nowMs / 1000));
    if (!verified.ok) {
      // El motivo va al log, no al cliente.
      this.log.warn("webhook rechazado", { channel, reason: verified.reason });
      return { status: 401, body: { error: "firma inválida" } };
    }

    let messages: InboundMessage[];
    try {
      const control = adapter.control?.(req.rawBody);
      if (control) return control;
      messages = adapter.parse(req.rawBody);
    } catch (err) {
      this.log.warn("payload inválido", { channel, error: String(err) });
      return { status: 400, body: { error: "payload inválido" } };
    }

    let accepted = 0;
    let duplicates = 0;
    for (const msg of messages) {
      if (msg.channel !== adapter.name) {
        return { status: 400, body: { error: "canal del mensaje no coincide" } };
      }
      if (this.store.acceptInbound(msg, nowMs)) accepted++;
      else duplicates++;
    }
    if (duplicates > 0) this.log.info("eventos duplicados ignorados", { channel, duplicates });
    const ack = adapter.ackBody?.(messages);
    return { status: 200, body: ack ?? { ok: true, accepted, duplicates } };
  }

  /**
   * Ingreso de mensajes que el gateway mismo pidió a la plataforma por TLS con su
   * token (long polling de Telegram, Socket Mode de Slack). No hay webhook que firmar:
   * la autenticidad la da la conexión saliente. Aplica la misma idempotencia.
   */
  acceptPulled(
    channel: string,
    messages: InboundMessage[],
  ): { accepted: number; duplicates: number } {
    const adapter = this.channels.get(channel);
    if (!adapter) throw new Error(`canal ${channel} no registrado`);
    const nowMs = this.clock();
    let accepted = 0;
    let duplicates = 0;
    for (const msg of messages) {
      if (msg.channel !== adapter.name) throw new Error("canal del mensaje no coincide");
      if (this.store.acceptInbound(msg, nowMs)) accepted++;
      else duplicates++;
    }
    return { accepted, duplicates };
  }

  /** Verificación GET de la suscripción (solo canales que la definen, p. ej. WhatsApp). */
  handleSubscribe(channel: string, query: Record<string, string | undefined>): WebhookResponse {
    const adapter = this.channels.get(channel);
    if (!adapter?.subscribe) return { status: 404, body: { error: "no encontrado" } };
    return adapter.subscribe(query);
  }

  /** Procesa un mensaje entrante. Devuelve `false` si no había trabajo. */
  async processInboundOnce(): Promise<boolean> {
    const job = this.queue.claim<InboundMessage>("inbound", this.clock());
    if (!job) return false;
    const message = job.payload;
    const userText = partsToText(message.parts);
    try {
      const conv = this.store.conversation(message.conversationId);
      if (conv?.mode === "human") {
        // Bandeja humana: se guarda el mensaje; responde una persona desde el panel.
        this.store.commitTurn({ inboundJobId: job.id, message, userText, nowMs: this.clock() });
        return true;
      }
      const out = await this.decide(message, userText, conv);
      if (out.parts.length === 0) throw new Error("el agente devolvió una respuesta vacía");
      this.store.commitTurn({
        inboundJobId: job.id,
        message,
        userText,
        reply: this.toReply(message, out),
        nowMs: this.clock(),
      });
      // Después del turno: la conversación ya existe. Los mensajes siguientes van a la bandeja.
      if (out.handoff) this.store.setMode(message.conversationId, "human", this.clock());
    } catch (err) {
      const status = this.queue.fail(job.id, String(err), this.clock(), {
        permanent: isPermanent(err),
      });
      this.log.error("fallo al procesar entrada", { jobId: job.id, status, error: String(err) });
    }
    return true;
  }

  /** Reglas antes del LLM: handoff, límite de ritmo y topes de gasto. Luego, el agente. */
  private async decide(
    message: InboundMessage,
    userText: string,
    conv: ConversationInfo | undefined,
  ): Promise<AgentOutput & { handoff?: boolean }> {
    const system = (text: string) => ({
      parts: [{ type: "text" as const, text }],
      usage: { model: "system", provider: "system" as const, inputTokens: 0, outputTokens: 0 },
    });
    if (this.handoffPattern?.test(userText)) {
      return { ...system(SYSTEM_TEXT.handoff), handoff: true };
    }
    const now = this.clock();
    if (this.rateLimit && !this.limiterFor(message.channel).take(message.contactId, now).ok) {
      this.log.warn("límite de ritmo", { conversationId: message.conversationId });
      return system(SYSTEM_TEXT.rateLimited);
    }
    const { perConversationUsd, perDayUsd } = this.budget;
    const dayStart = now - (now % 86_400_000);
    if (
      (perConversationUsd !== undefined && (conv?.costUsd ?? 0) >= perConversationUsd) ||
      (perDayUsd !== undefined && this.store.costSince(dayStart) >= perDayUsd)
    ) {
      this.log.warn("tope de gasto alcanzado", { conversationId: message.conversationId });
      return system(SYSTEM_TEXT.overBudget);
    }
    const history = this.store.history(message.conversationId, this.historyLimit);
    return tracer.startActiveSpan("bot_gateway.agent", async (span) => {
      // Solo metadatos en la traza: nunca el texto del mensaje.
      span.setAttributes({
        "bot_gateway.channel": message.channel,
        "bot_gateway.conversation_id": message.conversationId,
        "bot_gateway.history_turns": history.length,
      });
      try {
        const out = await this.agent.respond({ message, history });
        if (out.usage) {
          span.setAttributes({
            "gen_ai.provider.name": out.usage.provider ?? "unknown",
            "gen_ai.request.model": out.usage.model,
            "gen_ai.usage.input_tokens": out.usage.inputTokens,
            "gen_ai.usage.output_tokens": out.usage.outputTokens,
          });
        }
        return out;
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        span.end();
      }
    });
  }

  private limiterFor(channel: string): RateLimiter {
    let limiter = this.limiters.get(channel);
    if (!limiter) {
      limiter = new RateLimiter(this.rateLimit, this.clock());
      this.limiters.set(channel, limiter);
    }
    return limiter;
  }

  private toReply(message: InboundMessage, out: AgentOutput): TurnReply {
    const cost = out.usage ? estimateCost(out.usage) : undefined;
    return {
      message: {
        channel: message.channel,
        conversationId: message.conversationId,
        replyTo: message.id,
        ...(message.replyContext ? { replyContext: message.replyContext } : {}),
        parts: out.parts,
        idempotencyKey: `reply:${inboundKey(message)}`,
      },
      text: partsToText(out.parts),
      ...(out.usage ? { usage: out.usage } : {}),
      costUsd: cost?.costUsdEstimated ?? 0,
      equivalentUsd: cost?.equivalentUsdEstimated?.usd ?? 0,
    };
  }

  /** El panel toma la conversación: el bot deja de responder. */
  takeOver(conversationId: string): void {
    this.store.setMode(conversationId, "human", this.clock());
  }

  /** Devuelve la conversación al bot. */
  release(conversationId: string): void {
    this.store.setMode(conversationId, "bot", this.clock());
  }

  /** Respuesta de una persona desde el panel. Sale por la misma cola con reintentos. */
  replyAsHuman(conversationId: string, text: string, agentName = "humano"): void {
    const conv = this.store.conversation(conversationId);
    if (!conv) throw new Error(`conversación ${conversationId} no existe`);
    const nowMs = this.clock();
    this.store.commitReply({
      reply: {
        message: {
          channel: conv.channel,
          conversationId,
          ...(conv.replyContext ? { replyContext: conv.replyContext } : {}),
          parts: [{ type: "text", text }],
          idempotencyKey: `human:${conversationId}:${nowMs}:${Math.random().toString(36).slice(2)}`,
        },
        text,
        usage: { model: agentName, provider: "human", inputTokens: 0, outputTokens: 0 },
      },
      nowMs,
    });
  }

  /** Envía una respuesta pendiente. Devuelve `false` si no había trabajo. */
  async processOutboundOnce(): Promise<boolean> {
    const job = this.queue.claim<OutboundMessage>("outbound", this.clock());
    if (!job) return false;
    const msg = job.payload;
    try {
      const adapter = this.channels.get(msg.channel);
      if (!adapter) throw new Error(`canal ${msg.channel} no registrado`);
      await adapter.send({ ...msg, parts: degrade(msg.parts, adapter.capabilities) });
      this.queue.complete(job.id);
    } catch (err) {
      const status = this.queue.fail(job.id, String(err), this.clock(), {
        permanent: isPermanent(err),
      });
      this.log.error("fallo al enviar", { jobId: job.id, status, error: String(err) });
    }
    return true;
  }

  /** Procesa hasta vaciar lo que esté listo ahora. Útil en pruebas y en el simulador. */
  async drain(maxSteps = 1_000): Promise<number> {
    let steps = 0;
    while (steps < maxSteps) {
      const a = await this.processInboundOnce();
      const b = await this.processOutboundOnce();
      if (!a && !b) break;
      steps++;
    }
    return steps;
  }

  /** Bucle del worker. Devuelve una función para detenerlo. */
  start(opts: { intervalMs?: number; staleMs?: number } = {}): () => Promise<void> {
    const intervalMs = opts.intervalMs ?? 200;
    const staleMs = opts.staleMs ?? 5 * 60_000;
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let running: Promise<void> = Promise.resolve();

    const tick = async () => {
      if (stopped) return;
      try {
        this.queue.requeueStale(this.clock(), staleMs);
        await this.drain(100);
      } catch (err) {
        this.log.error("error en el worker", { error: String(err) });
      }
      if (!stopped) timer = setTimeout(() => (running = tick()), intervalMs);
    };
    running = tick();

    return async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    };
  }
}
