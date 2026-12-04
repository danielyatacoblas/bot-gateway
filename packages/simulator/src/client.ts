import { randomUUID } from "node:crypto";
import { type SimPayload, type SimUpdate, signSimRequest } from "@bot-gateway/channel-sim";

export interface PostResult {
  status: number;
  body: unknown;
}

/** Cómo llega el simulador al servidor: por HTTP real o por `app.request` en el mismo proceso. */
export type Poster = (
  path: string,
  init: { body: string; headers: Record<string, string> },
) => Promise<PostResult>;

/** Para un servidor Hono en el mismo proceso (pruebas, CLI). Pasa por las rutas reales. */
export function appPoster(app: {
  request(path: string, init: RequestInit): Response | Promise<Response>;
}): Poster {
  return async (path, init) => {
    const res = await app.request(path, { method: "POST", ...init });
    return { status: res.status, body: await res.json() };
  };
}

/** Para un servidor levantado aparte (`pnpm dev`). */
export function fetchPoster(baseUrl: string): Poster {
  return async (path, init) => {
    const res = await fetch(new URL(path, baseUrl), { method: "POST", ...init });
    return { status: res.status, body: await res.json() };
  };
}

export interface SimClientOptions {
  secret: string;
  post: Poster;
  /** Reloj en ms. */
  clock?: () => number;
}

/** Emite eventos firmados al webhook `/webhooks/sim`, como lo haría la plataforma de un canal. */
export class SimClient {
  private readonly secret: string;
  private readonly post: Poster;
  private readonly clock: () => number;

  constructor(opts: SimClientOptions) {
    this.secret = opts.secret;
    this.post = opts.post;
    this.clock = opts.clock ?? Date.now;
  }

  /** Mensaje de texto de un usuario. Devuelve también el evento, para poder reenviarlo. */
  async say(
    user: { id: string; name?: string },
    text: string,
    opts: { chatId?: string } = {},
  ): Promise<PostResult & { update: SimUpdate }> {
    const update: SimUpdate = {
      update_id: randomUUID(),
      date: Math.floor(this.clock() / 1000),
      user,
      ...(opts.chatId ? { chat_id: opts.chatId } : {}),
      text,
    };
    return { ...(await this.sendPayload({ updates: [update] })), update };
  }

  /** Reenvía el mismo evento (mismo `update_id`): así reintenta una plataforma real. */
  resend(update: SimUpdate): Promise<PostResult> {
    return this.sendPayload({ updates: [update] });
  }

  /** Envío de bajo nivel; `override` permite probar firmas o timestamps malos. */
  sendPayload(
    payload: SimPayload | unknown,
    override: { timestampSec?: number; headers?: Record<string, string> } = {},
  ): Promise<PostResult> {
    const body = JSON.stringify(payload);
    const ts = override.timestampSec ?? Math.floor(this.clock() / 1000);
    const headers = { ...signSimRequest(this.secret, body, ts), ...override.headers };
    return this.post("/webhooks/sim", { body, headers });
  }
}
