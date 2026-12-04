import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { partsToText } from "@bot-gateway/core";
import { buildRuntime, createApp } from "@bot-gateway/server";
import { appPoster, SimClient } from "./client.ts";

/**
 * Simulador interactivo. Levanta gateway + servidor en este proceso y conversa
 * por la ruta real `/webhooks/sim` con firma HMAC. Sin cuentas ni costo con el LLM falso.
 *
 *   pnpm sim                  LLM falso (determinista, gratis)
 *   pnpm sim --ollama         Ollama local (gratis; OLLAMA_MODEL, por defecto llama3.2:3b)
 *   pnpm sim --claude         Claude Haiku 5.5. Pendiente: requiere gasto; exige ALLOW_PAID_LLM=true
 *   pnpm sim --db ./sim.db    memoria persistente entre ejecuciones
 */
const args = process.argv.slice(2);
const provider = args.includes("--claude")
  ? "claude"
  : args.includes("--ollama")
    ? "ollama"
    : "fake";
const dbIdx = args.indexOf("--db");
const dbPath = dbIdx >= 0 ? (args[dbIdx + 1] ?? ":memory:") : ":memory:";

const LABEL = {
  fake: "falso (sin costo)",
  ollama: "Ollama local (sin costo)",
  claude: "Claude (con costo)",
} as const;

// Ambos extremos viven en este proceso: un secreto aleatorio por ejecución basta.
const secret = randomBytes(32).toString("hex");
const { gateway, store } = buildRuntime(
  { dbPath, llmProvider: provider, simSecret: secret, env: process.env },
  {
    onSimSend: (msg) => {
      console.log(`\x1b[36mbot>\x1b[0m ${partsToText(msg.parts)}`);
    },
  },
);
const client = new SimClient({ secret, post: appPoster(createApp(gateway)) });

let user = { id: "u1", name: "Ana" };
let lastUpdate: Awaited<ReturnType<SimClient["say"]>>["update"] | undefined;

console.log(
  [
    `Simulador bot-gateway · LLM: ${LABEL[provider]} · DB: ${dbPath}`,
    "Comandos: /usuario <id>  ·  /repetir (reenvía el último evento)  ·  /salir",
    'Prueba: "me llamo Ana" y luego "¿cómo me llamo?"',
  ].join("\n"),
);

const rl = createInterface({ input: process.stdin, output: process.stdout });
rl.setPrompt(`${user.id}> `);
rl.prompt();
for await (const line of rl) {
  const text = line.trim();
  if (text === "/salir") break;
  if (text.startsWith("/usuario ")) {
    const id = text.slice(9).trim();
    user = { id, name: id };
    console.log(`(ahora escribe ${id}: otra conversación, otra memoria)`);
  } else if (text === "/repetir") {
    if (lastUpdate) {
      const res = await client.resend(lastUpdate);
      console.log(`(evento reenviado: ${JSON.stringify(res.body)})`);
    }
  } else if (text) {
    const res = await client.say(user, text);
    lastUpdate = res.update;
    if (res.status !== 200) console.log(`(webhook ${res.status}: ${JSON.stringify(res.body)})`);
  }
  await gateway.drain();
  rl.setPrompt(`${user.id}> `);
  rl.prompt();
}
rl.close();
store.close();
