import type { Gateway, WebhookResponse } from "@bot-gateway/core";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { WEB_SESSION_ID_HEADER, WEB_SESSION_TOKEN_HEADER, type WebChannel } from "./channel.ts";
import type { WebEvent } from "./hub.ts";

export interface WebRoutesOptions {
  /** Cada cuánto se manda un comentario SSE para que proxies no corten la conexión. */
  heartbeatMs?: number;
  /** Tamaño máximo del cuerpo de `POST /web/messages`. */
  maxBodyBytes?: number;
  /** Streams SSE abiertos por sesión (pestañas). Por defecto 2. */
  maxStreamsPerSession?: number;
  /** Streams SSE abiertos en total en este proceso. Por defecto 500. */
  maxStreams?: number;
}

const ALLOWED_HEADERS = `content-type, ${WEB_SESSION_ID_HEADER}, ${WEB_SESSION_TOKEN_HEADER}`;

/**
 * Rutas del canal web, para montar en la app del servidor:
 *   app.route("/", webRoutes(gateway, webChannel));
 *
 * - `OPTIONS /web/*`: preflight CORS, solo para orígenes de la lista blanca.
 * - `POST /web/session`: emite una sesión firmada (403 si el origen no está permitido).
 * - `POST /web/messages`: cuerpo crudo y cabeceras a `gateway.handleWebhook("web", …)`.
 * - `GET /web/events?session_id=&token=`: SSE con `event: reply`.
 *
 * Riesgo conocido: `EventSource` no permite cabeceras, así que el token viaja en la
 * query y puede quedar en logs de proxies. Por eso el token es de corta vida
 * (15 min por defecto), solo sirve para leer las respuestas de su propia sesión
 * y la conexión SSE se cierra al vencer.
 */
export function webRoutes(
  gateway: Gateway,
  channel: WebChannel,
  opts: WebRoutesOptions = {},
): Hono {
  const app = new Hono();
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const maxSize = opts.maxBodyBytes ?? 16_384;
  const maxPerSession = opts.maxStreamsPerSession ?? 2;
  const maxStreams = opts.maxStreams ?? 500;
  let openStreams = 0;

  // CORS por origen: eco del origen exacto, sin credenciales. Nunca `*`.
  app.use("/web/*", async (c, next) => {
    const origin = c.req.header("origin");
    const allowed = channel.isAllowedOrigin(origin);
    if (c.req.method === "OPTIONS") {
      if (!allowed) return c.body(null, 403, { Vary: "Origin" });
      return c.body(null, 204, {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": ALLOWED_HEADERS,
        "Access-Control-Max-Age": "600",
        Vary: "Origin",
      });
    }
    await next();
    c.res.headers.append("Vary", "Origin");
    if (allowed) c.res.headers.set("Access-Control-Allow-Origin", origin);
  });

  app.post("/web/session", (c) => {
    const session = channel.issueSession(c.req.header("origin"));
    if (!session) return c.json({ error: "origen no permitido" }, 403);
    c.header("Cache-Control", "no-store");
    return c.json({
      session_id: session.sessionId,
      token: session.token,
      expires_at: session.expiresAt,
    });
  });

  app.post(
    "/web/messages",
    bodyLimit({ maxSize, onError: (c) => c.json({ error: "cuerpo demasiado grande" }, 413) }),
    async (c) => {
      // Cuerpo crudo: igual que en /webhooks, el adaptador valida sobre lo recibido.
      const rawBody = await c.req.text();
      const headers: Record<string, string> = {};
      c.req.raw.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return reply(c, gateway.handleWebhook(channel.name, { rawBody, headers }));
    },
  );

  app.get("/web/events", (c) => {
    const origin = c.req.header("origin");
    // Un EventSource del mismo origen no manda `Origin`; si viene, debe estar permitido.
    if (origin !== undefined && !channel.isAllowedOrigin(origin)) {
      return c.json({ error: "origen no permitido" }, 403);
    }
    const sessionId = c.req.query("session_id");
    const token = c.req.query("token");
    if (!channel.verifySession(sessionId, token).ok || !sessionId || !token) {
      return c.json({ error: "sesión inválida" }, 401);
    }
    // Cada stream retiene un listener y un temporizador: con tope por sesión y global.
    const conversationId = `web:${sessionId}`;
    if (channel.hub.subscriberCount(conversationId) >= maxPerSession) {
      return c.json({ error: "demasiadas conexiones para esta sesión" }, 429);
    }
    if (openStreams >= maxStreams) return c.json({ error: "servidor ocupado" }, 503);
    openStreams++;
    const stream = sseStream({
      conversationId,
      onClose: () => {
        openStreams--;
      },
      channel,
      heartbeatMs,
      // Cerrar al vencer el token: el widget pide sesión nueva y reconecta.
      ttlMs: channel.sessionRemainingMs(token),
      signal: c.req.raw.signal,
    });
    return c.body(stream, 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
  });

  return app;
}

function sseStream(args: {
  conversationId: string;
  channel: WebChannel;
  heartbeatMs: number;
  ttlMs: number;
  signal: AbortSignal;
  onClose: () => void;
}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const write = (chunk: string) => {
        if (!closed) controller.enqueue(encoder.encode(chunk));
      };
      const close = () => {
        if (closed) return;
        cleanup();
        try {
          controller.close();
        } catch {
          // ya cerrado por el cliente
        }
      };
      // Lo primero: abre la conexión en el cliente y fija el reintento.
      write("retry: 3000\n: conectado\n\n");
      const unsubscribe = args.channel.hub.subscribe(args.conversationId, (ev: WebEvent) => {
        write(`event: reply\nid: ${ev.id}\ndata: ${JSON.stringify({ parts: ev.parts })}\n\n`);
      });
      const heartbeat = setInterval(() => write(": ping\n\n"), args.heartbeatMs);
      const expiry = setTimeout(close, Math.max(0, args.ttlMs));
      heartbeat.unref?.();
      expiry.unref?.();
      const onAbort = () => close();
      args.signal.addEventListener("abort", onAbort, { once: true });
      cleanup = () => {
        if (closed) return;
        closed = true;
        args.onClose();
        unsubscribe();
        clearInterval(heartbeat);
        clearTimeout(expiry);
        args.signal.removeEventListener("abort", onAbort);
      };
    },
    cancel() {
      cleanup();
    },
  });
}

function reply(c: Context, res: WebhookResponse) {
  const status = res.status as ContentfulStatusCode;
  return typeof res.body === "string" ? c.text(res.body, status) : c.json(res.body, status);
}
