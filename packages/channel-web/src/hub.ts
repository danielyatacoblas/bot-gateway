import type { Part } from "@bot-gateway/core";

/** Respuesta que el hub entrega a un navegador conectado por SSE. */
export interface WebEvent {
  /** Clave de idempotencia de la respuesta: el widget la usa para no pintar dos veces. */
  id: string;
  parts: Part[];
}

export type WebListener = (event: WebEvent) => void;

export interface WebHubOptions {
  /** Respuestas guardadas por conversación mientras no hay suscriptor. */
  maxBufferPerConversation?: number;
  /** Conversaciones con buffer a la vez; al pasarse se descarta la más vieja. */
  maxBufferedConversations?: number;
}

/**
 * Reparto en memoria de respuestas a suscriptores SSE, por conversación.
 * Si nadie escucha, guarda un buffer acotado que se entrega al conectar.
 * Vive en un solo proceso: con varias réplicas haría falta un pub/sub compartido.
 */
export class WebHub {
  private readonly listeners = new Map<string, Set<WebListener>>();
  private readonly buffers = new Map<string, WebEvent[]>();
  private readonly maxPerConversation: number;
  private readonly maxConversations: number;

  constructor(opts: WebHubOptions = {}) {
    this.maxPerConversation = opts.maxBufferPerConversation ?? 50;
    this.maxConversations = opts.maxBufferedConversations ?? 1_000;
  }

  /** Entrega a los suscriptores; si no hay, guarda en el buffer. Devuelve cuántos lo recibieron. */
  publish(conversationId: string, event: WebEvent): number {
    const set = this.listeners.get(conversationId);
    if (set && set.size > 0) {
      let delivered = 0;
      for (const listener of [...set]) {
        // Un suscriptor roto (conexión cerrada) no debe hacer fallar el envío a los demás.
        try {
          listener(event);
          delivered++;
        } catch {
          // ignorado: la ruta SSE se da de baja sola al cerrar
        }
      }
      if (delivered > 0) return delivered;
    }
    let buf = this.buffers.get(conversationId);
    if (!buf) {
      if (this.buffers.size >= this.maxConversations) {
        const oldest = this.buffers.keys().next().value;
        if (oldest !== undefined) this.buffers.delete(oldest);
      }
      buf = [];
      this.buffers.set(conversationId, buf);
    }
    buf.push(event);
    if (buf.length > this.maxPerConversation) buf.splice(0, buf.length - this.maxPerConversation);
    return 0;
  }

  /** Suscribe y vacía el buffer pendiente hacia el nuevo suscriptor. Devuelve la baja. */
  subscribe(conversationId: string, listener: WebListener): () => void {
    let set = this.listeners.get(conversationId);
    if (!set) {
      set = new Set();
      this.listeners.set(conversationId, set);
    }
    set.add(listener);
    const pending = this.buffers.get(conversationId);
    if (pending) {
      this.buffers.delete(conversationId);
      for (const event of pending) listener(event);
    }
    return () => {
      const current = this.listeners.get(conversationId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(conversationId);
    };
  }

  /** Respuestas en buffer de una conversación (copia). */
  buffered(conversationId: string): WebEvent[] {
    return [...(this.buffers.get(conversationId) ?? [])];
  }

  subscriberCount(conversationId: string): number {
    return this.listeners.get(conversationId)?.size ?? 0;
  }
}
