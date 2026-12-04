import { type FetchLike, type InboundMessage, type Logger, silentLogger } from "@bot-gateway/core";
import { isObject, TelegramApi } from "./api.ts";
import type { TelegramChannel } from "./channel.ts";

/** Lo que el poller necesita del gateway (`Gateway.acceptPulled`). */
export interface PulledSink {
  acceptPulled(
    channel: string,
    messages: InboundMessage[],
  ): { accepted: number; duplicates: number };
}

export interface TelegramPollerOptions {
  botToken: string;
  channel: TelegramChannel;
  gateway: PulledSink;
  fetch?: FetchLike;
  apiBase?: string;
  /** Espera del long polling en el servidor de Telegram. Por defecto 25 s. */
  timeoutSec?: number;
  /** Pausa tras un error antes de volver a pedir. Por defecto 2 s. */
  retryDelayMs?: number;
  logger?: Logger;
}

export interface PollResult {
  /** Updates recibidos de `getUpdates`. */
  received: number;
  accepted: number;
  duplicates: number;
  /** Updates ya vistos en esta sesión (`update_id` < offset): no se pasan al gateway. */
  skipped: number;
  /** Updates con forma inválida: se registran y se saltan para no atascar la cola. */
  invalid: number;
}

/**
 * Long polling (`getUpdates`) para desarrollo sin túnel público.
 *
 * Long polling y webhook son excluyentes: con un webhook activo, `getUpdates`
 * responde 409 Conflict. Llama `deleteWebhook()` antes de `start()`, y vuelve a
 * registrar el webhook (`setWebhook` con `secret_token`) al pasar a producción.
 *
 * El `offset` confirma a Telegram los updates ya procesados. Si el proceso cae antes
 * de confirmarlos, Telegram los reenvía y la idempotencia del gateway los descarta.
 */
export class TelegramPoller {
  readonly #api: TelegramApi;
  readonly #channel: TelegramChannel;
  readonly #gateway: PulledSink;
  readonly #timeoutSec: number;
  readonly #retryDelayMs: number;
  readonly #log: Logger;
  #offset: number | undefined;
  #ctrl: AbortController | undefined;
  #loop: Promise<void> | undefined;

  constructor(opts: TelegramPollerOptions) {
    this.#api = new TelegramApi(opts);
    this.#channel = opts.channel;
    this.#gateway = opts.gateway;
    this.#timeoutSec = opts.timeoutSec ?? 25;
    this.#retryDelayMs = opts.retryDelayMs ?? 2_000;
    this.#log = opts.logger ?? silentLogger;
  }

  /** Próximo `offset` que se pedirá (último `update_id` + 1). */
  get offset(): number | undefined {
    return this.#offset;
  }

  get running(): boolean {
    return this.#loop !== undefined;
  }

  /** Una vuelta: pide updates, los traduce y los entrega al gateway. */
  async pollOnce(signal?: AbortSignal): Promise<PollResult> {
    const timeout = AbortSignal.timeout((this.#timeoutSec + 10) * 1000);
    const result = await this.#api.call<unknown>(
      "getUpdates",
      {
        ...(this.#offset !== undefined ? { offset: this.#offset } : {}),
        timeout: this.#timeoutSec,
        allowed_updates: ["message", "callback_query"],
      },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    if (!Array.isArray(result)) throw new Error("getUpdates: result no es una lista");

    const messages: InboundMessage[] = [];
    let skipped = 0;
    let invalid = 0;
    let maxId: number | undefined;
    for (const update of result) {
      const id = isObject(update) ? update.update_id : undefined;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
        invalid++;
        continue;
      }
      if (this.#offset !== undefined && id < this.#offset) {
        skipped++;
        continue;
      }
      maxId = maxId === undefined ? id : Math.max(maxId, id);
      try {
        messages.push(...this.#channel.parseUpdate(update));
      } catch (err) {
        invalid++;
        this.#log.warn("update de Telegram inválido", { updateId: id, error: String(err) });
      }
    }

    const { accepted, duplicates } =
      messages.length > 0
        ? this.#gateway.acceptPulled("telegram", messages)
        : { accepted: 0, duplicates: 0 };
    // Se avanza solo tras entregar: si `acceptPulled` lanza, el lote se vuelve a pedir.
    if (maxId !== undefined) this.#offset = maxId + 1;
    return { received: result.length, accepted, duplicates, skipped, invalid };
  }

  /** Arranca el bucle en segundo plano. Llamarlo dos veces no hace nada. */
  start(): void {
    if (this.#loop) return;
    const ctrl = new AbortController();
    this.#ctrl = ctrl;
    this.#loop = (async () => {
      while (!ctrl.signal.aborted) {
        try {
          await this.pollOnce(ctrl.signal);
        } catch (err) {
          if (ctrl.signal.aborted) break;
          this.#log.error("fallo en getUpdates", { error: String(err) });
          await sleep(this.#retryDelayMs, ctrl.signal);
        }
        // Cede el turno al event loop: si `getUpdates` responde al instante (servidor
        // Bot API local, un doble), el bucle no debe acaparar el proceso.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();
  }

  /** Detiene el bucle, cancela la petición en curso y espera a que termine. */
  async stop(): Promise<void> {
    this.#ctrl?.abort();
    await this.#loop;
    this.#loop = undefined;
    this.#ctrl = undefined;
  }

  /** Borra el webhook para poder usar long polling. */
  async deleteWebhook(dropPendingUpdates = false): Promise<void> {
    await this.#api.call("deleteWebhook", { drop_pending_updates: dropPendingUpdates });
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}
