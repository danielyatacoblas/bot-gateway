import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLlm, type LlmClient, OllamaLlm, ollamaAvailable } from "@bot-gateway/agent";
import { defaultWidgetPath, exportDemo } from "./index.ts";

/**
 * pnpm demo:export                 auto: Ollama local si responde, si no el doble (synthetic)
 * pnpm demo:export --llm fake      siempre synthetic
 * pnpm demo:export --llm ollama    exige Ollama (OLLAMA_MODEL, por defecto llama3.2:3b)
 * pnpm demo:export --out <dir>     por defecto demo/export/ del proyecto
 * Nunca usa un LLM pago: regla de cero gasto (CONTRATO-DEMO.md).
 */
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const mode = arg("--llm") ?? "auto";
if (!["auto", "fake", "ollama"].includes(mode)) {
  console.error(`--llm inválido: ${mode} (auto, fake u ollama; los LLM pagos están pendientes)`);
  process.exit(2);
}
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const outDir = resolve(arg("--out") ?? join(root, "demo", "export"));
const baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";

let llm: LlmClient = new FakeLlm();
let source = "synthetic";
if (mode !== "fake" && (await ollamaAvailable(baseUrl))) {
  const ollama = new OllamaLlm({
    baseUrl,
    ...(process.env.OLLAMA_MODEL ? { model: process.env.OLLAMA_MODEL } : {}),
  });
  llm = ollama;
  source = `ollama:${ollama.model}`;
} else if (mode === "ollama") {
  console.error(`Ollama no responde en ${baseUrl}. Instálalo y corre \`ollama pull <modelo>\`.`);
  process.exit(1);
}

const res = await exportDemo({ outDir, llm, source, widgetPath: defaultWidgetPath() });
console.log(`demo exportada en ${outDir}`);
console.log(`source: ${source} · ${res.conversations} canales · ${res.files.length} archivos`);
