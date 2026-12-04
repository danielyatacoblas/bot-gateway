/**
 * <bot-gateway-chat>: web component del canal web de bot-gateway.
 * JS puro, sin build ni dependencias. Se usa con:
 *
 *   <script type="module" src="bot-gateway-chat.js"></script>
 *   <bot-gateway-chat mode="mock"></bot-gateway-chat>
 *   <bot-gateway-chat mode="replay" src="conversation.json" autoplay></bot-gateway-chat>
 *   <bot-gateway-chat mode="live" endpoint="https://gateway.ejemplo.com"></bot-gateway-chat>
 *
 * Modos:
 * - `mock` (por defecto sin `endpoint` ni `src`): reglas deterministas en el navegador, sin red.
 * - `replay`: reproduce una conversación grabada `{ source, turns: [{ role, text }] }`.
 * - `live`: pide sesión a `POST {endpoint}/web/session`, envía con `fetch` y recibe por SSE.
 *
 * Seguridad: todo texto del usuario o del bot se pinta con `textContent`, nunca con
 * `innerHTML`. Las imágenes solo aceptan URLs http(s). Siempre se muestra la fuente
 * real de las respuestas (`source`): este componente nunca dice que es un LLM si no lo es.
 *
 * Atributos: `mode`, `endpoint`, `src`, `autoplay`, `delay` (ms entre turnos en replay),
 * `mock-delay` (ms de "pensando" en mock), `heading` (título visible).
 * Variables CSS: `--bgc-accent`, `--bgc-bg`, `--bgc-fg`, `--bgc-muted`, `--bgc-bot-bg`,
 * `--bgc-user-fg`, `--bgc-border`, `--bgc-radius`, `--bgc-font`, `--bgc-height`, `--bgc-max-width`.
 */

/** @typedef {{ type: "text", text: string }
 *   | { type: "image", url: string, mime: string, caption?: string }
 *   | { type: "audio", url: string, mime: string, transcript?: string }
 *   | { type: "location", lat: number, lng: number, label?: string }
 *   | { type: "buttons", text: string, options: { id: string, label: string }[] }
 *   | { type: "button_reply", id: string, label: string }} Part */

/** @typedef {{ role: "user" | "assistant", text: string }} ReplayTurn */
/** @typedef {{ source: string, turns: ReplayTurn[] }} Recording */
/** @typedef {{ name?: string }} MockMemory */

export const TAG = "bot-gateway-chat";
export const MAX_TEXT = 2000;
export const SOURCE_MOCK = "demo sin LLM (respuestas simuladas)";
export const SOURCE_LIVE = "en vivo";

/**
 * Respuesta del modo mock: eco + memoria del nombre. Pura y determinista.
 * @param {string} text
 * @param {MockMemory} memory
 * @returns {{ parts: Part[], memory: MockMemory }}
 */
export function mockReply(text, memory) {
  const clean = text.trim();
  const plain = clean.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (/(como me llamo|cual es mi nombre)/.test(plain)) {
    return {
      parts: [
        {
          type: "text",
          text: memory.name
            ? `Te llamas ${memory.name}.`
            : "Aún no me lo has dicho. Escribe «me llamo …».",
        },
      ],
      memory,
    };
  }
  const named = /(?:me llamo|mi nombre es)\s+([\p{L}\p{M}' -]{1,40})/iu.exec(clean);
  if (named?.[1]) {
    const name = named[1].trim().split(/\s+/).slice(0, 3).join(" ");
    if (name) return { parts: [{ type: "text", text: `Mucho gusto, ${name}.` }], memory: { name } };
  }
  if (/^(hola|buenas|hey|buenos dias|buenas tardes)\b/.test(plain)) {
    return {
      parts: [
        {
          type: "buttons",
          text: "¡Hola! Soy una demo sin LLM: repito lo que escribes y recuerdo tu nombre.",
          options: [
            { id: "nombre", label: "Me llamo Ana" },
            { id: "pregunta", label: "¿Cómo me llamo?" },
          ],
        },
      ],
      memory,
    };
  }
  return { parts: [{ type: "text", text: `Dijiste: «${clean}»` }], memory };
}

/**
 * Valida una conversación grabada (entrada externa).
 * @param {unknown} data
 * @returns {Recording}
 */
export function parseRecording(data) {
  if (
    typeof data !== "object" ||
    data === null ||
    !Array.isArray(/** @type {any} */ (data).turns)
  ) {
    throw new Error("conversación grabada inválida: falta turns[]");
  }
  const raw = /** @type {{ source?: unknown, turns: unknown[] }} */ (data);
  const turns = raw.turns.map((t, i) => {
    const turn = /** @type {{ role?: unknown, text?: unknown }} */ (t ?? {});
    if ((turn.role !== "user" && turn.role !== "assistant") || typeof turn.text !== "string") {
      throw new Error(`conversación grabada inválida: turns[${i}]`);
    }
    return /** @type {ReplayTurn} */ ({ role: turn.role, text: turn.text });
  });
  const source =
    typeof raw.source === "string" && raw.source.trim() ? raw.source.trim() : "desconocido";
  return { source, turns };
}

/**
 * Solo URLs http(s): evita `javascript:` y `data:` en imágenes del bot.
 * @param {string} url
 * @returns {string | undefined}
 */
function safeUrl(url) {
  try {
    const u = new URL(url, globalThis.location?.href);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** @returns {string} */
function newId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Crea un elemento con atributos y texto. Nunca usa innerHTML.
 * @param {string} tag
 * @param {Record<string, string>} [attrs]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

const CSS = `
:host {
  --_accent: var(--bgc-accent, #2563eb);
  --_bg: var(--bgc-bg, #ffffff);
  --_fg: var(--bgc-fg, #111827);
  --_muted: var(--bgc-muted, #6b7280);
  --_bot-bg: var(--bgc-bot-bg, #f3f4f6);
  --_user-fg: var(--bgc-user-fg, #ffffff);
  --_border: var(--bgc-border, #e5e7eb);
  --_radius: var(--bgc-radius, 14px);
  display: block;
  width: 100%;
  max-width: var(--bgc-max-width, 420px);
  font-family: var(--bgc-font, system-ui, -apple-system, "Segoe UI", sans-serif);
  color: var(--_fg);
}
@media (prefers-color-scheme: dark) {
  :host {
    --_bg: var(--bgc-bg, #111827);
    --_fg: var(--bgc-fg, #f9fafb);
    --_muted: var(--bgc-muted, #9ca3af);
    --_bot-bg: var(--bgc-bot-bg, #1f2937);
    --_border: var(--bgc-border, #374151);
  }
}
:host([hidden]) { display: none; }
* { box-sizing: border-box; }
.chat {
  display: flex; flex-direction: column; height: var(--bgc-height, 480px);
  background: var(--_bg); border: 1px solid var(--_border); border-radius: var(--_radius);
  overflow: hidden;
}
header {
  display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; justify-content: space-between;
  padding: 10px 14px; border-bottom: 1px solid var(--_border);
}
.title { font-weight: 600; font-size: 0.95rem; margin: 0; }
.source {
  font-size: 0.72rem; color: var(--_muted); border: 1px solid var(--_border);
  border-radius: 999px; padding: 2px 8px;
}
.log {
  flex: 1; overflow-y: auto; list-style: none; margin: 0; padding: 12px;
  display: flex; flex-direction: column; gap: 8px;
}
.msg { display: flex; flex-direction: column; max-width: 85%; gap: 6px; }
.msg.user { align-self: flex-end; align-items: flex-end; }
.msg.assistant { align-self: flex-start; }
.msg.system { align-self: center; max-width: 100%; }
.bubble {
  margin: 0; padding: 8px 12px; border-radius: var(--_radius); line-height: 1.4;
  white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.92rem;
}
.user .bubble { background: var(--_accent); color: var(--_user-fg); }
.assistant .bubble { background: var(--_bot-bg); }
.system .bubble { color: var(--_muted); font-size: 0.8rem; background: none; }
.msg img { max-width: 100%; border-radius: calc(var(--_radius) / 2); }
.options { display: flex; flex-wrap: wrap; gap: 6px; }
button {
  font: inherit; font-size: 0.85rem; cursor: pointer; border-radius: 999px;
  border: 1px solid var(--_accent); background: transparent; color: var(--_accent); padding: 6px 12px;
}
button:disabled { opacity: 0.5; cursor: default; }
button.primary { background: var(--_accent); color: var(--_user-fg); }
button:focus-visible, input:focus-visible { outline: 2px solid var(--_accent); outline-offset: 2px; }
.status { margin: 0; padding: 0 14px; min-height: 1.2em; font-size: 0.75rem; color: var(--_muted); }
.composer, .controls { display: flex; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--_border); }
.composer input {
  flex: 1; min-width: 0; font: inherit; font-size: 0.92rem; color: inherit; background: transparent;
  border: 1px solid var(--_border); border-radius: 999px; padding: 8px 12px;
}
.controls { justify-content: flex-end; }
[hidden] { display: none !important; }
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
@media (max-width: 480px) {
  :host { max-width: none; }
  .msg { max-width: 92%; }
}
`;

const Base = /** @type {typeof HTMLElement} */ (
  typeof HTMLElement === "undefined" ? class {} : HTMLElement
);

export class BotGatewayChat extends Base {
  constructor() {
    super();
    /** @type {ShadowRoot} */
    this._root = this.attachShadow({ mode: "open" });
    /** @type {MockMemory} */
    this._memory = {};
    /** @type {Set<string>} */
    this._seen = new Set();
    /** @type {Recording | undefined} */
    this._recording = undefined;
    this._turn = 0;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this._timer = undefined;
    /** @type {EventSource | undefined} */
    this._events = undefined;
    /** @type {{ session_id: string, token: string, expires_at: number } | undefined} */
    this._session = undefined;
    this._built = false;
    /** Se resuelve cuando el modo terminó de arrancar (replay cargado, live conectado). */
    /** @type {Promise<void>} */
    this.ready = Promise.resolve();
  }

  /** @returns {"mock" | "replay" | "live"} */
  get mode() {
    const m = this.getAttribute("mode");
    if (m === "mock" || m === "replay" || m === "live") return m;
    if (this.getAttribute("endpoint")) return "live";
    if (this.getAttribute("src")) return "replay";
    return "mock";
  }

  connectedCallback() {
    if (this._built) return;
    this._built = true;
    this._build();
    const mode = this.mode;
    this._composer.hidden = mode === "replay";
    this._controls.hidden = mode !== "replay";
    if (mode === "mock") {
      this._setSource(SOURCE_MOCK);
    } else if (mode === "replay") {
      this._setSource("cargando…");
      this.ready = this._loadRecording();
    } else {
      this._setSource(SOURCE_LIVE);
      this.ready = this._connect().catch((err) => this._status(`Sin conexión: ${String(err)}`));
    }
  }

  disconnectedCallback() {
    this._stopAutoplay();
    this._events?.close();
    this._events = undefined;
    this._built = false;
    this._root.replaceChildren();
  }

  /**
   * Envía un mensaje del usuario (modos mock y live).
   * @param {string} text
   * @returns {Promise<void>}
   */
  async send(text) {
    const clean = String(text).trim();
    if (!clean) return;
    if (clean.length > MAX_TEXT) {
      this._status(`El mensaje supera ${MAX_TEXT} caracteres.`);
      return;
    }
    const mode = this.mode;
    if (mode === "replay") return;
    this._append("user", [{ type: "text", text: clean }]);
    if (mode === "mock") {
      const { parts, memory } = mockReply(clean, this._memory);
      this._memory = memory;
      const delay = Number(this.getAttribute("mock-delay") ?? 400);
      await new Promise((r) => setTimeout(r, Number.isFinite(delay) ? delay : 0));
      this._append("assistant", parts);
      return;
    }
    await this._sendLive(clean);
  }

  /**
   * Muestra el siguiente turno grabado (modo replay). Falso si ya no hay más.
   * @returns {boolean}
   */
  next() {
    const rec = this._recording;
    if (!rec || this._turn >= rec.turns.length) return false;
    const turn = /** @type {ReplayTurn} */ (rec.turns[this._turn]);
    this._turn++;
    this._append(turn.role, [{ type: "text", text: turn.text }]);
    if (this._turn >= rec.turns.length) {
      this._stopAutoplay();
      this._nextBtn.disabled = true;
      this._playBtn.disabled = true;
      this._status("Fin de la conversación grabada.");
    }
    return true;
  }

  // ---------- construcción ----------

  _build() {
    const style = el("style");
    style.textContent = CSS;
    const heading = this.getAttribute("heading") || "Asistente";
    const section = el("section", { class: "chat", "aria-label": heading });
    const header = el("header");
    header.append(el("h2", { class: "title" }, heading));
    this._source = el("span", { class: "source", part: "source" });
    header.append(this._source);

    this._log = el("ol", {
      class: "log",
      role: "log",
      "aria-live": "polite",
      "aria-relevant": "additions",
      "aria-label": "Mensajes",
      tabindex: "0",
    });
    this._statusEl = el("p", { class: "status", role: "status" });

    const form = /** @type {HTMLFormElement} */ (el("form", { class: "composer" }));
    const input = /** @type {HTMLInputElement} */ (
      el("input", {
        id: "bgc-input",
        type: "text",
        maxlength: String(MAX_TEXT),
        autocomplete: "off",
        placeholder: "Escribe un mensaje…",
      })
    );
    form.append(
      el("label", { for: "bgc-input", class: "sr-only" }, "Mensaje"),
      input,
      el("button", { type: "submit", class: "primary" }, "Enviar"),
    );
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const text = input.value;
      input.value = "";
      void this.send(text);
    });
    this._input = input;
    this._composer = form;

    const controls = el("div", { class: "controls", role: "group", "aria-label": "Reproducción" });
    this._playBtn = /** @type {HTMLButtonElement} */ (
      el("button", { type: "button" }, "Reproducir")
    );
    this._nextBtn = /** @type {HTMLButtonElement} */ (
      el("button", { type: "button", class: "primary" }, "Siguiente")
    );
    this._playBtn.addEventListener("click", () => {
      if (this._timer) this._stopAutoplay();
      else this._startAutoplay();
    });
    this._nextBtn.addEventListener("click", () => this.next());
    controls.append(this._playBtn, this._nextBtn);
    this._controls = controls;

    section.append(header, this._log, this._statusEl, form, controls);
    this._root.replaceChildren(style, section);
  }

  /** @param {string} source */
  _setSource(source) {
    this._source.textContent = `Fuente: ${source}`;
    this._source.title = "Origen real de las respuestas";
  }

  /** @param {string} text */
  _status(text) {
    this._statusEl.textContent = text;
  }

  /**
   * Pinta un mensaje. Solo `textContent`: el texto nunca se interpreta como HTML.
   * @param {"user" | "assistant" | "system"} role
   * @param {Part[]} parts
   */
  _append(role, parts) {
    const li = el("li", { class: `msg ${role}` });
    const who = role === "user" ? "Tú" : role === "assistant" ? "Asistente" : "Aviso";
    li.append(el("span", { class: "sr-only" }, `${who}:`));
    for (const part of parts) li.append(this._renderPart(part, role));
    this._log.append(li);
    this._log.scrollTop = this._log.scrollHeight;
  }

  /**
   * @param {Part} part
   * @param {string} role
   * @returns {Node}
   */
  _renderPart(part, role) {
    switch (part.type) {
      case "text":
        return el("p", { class: "bubble" }, part.text);
      case "image": {
        const url = safeUrl(part.url);
        if (!url) return el("p", { class: "bubble" }, part.caption ?? "[imagen]");
        const fig = el("figure");
        fig.append(el("img", { src: url, alt: part.caption ?? "Imagen", loading: "lazy" }));
        if (part.caption) fig.append(el("figcaption", { class: "bubble" }, part.caption));
        return fig;
      }
      case "buttons": {
        const wrap = el("div");
        wrap.append(el("p", { class: "bubble" }, part.text));
        const group = el("div", { class: "options", role: "group", "aria-label": part.text });
        for (const opt of part.options) {
          const btn = /** @type {HTMLButtonElement} */ (
            el("button", { type: "button" }, opt.label)
          );
          btn.addEventListener("click", () => {
            for (const b of group.querySelectorAll("button")) b.disabled = true;
            void this.send(opt.label);
          });
          if (role !== "assistant") btn.disabled = true;
          group.append(btn);
        }
        wrap.append(group);
        return wrap;
      }
      case "audio":
        return el("p", { class: "bubble" }, part.transcript ?? "[audio]");
      case "location":
        return el("p", { class: "bubble" }, part.label ?? `${part.lat}, ${part.lng}`);
      case "button_reply":
        return el("p", { class: "bubble" }, part.label);
      default:
        return el("p", { class: "bubble" }, "[contenido no soportado]");
    }
  }

  // ---------- replay ----------

  async _loadRecording() {
    const src = this.getAttribute("src");
    try {
      if (!src) throw new Error("falta el atributo src");
      const res = await fetch(src);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this._recording = parseRecording(await res.json());
      this._turn = 0;
      this._setSource(this._recording.source);
      this._status(`${this._recording.turns.length} turnos grabados.`);
      if (this.hasAttribute("autoplay")) this._startAutoplay();
    } catch (err) {
      this._setSource("sin datos");
      this._nextBtn.disabled = true;
      this._playBtn.disabled = true;
      this._status(`No se pudo cargar la conversación: ${String(err)}`);
    }
  }

  _startAutoplay() {
    const delay = Number(this.getAttribute("delay") ?? 1500);
    this._playBtn.textContent = "Pausa";
    this._timer = setInterval(() => this.next(), Number.isFinite(delay) ? delay : 1500);
  }

  _stopAutoplay() {
    if (this._timer) clearInterval(this._timer);
    this._timer = undefined;
    if (this._playBtn) this._playBtn.textContent = "Reproducir";
  }

  // ---------- live ----------

  /** @returns {string} */
  _endpoint() {
    return (this.getAttribute("endpoint") ?? "").replace(/\/+$/, "");
  }

  async _connect() {
    const res = await fetch(`${this._endpoint()}/web/session`, { method: "POST" });
    if (!res.ok) throw new Error(`sesión rechazada (HTTP ${res.status})`);
    this._session = await res.json();
    this._openEvents();
    this._status("");
  }

  _openEvents() {
    const s = this._session;
    if (!s) return;
    this._events?.close();
    // EventSource no admite cabeceras: el token (de corta vida) va en la query.
    const q = `session_id=${encodeURIComponent(s.session_id)}&token=${encodeURIComponent(s.token)}`;
    const es = new EventSource(`${this._endpoint()}/web/events?${q}`);
    es.addEventListener("reply", (ev) => {
      const msg = /** @type {MessageEvent<string>} */ (ev);
      if (msg.lastEventId && this._seen.has(msg.lastEventId)) return;
      if (msg.lastEventId) this._seen.add(msg.lastEventId);
      try {
        const data = JSON.parse(msg.data);
        if (Array.isArray(data.parts)) this._append("assistant", data.parts);
      } catch {
        // evento mal formado: se ignora
      }
    });
    es.addEventListener("error", () => {
      // Sesión vencida: el servidor cierra y EventSource no reintenta. Pedir una nueva.
      if (es.readyState === 2 && this._built) {
        this._status("Reconectando…");
        this._connect().catch(() => this._status("Sin conexión con el asistente."));
      }
    });
    this._events = es;
  }

  /** @param {string} text */
  async _sendLive(text, retried = false) {
    try {
      await this.ready;
      if (!this._session) await this._connect();
      const s = this._session;
      if (!s) throw new Error("sin sesión");
      const res = await fetch(`${this._endpoint()}/web/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-session-id": s.session_id,
          "x-session-token": s.token,
        },
        body: JSON.stringify({ session_id: s.session_id, id: newId(), text }),
      });
      if (res.status === 401 && !retried) {
        await this._connect();
        return this._sendLive(text, true);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      this._append("system", [{ type: "text", text: `No se pudo enviar: ${String(err)}` }]);
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get(TAG)) {
  customElements.define(TAG, BotGatewayChat);
}
