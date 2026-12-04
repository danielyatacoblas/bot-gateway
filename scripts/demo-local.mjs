#!/usr/bin/env node
/**
 * Demo local completa con un solo comando, sin cuentas ni gasto:
 *
 *   pnpm demo:local            gateway (LLM falso) + página de la demo + panel
 *   pnpm demo:local --ollama   igual, con Ollama local (OLLAMA_MODEL, por defecto llama3.2:3b)
 *
 * Levanta:
 *   - el gateway real en http://localhost:8787 (canales sim y web, panel en /panel)
 *   - la página de la demo en http://localhost:8080/site/ (y el chat en vivo en /site/live.html)
 * Genera secretos aleatorios en memoria (no se escriben a disco) y una base SQLite temporal
 * que se borra al salir. Ctrl+C detiene todo.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const DEMO_DIR = join(ROOT, "demo");
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT || 8787);
const SITE_PORT = Number(process.env.SITE_PORT || 8080);
const useOllama = process.argv.includes("--ollama");
const quiet = process.argv.includes("--quiet");

const log = (msg) => console.log(msg);

// 1. Datos de la demo grabada.
if (!existsSync(join(DEMO_DIR, "export", "manifest.json"))) {
  log("Generando demo/export (doble determinista, sin red)…");
  const res = spawnSync("pnpm", ["demo:export", "--llm", "fake"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

// 2. Gateway real como proceso hijo (sin shell: se puede detener limpio en cualquier SO).
const secret = () => randomBytes(24).toString("hex");
const simSecret = secret();
const panelPassword = secret();
const dbPath = join(tmpdir(), `bot-gateway-demo-${process.pid}.db`);
// Restos de una ejecución cortada en duro (sin Ctrl+C): se borran al arrancar.
for (const f of readdirSync(tmpdir())) {
  if (/^bot-gateway-demo-\d+\.db(-wal|-shm)?$/.test(f)) rmSync(join(tmpdir(), f), { force: true });
}
const siteOrigins = [`http://localhost:${SITE_PORT}`, `http://127.0.0.1:${SITE_PORT}`];
const tsxCli = createRequire(join(ROOT, "package.json")).resolve("tsx/cli");

const gateway = spawn(process.execPath, [tsxCli, join(ROOT, "packages/server/src/main.ts")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(GATEWAY_PORT),
    DB_PATH: dbPath,
    LLM_PROVIDER: useOllama ? "ollama" : "fake",
    ALLOW_PAID_LLM: "false",
    SIM_WEBHOOK_SECRET: simSecret,
    WEB_SESSION_SECRET: secret(),
    WEB_ALLOWED_ORIGINS: siteOrigins.join(","),
    PANEL_PASSWORD: panelPassword,
    OTEL_TRACES_EXPORTER: "none",
  },
  stdio: ["ignore", quiet ? "ignore" : "pipe", "inherit"],
});
if (!quiet) {
  // Solo los eventos de arranque y errores; no inundar la terminal durante la demo.
  gateway.stdout.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) {
      if (line.includes('"level":"error"') || line.includes("escuchando"))
        console.log(`  gateway ${line}`);
    }
  });
}
gateway.on("exit", (code) => {
  if (!stopping) {
    console.error(`El gateway terminó (código ${code}). ¿Puerto ${GATEWAY_PORT} ocupado?`);
    shutdown(1);
  }
});

// 3. Página de la demo: servidor estático mínimo sobre demo/ (solo GET, sin salir de la carpeta).
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};
const site = createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end();
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  let path = normalize(join(DEMO_DIR, decodeURIComponent(url.pathname)));
  if (!path.startsWith(DEMO_DIR + sep) && path !== DEMO_DIR) {
    res.writeHead(403).end();
    return;
  }
  if (existsSync(path) && statSync(path).isDirectory()) path = join(path, "index.html");
  if (!existsSync(path)) {
    res.writeHead(404).end("no encontrado");
    return;
  }
  res.writeHead(200, {
    "content-type": TYPES[extname(path)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  res.end(req.method === "HEAD" ? undefined : readFileSync(path));
});
site.listen(SITE_PORT, "127.0.0.1");
site.on("error", (err) => {
  console.error(`No se pudo abrir el puerto ${SITE_PORT}: ${err.message}`);
  shutdown(1);
});

// 4. Esperar al gateway y sembrar dos conversaciones para que el panel tenga datos.
const base = `http://127.0.0.1:${GATEWAY_PORT}`;
async function waitHealth() {
  // La primera vez tsx compila el servidor: en un equipo cargado puede tardar.
  for (let i = 0; i < 450; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {
      // aún arrancando
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("el gateway no respondió en 90 s");
}

async function simSay(userId, text) {
  const ts = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    updates: [
      {
        update_id: `seed-${userId}-${randomBytes(4).toString("hex")}`,
        date: ts,
        user: { id: userId },
        text,
      },
    ],
  });
  const sig = `v1=${createHmac("sha256", simSecret).update(`${ts}.${body}`).digest("hex")}`;
  const r = await fetch(`${base}/webhooks/sim`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-sim-timestamp": String(ts),
      "x-sim-signature": sig,
    },
    body,
  });
  if (!r.ok) throw new Error(`sembrado falló: ${r.status}`);
}

let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  site.close();
  gateway.kill();
  setTimeout(() => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
    process.exit(code);
  }, 500);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

log(`Arrancando el gateway en el puerto ${GATEWAY_PORT}…`);
try {
  await waitHealth();
  await simSay("ana", "hola");
  await simSay("ana", "me llamo Ana");
  await simSay("luis", "quiero hablar con una persona");
  await new Promise((r) => setTimeout(r, 800));
} catch (err) {
  console.error(String(err));
  shutdown(1);
}

if (!stopping)
  log(`
bot-gateway · demo local (${useOllama ? "Ollama local" : "LLM falso"}, $0)

  Demo grabada (6 canales):   http://localhost:${SITE_PORT}/site/
  Chat en vivo (widget):      http://localhost:${SITE_PORT}/site/live.html
  Panel:                      http://localhost:${GATEWAY_PORT}/panel
      usuario: admin
      contraseña: ${panelPassword}   (aleatoria, solo para esta sesión)
  Salud del gateway:          http://localhost:${GATEWAY_PORT}/health

  Ctrl+C detiene todo y borra la base temporal.
`);
