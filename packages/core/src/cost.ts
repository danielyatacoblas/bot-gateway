import type { Usage } from "./contracts.ts";

/** Tarifa de lista por millón de tokens, con su fuente y fecha. */
export interface Price {
  inputPerMTok: number;
  outputPerMTok: number;
  source: string;
}

const ANTHROPIC_SOURCE =
  "https://platform.claude.com/docs/en/about-claude/pricing (tabla consultada 2026-11-03). " +
  "Prompts de hasta 100K tokens.";

/** Solo modelos con tarifa verificada. Lo que no está aquí cuesta 0 o se marca sin precio. */
export const PRICES: Record<string, Price> = {
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5, source: ANTHROPIC_SOURCE },
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10, source: ANTHROPIC_SOURCE },
};

/** Modelo de referencia para el costo "equivalente" de corridas locales o simuladas. */
export const REFERENCE_MODEL = "claude-haiku-5-5";

export interface CostEstimate {
  /** Costo real estimado (tokens × tarifa de lista). 0 para Ollama y dobles. */
  costUsdEstimated: number;
  priceSource: string | null;
  /** Solo si el costo real es 0: cuánto costaría con el modelo de referencia. Es una estimación. */
  equivalentUsdEstimated?: { model: string; usd: number; priceSource: string };
}

function priced(price: Price, usage: Usage): number {
  return (
    (usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok) / 1_000_000
  );
}

/**
 * Costo de un turno. Proveedores pagos (`anthropic`) usan la tarifa de lista;
 * `ollama`, `fake` y agentes externos cuestan 0 aquí, con el equivalente Haiku 5.5 aparte.
 */
export function estimateCost(usage: Usage, prices: Record<string, Price> = PRICES): CostEstimate {
  const price = usage.provider === "anthropic" ? prices[usage.model] : undefined;
  if (price) {
    return { costUsdEstimated: priced(price, usage), priceSource: price.source };
  }
  const ref = prices[REFERENCE_MODEL];
  return {
    costUsdEstimated: 0,
    priceSource: null,
    ...(ref
      ? {
          equivalentUsdEstimated: {
            model: REFERENCE_MODEL,
            usd: priced(ref, usage),
            priceSource: ref.source,
          },
        }
      : {}),
  };
}
