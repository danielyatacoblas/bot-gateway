import {
  ClaudeLlm,
  FakeLlm,
  HttpAgent,
  type LlmClient,
  OllamaLlm,
  SimpleAgent,
} from "@bot-gateway/agent";
import { discordFromEnv } from "@bot-gateway/channel-discord";
import { SimChannel, type SimChannelOptions } from "@bot-gateway/channel-sim";
import { slackFromEnv } from "@bot-gateway/channel-slack";
import { TelegramPoller, telegramFromEnv } from "@bot-gateway/channel-telegram";
import { type WebChannel, webFromEnv } from "@bot-gateway/channel-web";
import { whatsappFromEnv } from "@bot-gateway/channel-whatsapp";
import {
  type Agent,
  assertSecret,
  type BudgetConfig,
  type ChannelAdapter,
  type FetchLike,
  Gateway,
  type Logger,
  SqliteBackend,
} from "@bot-gateway/core";

type Env = Record<string, string | undefined>;
export type LlmProvider = "fake" | "ollama" | "claude" | "http";

export interface Config {
  port: number;
  dbPath: string;
  llmProvider: LlmProvider;
  /** Canal simulador; opcional si hay otro canal. */
  simSecret?: string;
  /** Variables de entorno de los canales reales y proveedores. */
  env?: Env;
  budget?: BudgetConfig;
  panelPassword?: string;
  telegramMode?: "webhook" | "polling";
  /** Detrás de un proxy propio: límites por el último salto de X-Forwarded-For. */
  trustProxy?: boolean;
}

export const PAID_LLM_PENDING =
  "pendiente: requiere gasto. LLM_PROVIDER=claude exige ALLOW_PAID_LLM=true " +
  "(regla de cero gasto, 2026-12-03). Usa fake u ollama.";

/** Lee y valida la configuración. Falla al arrancar si un secreto es débil o falta la mitad de un canal. */
export function loadConfig(env: Env = process.env): Config {
  const llm = env.LLM_PROVIDER || "fake";
  if (!["fake", "ollama", "claude", "http"].includes(llm)) {
    throw new Error(`LLM_PROVIDER inválido: ${llm} (usa fake, ollama, claude o http)`);
  }
  if (llm === "claude" && env.ALLOW_PAID_LLM !== "true") throw new Error(PAID_LLM_PENDING);
  if (llm === "http" && !env.AGENT_HTTP_URL)
    throw new Error("LLM_PROVIDER=http exige AGENT_HTTP_URL");
  const port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`PORT inválido: ${env.PORT}`);
  const telegramMode = (env.TELEGRAM_MODE || "webhook") as Config["telegramMode"];
  if (telegramMode !== "webhook" && telegramMode !== "polling") {
    throw new Error(`TELEGRAM_MODE inválido: ${env.TELEGRAM_MODE}`);
  }
  const budget = parseBudget(env, llm as LlmProvider);
  return {
    port,
    dbPath: env.DB_PATH || "./bot-gateway.db",
    llmProvider: llm as LlmProvider,
    ...(env.SIM_WEBHOOK_SECRET
      ? { simSecret: assertSecret(env.SIM_WEBHOOK_SECRET, "SIM_WEBHOOK_SECRET") }
      : {}),
    env,
    ...(budget ? { budget } : {}),
    ...(env.PANEL_PASSWORD
      ? { panelPassword: assertSecret(env.PANEL_PASSWORD, "PANEL_PASSWORD") }
      : {}),
    telegramMode,
    trustProxy: env.TRUST_PROXY === "true",
  };
}

function parseBudget(env: Env, llm: LlmProvider): BudgetConfig | undefined {
  const num = (name: string) => {
    const v = env[name];
    if (v === undefined || v === "") return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} inválido: ${v}`);
    return n;
  };
  const perConversationUsd = num("BUDGET_PER_CONVERSATION_USD");
  const perDayUsd = num("BUDGET_PER_DAY_USD");
  // Con un proveedor pago, topes por defecto: nunca gasto sin techo.
  if (llm === "claude") {
    return { perConversationUsd: perConversationUsd ?? 0.05, perDayUsd: perDayUsd ?? 1 };
  }
  if (perConversationUsd === undefined && perDayUsd === undefined) return undefined;
  return {
    ...(perConversationUsd !== undefined ? { perConversationUsd } : {}),
    ...(perDayUsd !== undefined ? { perDayUsd } : {}),
  };
}

export function buildLlm(provider: LlmProvider, env: Env = {}, fetchFn?: FetchLike): LlmClient {
  switch (provider) {
    case "fake":
      return new FakeLlm();
    case "ollama":
      return new OllamaLlm({
        ...(env.OLLAMA_BASE_URL ? { baseUrl: env.OLLAMA_BASE_URL } : {}),
        ...(env.OLLAMA_MODEL ? { model: env.OLLAMA_MODEL } : {}),
        ...(fetchFn ? { fetch: fetchFn } : {}),
      });
    case "claude":
      if (env.ALLOW_PAID_LLM !== "true") throw new Error(PAID_LLM_PENDING);
      return new ClaudeLlm(env.CLAUDE_MODEL ? { model: env.CLAUDE_MODEL } : {});
    case "http":
      throw new Error("el proveedor http es un agente completo: usa buildAgent");
  }
}

export interface Runtime {
  gateway: Gateway;
  store: SqliteBackend;
  channels: ChannelAdapter[];
  sim?: SimChannel;
  web?: WebChannel;
  poller?: TelegramPoller;
}

export interface RuntimeOptions {
  llm?: LlmClient;
  agent?: Agent;
  logger?: Logger;
  clock?: () => number;
  onSimSend?: SimChannelOptions["onSend"];
  /** `fetch` para las llamadas salientes de los canales (pruebas y demo). */
  fetch?: FetchLike;
  /** Canales extra ya construidos (demo y pruebas). */
  extraChannels?: ChannelAdapter[];
}

export function buildRuntime(
  config: Pick<Config, "dbPath" | "llmProvider"> & Partial<Config>,
  opts: RuntimeOptions = {},
): Runtime {
  const env = config.env ?? {};
  const store = new SqliteBackend({ path: config.dbPath });

  const sim = config.simSecret
    ? new SimChannel({
        secret: config.simSecret,
        ...(opts.onSimSend ? { onSend: opts.onSimSend } : {}),
      })
    : undefined;
  const telegram = telegramFromEnv(env, opts.fetch);
  const web = webFromEnv(env);
  const channels: ChannelAdapter[] = [
    ...(sim ? [sim] : []),
    ...(telegram ? [telegram] : []),
    ...optional(whatsappFromEnv(env, opts.fetch)),
    ...optional(slackFromEnv(env, opts.fetch)),
    ...optional(discordFromEnv(env, opts.fetch)),
    ...(web ? [web] : []),
    ...(opts.extraChannels ?? []),
  ];
  if (channels.length === 0) {
    throw new Error(
      "ningún canal configurado: define SIM_WEBHOOK_SECRET u otro canal (.env.example)",
    );
  }

  const agent =
    opts.agent ??
    (config.llmProvider === "http"
      ? new HttpAgent({
          url: env.AGENT_HTTP_URL ?? "",
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
        })
      : new SimpleAgent({ llm: opts.llm ?? buildLlm(config.llmProvider, env) }));

  const gateway = new Gateway({
    store,
    queue: store,
    agent,
    channels,
    ...(config.budget ? { budget: config.budget } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });

  const poller =
    telegram && config.telegramMode === "polling" && env.TELEGRAM_BOT_TOKEN
      ? new TelegramPoller({
          botToken: env.TELEGRAM_BOT_TOKEN,
          channel: telegram,
          gateway,
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
        })
      : undefined;

  return {
    gateway,
    store,
    channels,
    ...(sim ? { sim } : {}),
    ...(web ? { web } : {}),
    ...(poller ? { poller } : {}),
  };
}

function optional<T>(x: T | undefined): T[] {
  return x ? [x] : [];
}
