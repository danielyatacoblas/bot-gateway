import {
  assertSecret,
  type ConversationInfo,
  type Gateway,
  type Store,
  type Turn,
} from "@bot-gateway/core";
import { type Context, Hono, type Next } from "hono";
import { basicAuth } from "hono/basic-auth";
import { csrf } from "hono/csrf";
import { html, raw } from "hono/html";

export interface PanelOptions {
  gateway: Gateway;
  store: Store;
  /** Contraseña del panel (usuario `admin`). Mínimo 32 caracteres. */
  password: string;
  /** Orígenes desde los que se aceptan formularios (defensa CSRF). */
  allowedOrigins?: string[];
}

/**
 * Panel mínimo: lista conversaciones con costo, muestra turnos,
 * permite tomar/soltar una conversación (handoff) y responder como humano.
 * HTML de servidor sin JS; todo texto pasa por el escape de `hono/html`.
 */
export function panelRoutes(opts: PanelOptions): Hono {
  const password = assertSecret(opts.password, "PANEL_PASSWORD");
  const { gateway, store } = opts;
  const app = new Hono();

  // Anti-clickjacking: "Tomar" es un solo clic y un POST enmarcado traería el Origin propio.
  const noFrames = async (c: Context, next: Next) => {
    await next();
    c.header("X-Frame-Options", "DENY");
    c.header(
      "Content-Security-Policy",
      "frame-ancestors 'none'; default-src 'self'; style-src 'unsafe-inline'",
    );
    c.header("Cache-Control", "no-store");
  };
  app.use("/panel", noFrames);
  app.use("/panel/*", noFrames);
  app.use("/panel/*", basicAuth({ username: "admin", password }));
  app.use("/panel", basicAuth({ username: "admin", password }));
  // Basic auth viaja sola en cada petición del navegador: los POST exigen origen propio.
  app.use("/panel/*", csrf(opts.allowedOrigins ? { origin: opts.allowedOrigins } : {}));

  app.get("/panel", (c) => c.html(listPage(store.listConversations(100))));

  app.get("/panel/c/:id", (c) => {
    const conv = store.conversation(c.req.param("id"));
    if (!conv)
      return c.html(layout("No encontrada", html`<p>Conversación no encontrada.</p>`), 404);
    return c.html(conversationPage(conv, store.history(conv.id, 200)));
  });

  app.post("/panel/c/:id/take", (c) => {
    const id = c.req.param("id");
    if (!store.conversation(id)) return c.text("no encontrada", 404);
    gateway.takeOver(id);
    return c.redirect(`/panel/c/${encodeURIComponent(id)}`, 303);
  });

  app.post("/panel/c/:id/release", (c) => {
    const id = c.req.param("id");
    if (!store.conversation(id)) return c.text("no encontrada", 404);
    gateway.release(id);
    return c.redirect(`/panel/c/${encodeURIComponent(id)}`, 303);
  });

  app.post("/panel/c/:id/reply", async (c) => {
    const id = c.req.param("id");
    const conv = store.conversation(id);
    if (!conv) return c.text("no encontrada", 404);
    if (conv.mode !== "human") return c.text("toma la conversación antes de responder", 409);
    const form = await c.req.parseBody();
    const text = typeof form.text === "string" ? form.text.trim() : "";
    if (!text || text.length > 4_000) return c.text("texto vacío o demasiado largo", 400);
    gateway.replyAsHuman(id, text);
    return c.redirect(`/panel/c/${encodeURIComponent(id)}`, 303);
  });

  app.get("/panel/api/conversations", (c) =>
    c.json(store.listConversations(500).map(withoutContext)),
  );

  /** Exportación JSONL para evaluación externa (p. ej. un evaluador de agentes). Sin datos crudos. */
  app.get("/panel/api/export.jsonl", (c) => {
    const lines = store
      .listConversations(1_000)
      .map((conv) =>
        JSON.stringify({ ...withoutContext(conv), turns: store.history(conv.id, 1_000) }),
      );
    return c.body(`${lines.join("\n")}\n`, 200, { "content-type": "application/x-ndjson" });
  });

  return app;
}

function withoutContext(conv: ConversationInfo): Omit<ConversationInfo, "replyContext"> {
  // El contexto puede tener tokens de corta vida (Discord): no sale del servidor.
  const { replyContext: _ctx, ...rest } = conv;
  return rest;
}

const usd = (n: number) => `$${n.toFixed(6)}`;

function layout(title: string, body: ReturnType<typeof html>) {
  return html`<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} · bot-gateway</title>
    <style>
      ${raw(CSS)}
    </style>
  </head>
  <body>
    <header><a href="/panel">bot-gateway</a> · panel</header>
    <main>${body}</main>
  </body>
</html>`;
}

function listPage(convs: ConversationInfo[]) {
  const total = convs.reduce((s, c) => s + c.costUsd, 0);
  const equiv = convs.reduce((s, c) => s + c.equivalentUsd, 0);
  return layout(
    "Conversaciones",
    html`<h1>Conversaciones</h1>
      <p class="muted">
        Costo estimado total: <strong>${usd(total)}</strong> · equivalente si fuera Claude Haiku 5.5
        (estimación): ${usd(equiv)}
      </p>
      <table>
        <thead>
          <tr>
            <th>Conversación</th><th>Canal</th><th>Modo</th><th>Turnos</th>
            <th>Costo USD</th><th>Equiv. Haiku 5.5</th><th>Último</th>
          </tr>
        </thead>
        <tbody>
          ${convs.map(
            (c) => html`<tr>
              <td><a href="/panel/c/${encodeURIComponent(c.id)}">${c.id}</a></td>
              <td>${c.channel}</td>
              <td><span class="mode ${c.mode}">${c.mode === "human" ? "humano" : "bot"}</span></td>
              <td>${c.turns}</td>
              <td>${usd(c.costUsd)}</td>
              <td>${usd(c.equivalentUsd)}</td>
              <td>${c.lastAt}</td>
            </tr>`,
          )}
        </tbody>
      </table>`,
  );
}

function conversationPage(conv: ConversationInfo, turns: Turn[]) {
  const id = encodeURIComponent(conv.id);
  return layout(
    conv.id,
    html`<h1>${conv.id}</h1>
      <p class="muted">
        ${conv.channel} · ${conv.contactId} · costo ${usd(conv.costUsd)} · modo
        <span class="mode ${conv.mode}">${conv.mode === "human" ? "humano" : "bot"}</span>
      </p>
      <form method="post" action="/panel/c/${id}/${conv.mode === "human" ? "release" : "take"}">
        <button>${conv.mode === "human" ? "Devolver al bot" : "Tomar conversación"}</button>
      </form>
      <ol class="turns">
        ${turns.map((t) => html`<li class="${t.role}"><small>${t.at}</small><p>${t.text}</p></li>`)}
      </ol>
      ${
        conv.mode === "human"
          ? html`<form method="post" action="/panel/c/${id}/reply" class="reply">
              <label for="text">Responder como humano</label>
              <textarea id="text" name="text" required maxlength="4000"></textarea>
              <button>Enviar</button>
            </form>`
          : ""
      }`,
  );
}

const CSS = `
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; } header { padding: .75rem 1rem; border-bottom: 1px solid #8884; }
header a { font-weight: 600; text-decoration: none; color: inherit; }
main { max-width: 960px; margin: 0 auto; padding: 1rem; }
table { width: 100%; border-collapse: collapse; font-size: .9rem; }
th, td { text-align: left; padding: .4rem; border-bottom: 1px solid #8883; }
.muted { opacity: .75; } .mode { padding: 0 .4rem; border-radius: .3rem; background: #8882; }
.mode.human { background: #f5a62344; }
.turns { list-style: none; padding: 0; } .turns li { margin: .5rem 0; padding: .5rem .75rem; border-radius: .5rem; }
.turns li.user { background: #8881; } .turns li.assistant { background: #3b82f622; }
.turns p { margin: .2rem 0 0; white-space: pre-wrap; }
.reply { display: grid; gap: .5rem; } textarea { min-height: 5rem; }
`;
