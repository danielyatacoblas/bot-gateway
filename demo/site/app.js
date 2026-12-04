// Demo multicanal de bot-gateway. JS puro, sin dependencias ni red externa.
// Lee los datos sintéticos de ../export/ y pinta todo con textContent (nunca innerHTML).

const EXPORT = "../export/";
const ORDER = ["sim", "telegram", "whatsapp", "slack", "discord", "web"];

/** Presentación de cada canal: nombre en texto, sin logos. */
const CHANNELS = {
  sim: { name: "Simulador", sub: "HMAC v1 · canal propio", avatar: "S" },
  telegram: { name: "Telegram", sub: "webhook · secret token", avatar: "B" },
  whatsapp: { name: "WhatsApp", sub: "Cloud API · X-Hub-Signature-256", avatar: "B" },
  slack: { name: "Slack", sub: "Events API · firma v0", avatar: "#" },
  discord: { name: "Discord", sub: "interacciones · Ed25519", avatar: "#" },
  web: { name: "Web", sub: "widget · sesión firmada + SSE", avatar: "B" },
};

const BOT_NAME = "bot-gateway";
const USER_NAME = "Ana";

/**
 * @param {string} tag
 * @param {Record<string, string>} [attrs]
 * @param {(Node | string | null | undefined)[]} [children]
 */
function h(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    if (c === null || c === undefined) continue;
    node.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(path) {
  const res = await fetch(EXPORT + path);
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${path}`);
  return res.json();
}

function clock(i) {
  return `10:${String(2 + i).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Mensajes con el aspecto de cada plataforma
// ---------------------------------------------------------------------------

/**
 * @param {string} ch canal
 * @param {"user" | "assistant"} role
 * @param {string} text
 * @param {number} i índice del turno
 */
function message(ch, role, text, i) {
  const isUser = role === "user";
  if (ch === "sim") {
    return h("li", { class: `msg term ${role}` }, [
      h("span", { class: "prompt" }, [isUser ? "ana ›" : "bot ‹"]),
      h("span", { class: "txt" }, [text]),
    ]);
  }
  if (ch === "slack" || ch === "discord") {
    const name = isUser ? USER_NAME : BOT_NAME;
    const head = h("div", { class: "row-head" }, [
      h("b", { class: "who" }, [name]),
      isUser ? null : h("span", { class: "app-tag" }, [ch === "slack" ? "APP" : "BOT"]),
      h("time", {}, [clock(i)]),
    ]);
    const body = [];
    if (ch === "discord" && isUser) {
      body.push(h("span", { class: "slash" }, ["/preguntar ", h("em", {}, ["texto:"])]));
    }
    body.push(text);
    return h("li", { class: `msg row ${role}` }, [
      h("span", { class: "av", "aria-hidden": "true" }, [name.slice(0, 1).toUpperCase()]),
      h("div", { class: "row-main" }, [head, h("p", { class: "row-text" }, body)]),
    ]);
  }
  // Burbujas: telegram, whatsapp, web
  const meta = h("span", { class: "meta" }, [
    clock(i),
    isUser && ch !== "web" ? h("span", { class: "ticks", "aria-hidden": "true" }, ["✓✓"]) : null,
  ]);
  return h("li", { class: `msg bubble ${role}` }, [h("p", {}, [text, meta])]);
}

function typing(ch) {
  if (ch === "discord") {
    return h("li", { class: "msg thinking" }, [`${BOT_NAME} está pensando…`]);
  }
  if (ch === "sim") {
    return h("li", { class: "msg term typing-term" }, [
      h("span", { class: "prompt" }, ["bot ‹"]),
      h("span", { class: "txt" }, ["procesando…"]),
    ]);
  }
  if (ch === "slack") {
    return h("li", { class: "msg thinking" }, [`${BOT_NAME} está escribiendo…`]);
  }
  return h("li", { class: "msg bubble assistant typing" }, [
    h("p", { "aria-label": "escribiendo" }, [h("i"), h("i"), h("i")]),
  ]);
}

function humanNotice(ch) {
  const text =
    ch === "sim"
      ? "[modo humano] el agente se detiene"
      : "Modo humano: responde una persona del equipo";
  return h("li", { class: "msg system human" }, [text]);
}

// ---------------------------------------------------------------------------
// Detalle técnico plegable de cada columna
// ---------------------------------------------------------------------------

function pre(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return h("pre", { class: "code" }, [text]);
}

function capabilitiesLine(c) {
  if (!c) return "sin datos";
  const yn = (b) => (b ? "sí" : "no");
  return `texto ≤ ${c.maxTextLength} · botones ≤ ${c.maxButtons} · imagen ${yn(c.image)} · audio ${yn(c.audio)} · ubicación ${yn(c.location)}`;
}

function techDetails(conv) {
  const userTurn = conv.turns.find((t) => t.role === "user" && /c[oó]mo me llamo/i.test(t.text));
  const idx = conv.turns.indexOf(userTurn);
  const reply = conv.turns[idx + 1];
  const wh = userTurn?.webhook ?? {};
  const sigHeaders = Object.entries(wh.headers ?? {}).filter(
    ([k]) => !["content-type", "origin", "x-session-id"].includes(k.toLowerCase()),
  );
  const resp = wh.response ?? {};
  const ackNote =
    conv.channel === "discord"
      ? "Acuse diferido: Discord exige respuesta en < 3 s; el texto llega después por PATCH."
      : "Acuse inmediato; el agente responde desde el worker.";
  const out = reply?.outbound?.[0];
  const outHead = out?.method ? `${out.method} ${out.url}` : (out?.channel_call ?? "sin llamada");
  const outBody = out?.body ?? out?.parts ?? {};

  return h("details", { class: "tech", "data-channel": conv.channel }, [
    h("summary", {}, ["Detalle técnico"]),
    h("div", { class: "tech-body" }, [
      h("p", { class: "tech-label" }, ["Firma ", h("span", { class: "ok" }, ["verificada"])]),
      h(
        "ul",
        { class: "kv" },
        sigHeaders.map(([k, v]) => h("li", {}, [h("code", {}, [k]), h("span", {}, [String(v)])])),
      ),
      h("p", { class: "tech-label" }, ["Acuse"]),
      h("p", { class: "ack" }, [
        h("code", {}, [`HTTP ${resp.status ?? "?"}`]),
        " ",
        h("code", {}, [JSON.stringify(resp.body ?? {})]),
      ]),
      h("p", { class: "tech-note" }, [ackNote]),
      h("p", { class: "tech-label" }, [`Mensaje normalizado · «${userTurn?.text ?? ""}»`]),
      pre(userTurn?.normalized ?? {}),
      h("p", { class: "tech-label" }, ["Llamada saliente grabada"]),
      h("p", { class: "out-head" }, [h("code", {}, [outHead])]),
      pre(outBody),
      h("p", { class: "tech-label" }, ["Degradación por capacidades"]),
      h("p", { class: "tech-note" }, [capabilitiesLine(conv.capabilities)]),
      h("p", { class: "tech-note" }, [
        `Respuesta generada por ${reply?.generated_by ?? "?"} · source: ${conv.source}`,
      ]),
    ]),
  ]);
}

// ---------------------------------------------------------------------------
// Escena 2: columnas por canal
// ---------------------------------------------------------------------------

/** @type {{ ch: string, conv: any, log: HTMLElement, badge: HTMLElement }[]} */
const columns = [];

function buildColumn(conv) {
  const meta = CHANNELS[conv.channel] ?? { name: conv.channel, sub: "", avatar: "?" };
  const badge = h("span", { class: "mode-badge" }, ["agente"]);
  const log = h("ol", { class: "ch-log", "aria-label": `Conversación en ${meta.name}` });
  const room =
    conv.channel === "slack"
      ? "# soporte"
      : conv.channel === "discord"
        ? "# ayuda"
        : conv.channel === "sim"
          ? "sim://demo-ana"
          : BOT_NAME;
  const chat = h("article", { class: `ch ch-${conv.channel}`, "data-channel": conv.channel }, [
    h("header", { class: "ch-head" }, [
      h("span", { class: "ch-av", "aria-hidden": "true" }, [meta.avatar]),
      h("div", { class: "ch-title" }, [h("b", {}, [meta.name]), h("small", {}, [room])]),
      badge,
    ]),
    log,
    h("div", { class: "ch-input", "aria-hidden": "true" }, [
      conv.channel === "sim" ? "$ _" : "Escribe un mensaje",
    ]),
  ]);
  const col = h("div", { class: "col" }, [
    h("p", { class: "col-sub" }, [meta.sub]),
    chat,
    techDetails(conv),
  ]);
  columns.push({ ch: conv.channel, conv, log, badge });
  return col;
}

function scrollLog(log) {
  log.scrollTo({ top: log.scrollHeight, behavior: "smooth" });
}

let playing = false;

async function play() {
  if (playing) return;
  playing = true;
  const btn = document.getElementById("play");
  const status = document.getElementById("play-status");
  btn.disabled = true;
  btn.querySelector(".btn-label").textContent = "Reproduciendo…";
  document.body.dataset.play = "running";
  for (const c of columns) {
    c.log.replaceChildren();
    c.badge.textContent = "agente";
    c.badge.classList.remove("human");
  }
  const pairs = [];
  const turns = columns[0]?.conv.turns ?? [];
  for (let i = 0; i < turns.length; i += 2) pairs.push(i / 2);

  for (const p of pairs) {
    status.textContent = `Turno ${p + 1} de ${pairs.length}`;
    columns.forEach((c) => {
      const t = c.conv.turns[p * 2];
      if (t) c.log.append(message(c.ch, "user", t.text, p));
      scrollLog(c.log);
    });
    await sleep(450);
    const typers = columns.map((c) => {
      const node = typing(c.ch);
      c.log.append(node);
      scrollLog(c.log);
      return node;
    });
    await sleep(850);
    columns.forEach((c, k) => {
      const t = c.conv.turns[p * 2 + 1];
      typers[k].remove();
      if (t) c.log.append(message(c.ch, "assistant", t.text, p));
      scrollLog(c.log);
    });
    await sleep(800);
  }
  for (const c of columns) {
    if (c.conv.mode_after === "human") {
      c.log.append(humanNotice(c.ch));
      c.badge.textContent = "humano";
      c.badge.classList.add("human");
      scrollLog(c.log);
    }
  }
  status.textContent = "Handoff completo: las 6 conversaciones pasan a modo humano.";
  btn.disabled = false;
  btn.querySelector(".btn-label").textContent = "Reproducir de nuevo";
  document.body.dataset.play = "done";
  playing = false;
}

// ---------------------------------------------------------------------------
// Escena 3: tabla de trazas
// ---------------------------------------------------------------------------

function usd(n, digits = 7) {
  if (!n) return "$0";
  return `$${n.toFixed(digits).replace(/0+$/, "")}`;
}

function sanitizeSource(src) {
  if (!src) return "";
  const url = /https?:\/\/[^\s)]+/.exec(src)?.[0] ?? "";
  const date = /consultada (\d{4}-\d{2}-\d{2})/.exec(src)?.[1];
  const limit = /Prompts de hasta [^.]+/.exec(src)?.[0];
  return [url.replace(/^https?:\/\//, ""), date ? `tabla consultada ${date}` : "", limit ?? ""]
    .filter(Boolean)
    .join(" · ");
}

function buildTable(traces) {
  const tbody = document.querySelector("#trace-table tbody");
  const tfoot = document.querySelector("#trace-table tfoot");
  tbody.replaceChildren();
  let tokens = 0;
  let equiv = 0;
  let llmCalls = 0;
  for (const tr of traces) {
    const ch = tr.channel;
    const meta = CHANNELS[ch];
    const llm = tr.steps.filter((s) => s.type === "llm");
    const tin = llm.reduce((a, s) => a + s.tokens_in, 0);
    const tout = llm.reduce((a, s) => a + s.tokens_out, 0);
    tokens += tr.metrics.tokens_total;
    equiv += tr.metrics.equivalent_if_claude_haiku_5_5_usd_estimated ?? 0;
    llmCalls += llm.length;
    const dots = h(
      "span",
      { class: "dots", "aria-label": `${tr.steps.length} pasos` },
      tr.steps.map((s) => {
        const kind = s.type === "llm" ? "llm" : s.data?.direction === "outbound" ? "out" : "in";
        return h("i", { class: `dot ${kind}`, title: `${kind}: ${s.content ?? ""}` });
      }),
    );
    tbody.append(
      h("tr", {}, [
        h("th", { scope: "row" }, [h("span", { class: `chip c-${ch}` }, [meta?.name ?? ch])]),
        h("td", {}, [dots, h("span", { class: "steps-n" }, [`${tr.steps.length}`])]),
        h("td", { class: "num" }, [String(llm.length)]),
        h("td", { class: "num" }, [
          String(tr.metrics.tokens_total),
          h("small", {}, [` (${tin} in / ${tout} out)`]),
        ]),
        h("td", { class: "num" }, [`${tr.metrics.latency_ms} ms`]),
        h("td", { class: "num zero" }, [usd(tr.metrics.cost_usd_estimated)]),
        h("td", { class: "num" }, [usd(tr.metrics.equivalent_if_claude_haiku_5_5_usd_estimated)]),
      ]),
    );
  }
  tfoot.replaceChildren(
    h("tr", {}, [
      h("th", { scope: "row" }, ["Total"]),
      h("td", {}, [`${traces.reduce((a, t) => a + t.steps.length, 0)} pasos`]),
      h("td", { class: "num" }, [String(llmCalls)]),
      h("td", { class: "num" }, [String(tokens)]),
      h("td", { class: "num" }, ["—"]),
      h("td", { class: "num zero" }, ["$0"]),
      h("td", { class: "num" }, [usd(equiv)]),
    ]),
  );
  const src = sanitizeSource(traces[0]?.metrics.equivalent_price_source);
  document
    .getElementById("price-source")
    .replaceChildren(
      h("b", {}, ["Equivalente estimado: "]),
      `precio de lista de Claude Haiku 5.5 aplicado a los mismos tokens (fuente: ${src}). No hubo llamadas reales al proveedor.`,
    );
}

// ---------------------------------------------------------------------------
// Escena 5: animación del diagrama al entrar en pantalla
// ---------------------------------------------------------------------------

function setupDiagram() {
  const diagram = document.getElementById("diagram");
  diagram.querySelectorAll(".node").forEach((n, i) => {
    n.style.setProperty("--i", String(i));
  });
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          diagram.classList.add("run");
          io.disconnect();
        }
      }
    },
    { threshold: 0.35 },
  );
  io.observe(diagram);
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

async function main() {
  setupDiagram();
  const manifest = await getJson("manifest.json");
  const convItems = manifest.items.filter((it) => it.kind === "conversation");
  const traceItems = manifest.items.filter((it) => it.kind === "trace");
  const byOrder = (a, b) => ORDER.indexOf(a.channel) - ORDER.indexOf(b.channel);
  convItems.sort(byOrder);
  traceItems.sort(byOrder);

  const [convs, traces] = await Promise.all([
    Promise.all(convItems.map((it) => getJson(it.path))),
    Promise.all(
      traceItems.map(async (it) => ({ ...(await getJson(it.path)), channel: it.channel })),
    ),
  ]);

  const grid = document.getElementById("channels");
  grid.replaceChildren(...convs.map(buildColumn));
  buildTable(traces);

  document
    .getElementById("honesty")
    .replaceChildren(
      h("b", {}, ["Honestidad de los datos: "]),
      manifest.honesty ?? "source=synthetic.",
    );

  document.getElementById("play").addEventListener("click", () => void play());
  document.body.dataset.ready = "true";
}

window.bgDemo = { play };

main().catch((err) => {
  document.body.dataset.ready = "error";
  const grid = document.getElementById("channels");
  grid.replaceChildren(
    h("p", { class: "loading error" }, [
      `No se pudieron cargar los datos de demo (${String(err.message ?? err)}). Corre «pnpm demo:export» y sirve la raíz del repo.`,
    ]),
  );
});
