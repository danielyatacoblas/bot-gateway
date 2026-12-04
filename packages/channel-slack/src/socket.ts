/**
 * Socket Mode de Slack, sin conexión real: aquí solo se parsean los sobres y se
 * arma el acuse. Quien abre el WebSocket (`apps.connections.open` con el token
 * de app `xapp-`) le pasa cada frame a `SlackSocketHandler.handleFrame` y envía
 * por el socket el ack que devuelve.
 *
 * Límites: una app en Socket Mode no se puede publicar en el Slack
 * Marketplace, y admite como máximo 10 conexiones simultáneas. Sirve para
 * desarrollo y para apps internas de un solo workspace; para distribución, Events API por HTTP.
 *
 * No hay firma v0: la autenticidad la da la conexión saliente por TLS con el
 * token de app. Por eso los mensajes entran por `gateway.acceptPulled`, que
 * aplica la misma idempotencia por `event_id` (Slack reintenta con `retry_attempt`).
 */
import type { InboundMessage } from "@bot-gateway/core";
import { isObject } from "./inbound.ts";

/** Sobre ya parseado. `ack` vacío = no hay nada que responder (hello, disconnect). */
export interface SlackSocketEnvelope {
  /** `hello`, `disconnect`, `events_api`, `interactive`, `slash_commands`... */
  type: string;
  envelopeId: string;
  /** JSON a enviar por el socket: `{"envelope_id":"..."}`. */
  ack: string;
  /** Payload interno: el mismo de Events API (`event_callback`) o de interacción (`block_actions`). */
  payload?: unknown;
  /** Solo en `disconnect`: `warning`, `refresh_requested`, `link_disabled`. Hay que reconectar. */
  reason?: string;
}

const fail = (why: string): never => {
  throw new Error(`sobre de Socket Mode inválido: ${why}`);
};

export function parseSocketEnvelope(raw: string): SlackSocketEnvelope {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return fail("JSON mal formado");
  }
  if (!isObject(data) || typeof data.type !== "string") return fail("falta type");
  const { type } = data;

  if (type === "hello" || type === "disconnect") {
    return {
      type,
      envelopeId: "",
      ack: "",
      ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
    };
  }

  const envelopeId = data.envelope_id;
  if (typeof envelopeId !== "string" || !/^[\w-]{1,128}$/.test(envelopeId)) {
    return fail("envelope_id");
  }
  const ack = JSON.stringify({ envelope_id: envelopeId });
  if (type === "events_api" || type === "interactive") {
    if (!isObject(data.payload)) return fail("payload");
    return { type, envelopeId, ack, payload: data.payload };
  }
  // Tipos no soportados (slash_commands...): se acusan para que Slack no reintente.
  return { type, envelopeId, ack };
}

/** Lo único que el manejador necesita del gateway. */
export interface PulledSink {
  acceptPulled(channel: string, messages: InboundMessage[]): unknown;
}

/** Lo único que el manejador necesita del canal. */
export interface SlackParser {
  readonly name: "slack";
  parse(rawBody: string): InboundMessage[];
}

export interface SlackSocketHandlerOptions {
  /** Payload interno con forma inválida: se acusa igual (reintentar no lo arregla) y se avisa aquí. */
  onError?: (err: unknown) => void;
}

export class SlackSocketHandler {
  private readonly channel: SlackParser;
  private readonly onError: SlackSocketHandlerOptions["onError"];

  constructor(channel: SlackParser, opts: SlackSocketHandlerOptions = {}) {
    this.channel = channel;
    this.onError = opts.onError;
  }

  /**
   * Procesa un frame y devuelve el ack a enviar por el socket, o `undefined` si no
   * corresponde (hello, disconnect). Si `acceptPulled` lanza (base caída), la
   * excepción sube y no se acusa: Slack reintentará el sobre.
   */
  handleFrame(raw: string, gateway: PulledSink): string | undefined {
    const env = parseSocketEnvelope(raw);
    if (env.payload !== undefined) {
      let messages: InboundMessage[];
      try {
        // Mismo camino que el webhook HTTP: `parse` del adaptador sobre el payload interno.
        messages = this.channel.parse(JSON.stringify(env.payload));
      } catch (err) {
        this.onError?.(err);
        return env.ack;
      }
      if (messages.length > 0) gateway.acceptPulled(this.channel.name, messages);
    }
    return env.ack || undefined;
  }
}
