import type { FetchLike } from "@bot-gateway/core";

export const TELEGRAM_API_BASE = "https://api.telegram.org";

/** Forma del token de BotFather: `<id numérico>:<clave>`. */
const BOT_TOKEN_RE = /^\d{1,20}:[A-Za-z0-9_-]{20,128}$/;

/** Valida el token sin incluirlo nunca en el mensaje de error. */
export function assertBotToken(token: string | undefined): string {
  if (!token || !BOT_TOKEN_RE.test(token)) {
    throw new Error("TELEGRAM_BOT_TOKEN falta o no tiene el formato <id>:<clave> de BotFather");
  }
  return token;
}

/** Error de la Bot API. El mensaje nunca contiene la URL ni el token. */
export class TelegramApiError extends Error {
  readonly method: string;
  /** Estado HTTP; `undefined` si no hubo respuesta (red caída, cancelado). */
  readonly status: number | undefined;
  /** Segundos que Telegram pide esperar (HTTP 429). */
  readonly retryAfterSec: number | undefined;

  constructor(
    method: string,
    status: number | undefined,
    description: string,
    retryAfterSec?: number,
  ) {
    super(`Telegram ${method} falló${status ? ` (HTTP ${status})` : ""}: ${description}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

export interface TelegramApiOptions {
  botToken: string;
  fetch?: FetchLike;
  apiBase?: string;
}

/**
 * Cliente mínimo de la Bot API (`POST {apiBase}/bot{token}/{método}` con JSON).
 * El token vive en un campo privado: no aparece en `JSON.stringify` ni en `inspect`,
 * y se borra de cualquier texto de error antes de lanzarlo.
 */
export class TelegramApi {
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #base: string;

  constructor(opts: TelegramApiOptions) {
    this.#token = assertBotToken(opts.botToken);
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#base = (opts.apiBase ?? TELEGRAM_API_BASE).replace(/\/+$/, "");
  }

  async call<T = unknown>(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.#base}/bot${this.#token}/${method}`;
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      // Los errores de red pueden citar la URL: solo se conserva el texto, sin token.
      const why = signal?.aborted ? "cancelado o sin respuesta a tiempo" : "error de red";
      throw new TelegramApiError(method, undefined, `${why}: ${this.#redact(errorText(err))}`);
    }

    let data: unknown;
    try {
      data = await res.json();
    } catch {
      data = undefined;
    }
    if (!res.ok || !isObject(data) || data.ok !== true) {
      const description =
        isObject(data) && typeof data.description === "string"
          ? data.description
          : res.statusText || "respuesta inválida";
      const params = isObject(data) && isObject(data.parameters) ? data.parameters : undefined;
      const retryAfter =
        params && typeof params.retry_after === "number" ? params.retry_after : undefined;
      throw new TelegramApiError(
        method,
        res.status,
        this.#redact(description.slice(0, 300)),
        retryAfter,
      );
    }
    return data.result as T;
  }

  #redact(text: string): string {
    return text.split(this.#token).join("<token>");
  }
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
