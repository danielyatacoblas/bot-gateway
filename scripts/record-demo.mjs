#!/usr/bin/env node
// Graba el video de la demo multicanal (demo/site/) y genera docs/media/demo.mp4 y demo.gif.
// Todo local: servidor estático propio en 127.0.0.1, Edge del sistema (o Chrome) vía
// playwright-core (captura por CDP screencast) y ffmpeg del PATH. No descarga navegadores
// ni binarios, ni usa red externa. La captura intermedia va a os.tmpdir() y se borra.
//
// Uso: pnpm record:demo

import { spawnSync } from "node:child_process";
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
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = path.join(ROOT, "demo", "export", "manifest.json");
const SITE = path.join(ROOT, "demo", "site", "index.html");
const OUT_DIR = path.join(ROOT, "docs", "media");
const MP4 = path.join(OUT_DIR, "demo.mp4");
const GIF = path.join(OUT_DIR, "demo.gif");
const WIDTH = 1280;
const HEIGHT = 720;
const GIF_MAX_SECONDS = 29.5;
const GIF_MAX_BYTES = 8 * 1024 * 1024;
const CAPTURE_FPS = 25;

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

// ---------------------------------------------------------------------------
// Comprobaciones previas
// ---------------------------------------------------------------------------

if (!existsSync(MANIFEST)) {
  console.error("Falta demo/export/manifest.json. Corre primero: pnpm demo:export");
  process.exit(1);
}
if (!existsSync(SITE)) {
  console.error("Falta demo/site/index.html.");
  process.exit(1);
}
for (const bin of ["ffmpeg", "ffprobe"]) {
  const r = spawnSync(bin, ["-version"], { encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`No se encontró ${bin} en el PATH.`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Servidor estático mínimo: solo 127.0.0.1, solo GET/HEAD, sin salir de la raíz
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Guion
// ---------------------------------------------------------------------------

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Scroll suave dentro de la página (easing propio, duración fija). */
async function smoothScroll(page, target, ms = 1200) {
  await page.evaluate(
    async ({ target, ms }) => {
      const startY = window.scrollY;
      const bar = document.querySelector(".topbar")?.getBoundingClientRect().height ?? 0;
      let endY;
      if (typeof target === "number") endY = startY + target;
      else {
        const el = document.querySelector(target);
        endY = el ? el.getBoundingClientRect().top + startY - bar - 4 : startY;
      }
      const max = document.documentElement.scrollHeight - window.innerHeight;
      endY = Math.max(0, Math.min(max, endY));
      const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
      const t0 = performance.now();
      await new Promise((done) => {
        const step = (now) => {
          const p = Math.min(1, (now - t0) / ms);
          window.scrollTo(0, startY + (endY - startY) * ease(p));
          if (p < 1) requestAnimationFrame(step);
          else done();
        };
        requestAnimationFrame(step);
      });
    },
    { target, ms },
  );
}

/**
 * Captura de video sin el ffmpeg propio de Playwright: CDP `Page.startScreencast` entrega
 * fotogramas JPEG con su marca de tiempo del navegador. Se guardan en una carpeta temporal
 * (como mucho uno por ranura de 1/FPS s) y al final ffmpeg los une respetando esas marcas,
 * así el video sigue el tiempo real aunque la entrega llegue con retraso. Codificar al final
 * evita competir por CPU con la página durante la grabación.
 */
async function startCapture(context, page, framesDir) {
  const cdp = await context.newCDPSession(page);
  const t0 = Date.now();
  const slotMs = 1000 / CAPTURE_FPS;
  /** @type {{ file: string, ts: number }[]} */
  const frames = [];
  let lastSlot = -1;
  let lagSum = 0;
  let received = 0;
  cdp.on("Page.screencastFrame", ({ data, sessionId, metadata }) => {
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    const ts = (metadata?.timestamp ?? Date.now() / 1000) * 1000;
    received++;
    lagSum += Date.now() - ts;
    const slot = Math.floor((ts - t0) / slotMs);
    if (slot <= lastSlot) return;
    lastSlot = slot;
    const file = path.join(framesDir, `f${String(frames.length).padStart(6, "0")}.jpg`);
    writeFileSync(file, Buffer.from(data, "base64"));
    frames.push({ file, ts });
  });
  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 90,
    maxWidth: WIDTH,
    maxHeight: HEIGHT,
    everyNthFrame: 1,
  });

  return {
    t0,
    /** Detiene la captura y codifica `rawFile` con la línea de tiempo real. */
    async stop(rawFile) {
      const tEnd = Date.now();
      // La respuesta llega después de todos los eventos previos: no se pierden fotogramas.
      await cdp.send("Page.stopScreencast").catch(() => {});
      if (frames.length === 0) throw new Error("La captura no recibió fotogramas.");
      const lines = ["ffconcat version 1.0"];
      frames.forEach((f, i) => {
        const start = i === 0 ? t0 : f.ts;
        const next = i + 1 < frames.length ? frames[i + 1].ts : tEnd;
        const dur = Math.max(1, next - start) / 1000;
        lines.push(`file '${f.file.replaceAll("\\", "/").replaceAll("'", "'''")}'`);
        lines.push(`duration ${dur.toFixed(4)}`);
      });
      lines.push(`file '${frames.at(-1).file.replaceAll("\\", "/").replaceAll("'", "'''")}'`);
      const list = path.join(framesDir, "frames.ffconcat");
      writeFileSync(list, `${lines.join("\n")}\n`);
      run("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        list,
        "-vf",
        `fps=${CAPTURE_FPS},scale=${WIDTH}:${HEIGHT}:flags=lanczos,format=yuv420p`,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "12",
        rawFile,
      ]);
      return {
        frames: frames.length,
        received,
        avgLagMs: received ? Math.round(lagSum / received) : 0,
      };
    },
  };
}

async function record(baseUrl, rawFile) {
  const { browser, channel } = await launchBrowser();
  console.log(`Navegador: ${channel} (headless)`);
  const context = await browser.newContext({
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 1,
    colorScheme: "dark",
    locale: "es-ES",
  });
  const page = await context.newPage();
  const framesDir = path.join(path.dirname(rawFile), "frames");
  mkdirSync(framesDir, { recursive: true });
  const capture = await startCapture(context, page, framesDir);
  let stats;
  const t0 = capture.t0;
  const marks = {};
  const mark = (name) => {
    marks[name] = (Date.now() - t0) / 1000;
  };
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") pageErrors.push(msg.text());
  });

  try {
    await page.goto(`${baseUrl}/demo/site/index.html`, { waitUntil: "load" });
    await page.waitForSelector("body[data-ready='true']", { timeout: 15000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector("#widget-replay bot-gateway-chat")
          ?.shadowRoot?.textContent?.includes("turnos grabados"),
      undefined,
      { timeout: 10000 },
    );
    await wait(400);
    mark("start");

    // Escena 1: problema
    mark("s1");
    await wait(5500);

    // Escena 2: seis canales
    mark("s2");
    await smoothScroll(page, "#canales", 1300);
    await wait(700);
    await page.click("#play");
    await page.waitForSelector("body[data-play='done']", { timeout: 30000 });
    mark("s2_anim_end");
    await wait(1800);
    await page.click(".tech[data-channel='discord'] summary");
    await wait(700);
    await page.click(".tech[data-channel='whatsapp'] summary");
    await wait(600);
    await smoothScroll(page, 420, 1500);
    await wait(4800);
    mark("s2_end");

    // Escena 3: trazas y costo
    mark("s3");
    await smoothScroll(page, "#trazas", 1400);
    await wait(3200);
    await smoothScroll(page, 230, 1800);
    await wait(3800);
    mark("s3_end");

    // Escena 4: widget
    mark("s4");
    await smoothScroll(page, "#widget", 1300);
    await wait(500);
    await page.locator("#widget-replay bot-gateway-chat button", { hasText: "Reproducir" }).click();
    const input = page.locator("#widget-mock bot-gateway-chat input");
    const mockLog = page.locator("#widget-mock bot-gateway-chat .log");
    await input.click();
    await input.pressSequentially("me llamo Ana", { delay: 85 });
    await wait(250);
    await input.press("Enter");
    await mockLog.getByText("Mucho gusto, Ana.").waitFor({ timeout: 5000 });
    await wait(1100);
    await input.pressSequentially("¿cómo me llamo?", { delay: 85 });
    await wait(250);
    await input.press("Enter");
    await mockLog.getByText("Te llamas Ana.").waitFor({ timeout: 5000 });
    await page
      .locator("#widget-replay bot-gateway-chat .status", { hasText: "Fin de la conversación" })
      .waitFor({ timeout: 15000 });
    await wait(3000);
    mark("s4_end");

    // Escena 5: arquitectura
    mark("s5");
    await smoothScroll(page, "#arquitectura", 1400);
    await wait(6500);
    await smoothScroll(page, 200, 1200);
    await wait(2500);
    mark("s5_end");

    // Escena 6: cierre
    mark("s6");
    await smoothScroll(page, "#cierre", 1500);
    await wait(5500);
    mark("end");
    await wait(600);
  } finally {
    try {
      stats = await capture.stop(rawFile);
    } finally {
      await context.close();
      await browser.close();
    }
  }
  if (!existsSync(rawFile) || statSync(rawFile).size === 0) {
    throw new Error("La captura no generó video.");
  }
  console.log(
    `Captura: ${stats.frames} fotogramas usados de ${stats.received} recibidos; retraso medio de entrega ${stats.avgLagMs} ms`,
  );
  return { raw: rawFile, marks, pageErrors };
}

// ---------------------------------------------------------------------------
// ffmpeg
// ---------------------------------------------------------------------------

function run(bin, args) {
  const r = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(
      `${bin} falló (código ${r.status}):\n${(r.stderr ?? "").split("\n").slice(-12).join("\n")}`,
    );
  }
  return r.stdout;
}

function duration(file) {
  const out = run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    file,
  ]);
  return Number.parseFloat(out.trim());
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
const fx = (n) => n.toFixed(2);

function makeMp4(raw, marks) {
  const start = Math.max(0, marks.start - 0.1);
  const end = marks.end + 0.3;
  run("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-ss",
    fx(start),
    "-to",
    fx(end),
    "-i",
    raw,
    "-c:v",
    "libx264",
    "-crf",
    "28",
    "-preset",
    "slow",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    "-an",
    MP4,
  ]);
}

/** GIF: escena 2 completa (o recortada al final si no cabe) + escena 4 (widget). */
function gifSegments(marks) {
  const b = [marks.s4, marks.s4_end];
  const lenB = b[1] - b[0];
  const a = [marks.s2, marks.s2_end];
  const budgetA = GIF_MAX_SECONDS - lenB;
  if (a[1] - a[0] > budgetA) a[1] = Math.max(marks.s2_anim_end + 0.8, a[0] + budgetA);
  let total = a[1] - a[0] + lenB;
  if (total > GIF_MAX_SECONDS) {
    // Último recurso: acortar el widget por el inicio.
    b[0] += total - GIF_MAX_SECONDS;
    total = GIF_MAX_SECONDS;
  }
  return { a, b, total };
}

function makeGif(raw, marks) {
  const { a, b, total } = gifSegments(marks);
  const tries = [
    { fps: 12, width: 960 },
    { fps: 10, width: 960 },
    { fps: 10, width: 860 },
    { fps: 8, width: 800 },
    { fps: 8, width: 720 },
  ];
  for (const t of tries) {
    const filter = [
      "[0:v]split=2[s1][s2]",
      `[s1]trim=start=${fx(a[0])}:end=${fx(a[1])},setpts=PTS-STARTPTS[v1]`,
      `[s2]trim=start=${fx(b[0])}:end=${fx(b[1])},setpts=PTS-STARTPTS[v2]`,
      `[v1][v2]concat=n=2:v=1:a=0,fps=${t.fps},scale=${t.width}:-1:flags=lanczos,split[g1][g2]`,
      "[g1]palettegen=stats_mode=diff[p]",
      "[g2][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
    ].join(";");
    run("ffmpeg", ["-y", "-v", "error", "-i", raw, "-filter_complex", filter, "-loop", "0", GIF]);
    const size = statSync(GIF).size;
    if (size <= GIF_MAX_BYTES) return { ...t, size, a, b, total };
    console.log(`GIF de ${mb(size)} a ${t.fps} fps / ${t.width}px supera 8 MB; reintento.`);
  }
  throw new Error("No se pudo dejar el GIF por debajo de 8 MB.");
}

// ---------------------------------------------------------------------------
// Principal
// ---------------------------------------------------------------------------

const videoDir = mkdtempSync(path.join(os.tmpdir(), "bot-gateway-demo-"));
const server = await startServer();
const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
const baseUrl = `http://127.0.0.1:${port}`;
console.log(`Servidor estático: ${baseUrl}/demo/site/`);

let exitCode = 0;
try {
  const { raw, marks, pageErrors } = await record(baseUrl, path.join(videoDir, "captura.mp4"));
  if (pageErrors.length) {
    console.warn(`Avisos de la página (${pageErrors.length}):`);
    for (const e of pageErrors.slice(0, 5)) console.warn(`  - ${e}`);
  }
  const scenes = ["s1", "s2", "s3", "s4", "s5", "s6", "end"]
    .map((k) => `${k}=${fx(marks[k] - marks.start)}s`)
    .join("  ");
  console.log(`Marcas (desde el inicio del mp4): ${scenes}`);

  mkdirSync(OUT_DIR, { recursive: true });
  makeMp4(raw, marks);
  const gif = makeGif(raw, marks);

  const mp4Dur = duration(MP4);
  const gifDur = duration(GIF);
  console.log(`docs/media/demo.mp4  ${fx(mp4Dur)} s  ${mb(statSync(MP4).size)}  (escenas 1-6)`);
  console.log(
    `docs/media/demo.gif  ${fx(gifDur)} s  ${mb(gif.size)}  (${gif.fps} fps, ${gif.width}px; escena 2 ${fx(gif.a[1] - gif.a[0])} s + widget ${fx(gif.b[1] - gif.b[0])} s)`,
  );
} catch (err) {
  console.error(String(err.message ?? err));
  exitCode = 1;
} finally {
  server.close();
  rmSync(videoDir, { recursive: true, force: true });
}
process.exit(exitCode);
