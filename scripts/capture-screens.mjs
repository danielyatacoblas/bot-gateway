#!/usr/bin/env node
// Genera las capturas del README: docs/screens/*.png y docs/showcase.png.
// Todo local: servidor estático propio en 127.0.0.1 (demo/site/), servidor real del gateway
// en un proceso hijo (panel, LLM falso, base temporal), la CLI del simulador (pnpm sim) y
// Edge del sistema vía playwright-core. No descarga navegadores ni usa red externa.
// Los secretos del proceso hijo se generan al vuelo y no se imprimen.
//
// Uso: pnpm capture:screens

import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = path.join(ROOT, "demo", "export", "manifest.json");
const SITE = path.join(ROOT, "demo", "site", "index.html");
const SCREENS = path.join(ROOT, "docs", "screens");
const SHOWCASE = path.join(ROOT, "docs", "showcase.png");
const VIEWPORT = { width: 1280, height: 800 };
const MAX_BYTES = 1.5 * 1024 * 1024;
const PAD = 16;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

if (!existsSync(MANIFEST)) {
  console.error("Falta demo/export/manifest.json. Corre primero: pnpm demo:export");
  process.exit(1);
}
if (!existsSync(SITE)) {
  console.error("Falta demo/site/index.html.");
  process.exit(1);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const kb = (bytes) => `${Math.round(bytes / 1024)} KB`;

// ---------------------------------------------------------------------------
// Servidor estático mínimo: solo 127.0.0.1, solo GET/HEAD, sin salir de la raíz.
// Sirve también páginas generadas en memoria (terminal y showcase).
// ---------------------------------------------------------------------------

/** @type {Map<string, string>} */
const virtualPages = new Map();

function startServer() {
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" }).end();
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const virtual = virtualPages.get(pathname);
    if (virtual !== undefined) {
      res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : virtual);
      return;
    }
    if (pathname.includes("\0") || pathname.split(/[\\/]/).includes("..")) {
      res.writeHead(403).end();
      return;
    }
    let file = path.resolve(ROOT, `.${pathname}`);
    if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      if (statSync(file).isDirectory()) file = path.join(file, "index.html");
      const st = statSync(file);
      if (!st.isFile()) throw new Error("no es archivo");
      res.writeHead(200, {
        "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
        "content-length": st.size,
        "cache-control": "no-store",
      });
      if (req.method === "HEAD") res.end();
      else createReadStream(file).pipe(res);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("no encontrado");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {net.AddressInfo} */ (s.address());
      s.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// Navegador del sistema
// ---------------------------------------------------------------------------

async function launchBrowser() {
  const errors = [];
  for (const channel of ["msedge", "chrome"]) {
    try {
      const browser = await chromium.launch({ channel, headless: true });
      return { browser, channel };
    } catch (err) {
      errors.push(`${channel}: ${String(err.message ?? err).split("\n")[0]}`);
    }
  }
  throw new Error(`No se pudo lanzar Edge ni Chrome del sistema.\n${errors.join("\n")}`);
}

/** Captura un elemento (o la unión de varios) con margen, sin la barra fija encima. */
async function shootElements(page, selectors, pad = PAD) {
  const box = await page.evaluate(
    ({ selectors, pad }) => {
      const rects = selectors.map((s) => {
        const el = document.querySelector(s);
        if (!el) throw new Error(`no existe ${s}`);
        return el.getBoundingClientRect();
      });
      const x0 = Math.min(...rects.map((r) => r.left)) + window.scrollX - pad;
      const y0 = Math.min(...rects.map((r) => r.top)) + window.scrollY - pad;
      const x1 = Math.max(...rects.map((r) => r.right)) + window.scrollX + pad;
      const y1 = Math.max(...rects.map((r) => r.bottom)) + window.scrollY + pad;
      const maxW = document.documentElement.scrollWidth;
      const x = Math.max(0, x0);
      const y = Math.max(0, y0);
      return { x, y, width: Math.min(maxW, x1) - x, height: y1 - y };
    },
    { selectors, pad },
  );
  return page.screenshot({ fullPage: true, clip: box });
}

// ---------------------------------------------------------------------------
// Escenas de demo/site/
// ---------------------------------------------------------------------------

async function openSite(page, baseUrl) {
  await page.goto(`${baseUrl}/demo/site/index.html`, { waitUntil: "load" });
  await page.waitForSelector("body[data-ready='true']", { timeout: 15000 });
  // La barra fija taparía las capturas de página completa.
  await page.addStyleTag({ content: ".topbar { position: static !important; }" });
}

async function scrollTo(page, selector) {
  await page.locator(selector).scrollIntoViewIfNeeded();
  await page.evaluate(
    (s) => document.querySelector(s)?.scrollIntoView({ block: "start" }),
    selector,
  );
  await wait(500);
}

/** Grupos de escenas: cada uno abre la página desde cero y devuelve { archivo: png }. */
const SITE_GROUPS = [
  {
    files: ["channels.png", "signed-webhooks.png"],
    async run(page, baseUrl) {
      await openSite(page, baseUrl);
      await scrollTo(page, "#canales");
      await page.click("#play");
      await page.waitForSelector("body[data-play='done']", { timeout: 60000 });
      await wait(1200);
      // Cada registro de chat al final, para que se vea el último turno.
      await page.evaluate(() => {
        for (const log of document.querySelectorAll(".ch-log")) log.scrollTop = log.scrollHeight;
      });
      await wait(300);
      const out = {};
      out["channels.png"] = await shootElements(page, ["#canales"]);
      // Discord: firma Ed25519, acuse diferido {type:5} y PATCH saliente.
      await page.click(".tech[data-channel='discord'] summary");
      await wait(500);
      out["signed-webhooks.png"] = await shootElements(page, [".tech[data-channel='discord']"], 6);
      return out;
    },
  },
  {
    files: ["traces-cost.png"],
    async run(page, baseUrl) {
      await openSite(page, baseUrl);
      await scrollTo(page, "#trazas");
      return { "traces-cost.png": await shootElements(page, ["#trazas"], 0) };
    },
  },
  {
    files: ["widget.png"],
    async run(page, baseUrl) {
      await openSite(page, baseUrl);
      await scrollTo(page, "#widget");
      const input = page.locator("#widget-mock bot-gateway-chat input");
      const log = page.locator("#widget-mock bot-gateway-chat .log");
      await input.click();
      await input.fill("me llamo Ana");
      await input.press("Enter");
      await log.getByText("Mucho gusto, Ana.").waitFor({ timeout: 5000 });
      await input.fill("¿cómo me llamo?");
      await input.press("Enter");
      await log.getByText("Te llamas Ana.").waitFor({ timeout: 5000 });
      await input.blur();
      await wait(400);
      return { "widget.png": await shootElements(page, ["#widget-mock"]) };
    },
  },
  {
    files: ["architecture.png"],
    async run(page, baseUrl) {
      await openSite(page, baseUrl);
      await scrollTo(page, "#arquitectura");
      await page.waitForSelector("#diagram.run", { timeout: 5000 });
      await wait(1500);
      return { "architecture.png": await shootElements(page, ["#arquitectura"], 0) };
    },
  },
];

// ---------------------------------------------------------------------------
// Panel: servidor real en un proceso hijo con LLM falso y base temporal
// ---------------------------------------------------------------------------

async function startGateway() {
  const dbDir = mkdtempSync(path.join(os.tmpdir(), "bot-gateway-screens-"));
  const port = await freePort();
  const simSecret = randomBytes(32).toString("hex");
  const panelPassword = randomBytes(24).toString("hex");
  const child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      SIM_WEBHOOK_SECRET: simSecret,
      PANEL_PASSWORD: panelPassword,
      DB_PATH: path.join(dbDir, "screens.db"),
      PORT: String(port),
      LLM_PROVIDER: "fake",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => {
    log += d;
  });
  child.stderr.on("data", (d) => {
    log += d;
  });
  const base = `http://127.0.0.1:${port}`;
  async function stop() {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill();
      await Promise.race([exited, wait(5000)]);
    }
    rmSync(dbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  const deadline = Date.now() + 90000;
  for (;;) {
    if (child.exitCode !== null) {
      await stop();
      throw new Error(`El servidor terminó al arrancar:\n${log.split("\n").slice(-10).join("\n")}`);
    }
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) break;
    } catch {}
    if (Date.now() > deadline) {
      await stop();
      const tail = log.split("\n").slice(-10).join("\n");
      throw new Error(`El servidor no respondió /health en 90 s.\n${tail}`);
    }
    await wait(250);
  }
  let seq = 0;
  async function say(userId, name, text) {
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      updates: [
        { update_id: `shot-${Date.now()}-${seq++}`, date: ts, user: { id: userId, name }, text },
      ],
    });
    const sig = createHmac("sha256", simSecret).update(`${ts}.${body}`).digest("hex");
    const r = await fetch(`${base}/webhooks/sim`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sim-timestamp": String(ts),
        "x-sim-signature": `v1=${sig}`,
      },
      body,
    });
    if (!r.ok) throw new Error(`webhook sim respondió ${r.status}`);
  }
  return { base, panelPassword, say, stop };
}

async function seedConversations(gw) {
  const turns = [
    ["demo-luis", "Luis", "hola"],
    ["demo-ana", "Ana", "hola"],
    ["demo-luis", "Luis", "¿atienden los sábados?"],
    ["demo-ana", "Ana", "me llamo Ana"],
    ["demo-luis", "Luis", "gracias"],
    ["demo-ana", "Ana", "quiero hablar con una persona"],
  ];
  for (const [id, name, text] of turns) {
    await gw.say(id, name, text);
    await wait(300);
  }
  await wait(1200);
}

const PANEL_GROUP = {
  files: ["panel.png", "panel-handoff.png"],
  async run(page, gw) {
    const out = {};
    await page.goto(`${gw.base}/panel`, { waitUntil: "load" });
    await page.getByText("Conversaciones").first().waitFor();
    // Ancho completo, alto recortado al contenido (la lista es corta).
    const bottom = await page.evaluate(
      () => document.querySelector("main")?.getBoundingClientRect().bottom ?? 0,
    );
    out["panel.png"] = await page.screenshot({
      clip: { x: 0, y: 0, width: VIEWPORT.width, height: Math.ceil(Math.max(360, bottom + 40)) },
    });
    await page.goto(`${gw.base}/panel/c/${encodeURIComponent("sim:demo-ana")}`, {
      waitUntil: "load",
    });
    await page.locator("textarea#text").waitFor({ timeout: 5000 });
    await page
      .locator("textarea#text")
      .fill("Hola Ana, te atiende una persona del equipo. ¿En qué te ayudo?");
    await page.locator("textarea#text").blur();
    out["panel-handoff.png"] = await page.screenshot({ fullPage: true });
    return out;
  },
};

// ---------------------------------------------------------------------------
// CLI del simulador renderizada como terminal
// ---------------------------------------------------------------------------

const SIM_INPUT = ["hola", "me llamo Ana", "¿cómo me llamo?", "/repetir", "/salir"];

function escapeHtml(s) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function runSimulator() {
  const r = spawnSync("pnpm sim", {
    cwd: ROOT,
    input: `${SIM_INPUT.join("\n")}\n`,
    encoding: "utf8",
    shell: true,
    timeout: 120000,
    env: { ...process.env, FORCE_COLOR: "0" },
  });
  if (r.status !== 0) {
    throw new Error(`pnpm sim falló (código ${r.status}):\n${(r.stderr ?? "").slice(-800)}`);
  }
  // Sin códigos ANSI ni las líneas de eco de pnpm ("$ tsx src/cli.ts").
  // biome-ignore lint/suspicious/noControlCharactersInRegex: códigos ANSI
  const clean = r.stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replaceAll("\r", "");
  return clean
    .split("\n")
    .filter((l) => !l.startsWith("$ ") && !l.startsWith("> "))
    .join("\n")
    .replace(/\n+$/, "");
}

function terminalHtml(output) {
  // Con stdin redirigido el texto escrito no se repite: se intercala tras cada prompt.
  const PROMPT = /^(?!bot> )([\w-]+)> /;
  const lines = [];
  let inputIdx = 0;
  for (const raw of output.split("\n")) {
    let rest = raw;
    const segs = [];
    while (PROMPT.test(rest)) {
      const [m, who] = /** @type {RegExpExecArray} */ (PROMPT.exec(rest));
      const typed = SIM_INPUT[inputIdx++] ?? "";
      lines.push(
        `<span class="pr">${escapeHtml(who)}&gt;</span> <span class="in">${escapeHtml(typed)}</span>`,
      );
      rest = rest.slice(m.length);
    }
    if (!rest && raw) continue;
    if (rest.startsWith("bot> ")) {
      segs.push(`<span class="bot">bot&gt;</span> ${escapeHtml(rest.slice(5))}`);
    } else if (rest.startsWith("(")) {
      segs.push(`<span class="dim">${escapeHtml(rest)}</span>`);
    } else {
      segs.push(`<span class="hdr">${escapeHtml(rest)}</span>`);
    }
    lines.push(segs.join(""));
  }
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>pnpm sim</title>
<style>
  html, body { margin: 0; background: #0b0f14; }
  body { display: grid; place-items: center; min-height: 100vh; font-family: system-ui, sans-serif; }
  .win { width: 1120px; border-radius: 12px; overflow: hidden; background: #11161d;
         border: 1px solid #263040; box-shadow: 0 24px 60px #0008; }
  .bar { display: flex; align-items: center; gap: 8px; padding: 12px 16px; background: #171d26;
         border-bottom: 1px solid #263040; color: #8b97a8; font-size: 13px; }
  .dot { width: 12px; height: 12px; border-radius: 50%; }
  .bar span.t { margin-left: 12px; }
  pre { margin: 0; padding: 22px 26px 28px; color: #d6dde6; font: 16px/1.65 "Cascadia Mono",
        "Cascadia Code", Consolas, "SFMono-Regular", monospace; white-space: pre-wrap; }
  .cmd { color: #8be28b; } .hdr { color: #aab4c3; } .dim { color: #6f7b8c; }
  .pr { color: #8be28b; } .in { color: #ffffff; } .bot { color: #22d3ee; font-weight: 600; }
  .cursor { display: inline-block; width: 9px; height: 18px; background: #d6dde6; vertical-align: -3px; }
</style></head>
<body><div class="win">
  <div class="bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span><span class="t">bot-gateway — simulador</span></div>
<pre><span class="cmd">$</span> pnpm sim
${lines.join("\n")}
<span class="cmd">$</span> <span class="cursor"></span></pre>
</div></body></html>`;
}

// ---------------------------------------------------------------------------
// Showcase compuesto
// ---------------------------------------------------------------------------

function showcaseHtml() {
  const v = Date.now();
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>showcase</title>
<style>
  html, body { margin: 0; }
  body { width: 1600px; height: 900px; box-sizing: border-box; padding: 36px 48px;
         background: radial-gradient(1200px 600px at 15% -10%, #1b2a3d 0%, transparent 60%), #0b0f14;
         font-family: "Segoe UI", system-ui, sans-serif; color: #e6edf5;
         display: grid; grid-template-rows: auto 1fr; gap: 24px; }
  h1 { margin: 0; font-size: 38px; line-height: 1.2; font-weight: 650; letter-spacing: -0.01em; }
  h1 span { color: #8a97a8; font-weight: 400; }
  .grid { display: grid; grid-template-columns: 1fr 500px; gap: 24px; align-items: center; min-height: 0; }
  .side { display: grid; gap: 24px; }
  .frame { border-radius: 16px; overflow: hidden; border: 1px solid #2a3646; background: #0f141b;
           box-shadow: 0 18px 50px #0009; }
  .frame img { display: block; width: 100%; height: auto; }
  .frame.crop { position: relative; }
  .frame.crop img { position: absolute; width: auto; max-width: none; }
</style></head>
<body>
  <h1>bot-gateway <span>— one agent, many channels</span></h1>
  <div class="grid">
    <div class="frame"><img src="/docs/screens/channels.png?v=${v}" alt=""></div>
    <div class="side">
      <div class="frame"><img src="/docs/screens/widget.png?v=${v}" alt=""></div>
      <div class="frame crop" id="panel"><img src="/docs/screens/panel.png?v=${v}" alt=""></div>
    </div>
  </div>
<script>
  // El panel ocupa una columna de 960 px centrada en 1280: se recorta a esa zona (sin la
  // barra superior) para que la tabla se lea en el marco pequeño.
  const frame = document.getElementById("panel");
  const img = frame.querySelector("img");
  const place = () => {
    const css = img.naturalWidth / 1280;
    const crop = { x: 150, y: 56, w: 980 };
    const k = frame.clientWidth / crop.w;
    const hCss = img.naturalHeight / css;
    img.style.width = 1280 * k + "px";
    img.style.left = -crop.x * k + "px";
    img.style.top = -crop.y * k + "px";
    frame.style.height = (hCss - crop.y) * k + "px";
    document.body.dataset.ready = "true";
  };
  if (img.complete && img.naturalWidth) place();
  else img.addEventListener("load", place);
</script>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Principal
// ---------------------------------------------------------------------------

/** Corre un grupo a escala 2 y repite a escala 1 los archivos que pasen de 1,5 MB. */
async function runGroup(browser, group, arg, contextOpts = {}) {
  const make = async (scale) => {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: scale,
      colorScheme: "dark",
      reducedMotion: "reduce",
      locale: "es-ES",
      ...contextOpts,
    });
    const page = await context.newPage();
    page.on("pageerror", (err) => console.warn(`  aviso de la página: ${err}`));
    try {
      return await group.run(page, arg);
    } finally {
      await context.close();
    }
  };
  const out = await make(2);
  const big = Object.keys(out).filter((f) => out[f].length > MAX_BYTES);
  if (big.length) {
    const small = await make(1);
    for (const f of big) out[f] = small[f];
  }
  for (const [f, buf] of Object.entries(out)) {
    const dest = f === "showcase.png" ? SHOWCASE : path.join(SCREENS, f);
    writeFileSync(dest, buf);
    const scale = big.includes(f) ? 1 : 2;
    const flag = buf.length > MAX_BYTES ? "  (supera 1,5 MB)" : "";
    console.log(
      `${path.relative(ROOT, dest).replaceAll("\\", "/")}  ${kb(buf.length)}  x${scale}${flag}`,
    );
  }
}

mkdirSync(SCREENS, { recursive: true });
const server = await startServer();
const { port } = /** @type {net.AddressInfo} */ (server.address());
const baseUrl = `http://127.0.0.1:${port}`;

let exitCode = 0;
let browser;
let gw;
try {
  const launched = await launchBrowser();
  browser = launched.browser;
  console.log(`Navegador: ${launched.channel} (headless)`);

  for (const group of SITE_GROUPS) await runGroup(browser, group, baseUrl);

  gw = await startGateway();
  await seedConversations(gw);
  await runGroup(browser, PANEL_GROUP, gw, {
    httpCredentials: { username: "admin", password: gw.panelPassword },
  });
  await gw.stop();
  gw = undefined;

  virtualPages.set("/__screens/terminal.html", terminalHtml(runSimulator()));
  await runGroup(
    browser,
    {
      files: ["simulator-cli.png"],
      async run(page, base) {
        await page.goto(`${base}/__screens/terminal.html`, { waitUntil: "load" });
        return { "simulator-cli.png": await shootElements(page, [".win"], 24) };
      },
    },
    baseUrl,
  );

  virtualPages.set("/__screens/showcase.html", showcaseHtml());
  await runGroup(
    browser,
    {
      files: ["showcase.png"],
      async run(page, base) {
        await page.goto(`${base}/__screens/showcase.html`, { waitUntil: "load" });
        await page.waitForFunction(() =>
          [...document.images].every((i) => i.complete && i.naturalWidth > 0),
        );
        await page.waitForSelector("body[data-ready='true']", { timeout: 5000 });
        return { "showcase.png": await page.screenshot() };
      },
    },
    baseUrl,
    { viewport: { width: 1600, height: 900 } },
  );
} catch (err) {
  console.error(String(err.message ?? err));
  exitCode = 1;
} finally {
  await gw?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  server.close();
}
process.exit(exitCode);
