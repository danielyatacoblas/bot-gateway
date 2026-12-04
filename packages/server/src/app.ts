import { type WebChannel, webRoutes } from "@bot-gateway/channel-web";
import { type Gateway, RateLimiter, type Store, type WebhookResponse } from "@bot-gateway/core";
import { panelRoutes } from "@bot-gateway/panel";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export interface AppOptions {
  /** Tamaño máximo del cuerpo de un webhook. */
  maxBodyBytes?: number;
  /** Canal web: monta `/web/*` (sesión, mensajes, SSE). Misma instancia que en el Gateway. */
  web?: WebChannel;
  /** Panel en `/panel` (solo si hay contraseña). */
  panel?: { store: Store; password: string; allowedOrigins?: string[] };
  /**
   * Solo detrás de un proxy propio (Cloud Run, nginx): usa el último salto de
   * `X-Forwarded-For`, el que puso ese proxy. Sin proxy, la IP del socket.
   */
  trustProxy?: boolean;
}

/** IP del cliente para límites. El primer valor de XFF lo controla el cliente: nunca se usa. */
export function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const hops = c.req
      .header("x-forwarded-for")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const last = hops?.at(-1);
    if (last) return last;
  }
  try {
    return getConnInfo(c).remote.address ?? "desconocida";
  } catch {
    return "desconocida"; // sin socket (app.request en pruebas)
  }
}

export function createApp(gateway: Gateway, opts: AppOptions = {}): Hono {
  const app = new Hono();
  const maxSize = opts.maxBodyBytes ?? 1_000_000;

  if (opts.web) {
    // Emitir sesiones es gratis para quien llama: se limita por IP (best effort tras proxy).
    const sessions = new RateLimiter({
      perContact: { capacity: 10, refillPerSec: 0.1 },
      global: { capacity: 200, refillPerSec: 5 },
    });
    app.post("/web/session", async (c, next) => {
      const ip = clientIp(c, opts.trustProxy ?? false);
      if (!sessions.take(ip, Date.now()).ok) return c.json({ error: "demasiadas sesiones" }, 429);
      await next();
    });
    app.route("/", webRoutes(gateway, opts.web));
  }
  if (opts.panel) {
    app.route(
      "/",
      panelRoutes({
        gateway,
        store: opts.panel.store,
        password: opts.panel.password,
        ...(opts.panel.allowedOrigins ? { allowedOrigins: opts.panel.allowedOrigins } : {}),
      }),
    );
  }

  app.get("/health", (c) => c.json({ ok: true, channels: gateway.channelNames() }));

  app.post(
    "/webhooks/:channel",
    bodyLimit({ maxSize, onError: (c) => c.json({ error: "cuerpo demasiado grande" }, 413) }),
    async (c) => {
      // Cuerpo crudo: la firma se verifica sobre los bytes recibidos, no sobre un JSON re-serializado.
      const rawBody = await c.req.text();
      const headers: Record<string, string> = {};
      c.req.raw.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return reply(c, gateway.handleWebhook(c.req.param("channel"), { rawBody, headers }));
    },
  );

  // Verificación de suscripción por GET (WhatsApp `hub.challenge`).
  app.get("/webhooks/:channel", (c) =>
    reply(c, gateway.handleSubscribe(c.req.param("channel"), c.req.query())),
  );

  app.notFound((c) => c.json({ error: "no encontrado" }, 404));
  app.onError((err, c) => {
    // 401 de basicAuth, 403 de csrf, 413 de bodyLimit: respuestas deliberadas, no fallos.
    if (err instanceof HTTPException) return err.getResponse();
    console.error(
      JSON.stringify({ level: "error", msg: "error no controlado", error: String(err) }),
    );
    return c.json({ error: "error interno" }, 500);
  });

  return app;
}

function reply(c: Context, res: WebhookResponse) {
  const status = res.status as ContentfulStatusCode;
  return typeof res.body === "string" ? c.text(res.body, status) : c.json(res.body, status);
}
