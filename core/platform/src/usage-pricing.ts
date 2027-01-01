import { ratePer1MToFemtoPerToken } from './quotas/femto-math.js';

/** USD rates per million tokens. */
export interface LLMTokenRates {
  input: number;
  output: number;
  cachedInput?: number;
}

export interface EmbeddingTokenRates {
  input: number;
}

/** Platform-owned model rates. Keys are model identifiers. */
export interface UsagePricingConfig {
  llm?: Record<string, LLMTokenRates>;
  embeddings?: Record<string, EmbeddingTokenRates>;
}

export type PricingSource =
  | 'override'
  | 'config'
  | 'provider'
  | 'builtin'
  | 'fallback_max'
  | 'unknown';

const llmRates: Record<string, LLMTokenRates> = {
  'gpt-4o-mini': { input: 0.15, output: 0.60, cachedInput: 0.075 },
  'gpt-4o': { input: 2.50, output: 10, cachedInput: 1.25 },
  'gpt-4-turbo': { input: 10, output: 30 },
  'gpt-4': { input: 30, output: 60 },
  'gpt-3.5-turbo': { input: 0.50, output: 1.50 },
  'claude-3-opus': { input: 15, output: 75 },
  'claude-3-sonnet': { input: 3, output: 15 },
  'claude-3-haiku': { input: 0.25, output: 1.25 },
  'gpt-6-luna': { input: 2.50, output: 10, cachedInput: 1.25 },
  'gpt-6-astra': { input: 5, output: 20, cachedInput: 2.50 },
  'gpt-6-sol': { input: 5, output: 20, cachedInput: 2.50 },
  'gpt-6.1-sol': { input: 5, output: 20, cachedInput: 2.50 },
  'gpt-6.1-terra': { input: 3, output: 12, cachedInput: 1.50 },
  'gpt-5.6-luna': { input: 2, output: 8, cachedInput: 1 },
  'gpt-5.6-terra': { input: 2.50, output: 10, cachedInput: 1.25 },
  'gpt-5.6-sol': { input: 4, output: 16, cachedInput: 2 },
  'codex-auto-review': { input: 2.50, output: 10, cachedInput: 1.25 },
  'gpt-4.1': { input: 2, output: 8, cachedInput: 0.50 },
  'gpt-4.1-mini': { input: 0.40, output: 1.60, cachedInput: 0.10 },
  'gpt-4.1-nano': { input: 0.10, output: 0.40, cachedInput: 0.025 },
  'o3': { input: 2, output: 8, cachedInput: 0.50 },
  'o3-mini': { input: 1.10, output: 4.40, cachedInput: 0.55 },
  'o4-mini': { input: 1.10, output: 4.40, cachedInput: 0.275 },
  'claude-opus-4': { input: 15, output: 75, cachedInput: 1.50 },
  'claude-opus-4-5': { input: 5, output: 25, cachedInput: 0.50 },
  'claude-sonnet-4': { input: 3, output: 15, cachedInput: 0.30 },
  'claude-sonnet-4-5': { input: 3, output: 15, cachedInput: 0.30 },
  'claude-haiku-4-5': { input: 1, output: 5, cachedInput: 0.10 },
  'gemini-3-flash': { input: 0.30, output: 2.50, cachedInput: 0.075 },
  'gemini-3.5-flash-lite': { input: 0.10, output: 0.40, cachedInput: 0.025 },
  'gemini-3.1-flash-lite': { input: 0.10, output: 0.40, cachedInput: 0.025 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cachedInput: 0.312 },
  'gemini-2.5-flash': { input: 0.30, output: 2.50, cachedInput: 0.075 },
};

const embeddingRates: Record<string, EmbeddingTokenRates> = {
  'text-embedding-3-small': { input: 0.02 },
  'text-embedding-3-large': { input: 0.13 },
  'text-embedding-ada-002': { input: 0.10 },
};

function findRate<T>(model: string, rates: Record<string, T> | undefined): T | undefined {
  if (!rates) { return undefined; }
  const normalized = model.toLowerCase();
  const key = Object.keys(rates).sort((a, b) => b.length - a.length).find(id => {
    const name = id.toLowerCase();
    return normalized === name || (normalized.startsWith(name + '-') &&
      /^-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{4}-preview)$/.test(normalized.slice(name.length)));
  });
  return key === undefined ? undefined : rates[key];
}

function validAmount(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export interface PricedUsage {
  pricedCount: 0 | 1;
  pricedCostUsd?: number;
  pricingSource: PricingSource;
  estimatedUncachedCost?: number;
  estimatedCacheSavingsUsd?: number;
}

export function priceLLMUsage(input: {
  model: string;
  costUsd?: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}, config?: UsagePricingConfig): PricedUsage {
  if (validAmount(input.costUsd)) {
    return { pricedCount: 1, pricedCostUsd: input.costUsd, pricingSource: 'provider' };
  }
  const configured = findRate(input.model, config?.llm);
  const rate = configured ?? findRate(input.model, llmRates);
  if (!rate || !validAmount(rate.input) || !validAmount(rate.output) ||
      (rate.cachedInput !== undefined && !validAmount(rate.cachedInput))) {
    return { pricedCount: 0, pricingSource: 'unknown' };
  }
  const cached = Math.min(input.cachedInputTokens, input.inputTokens);
  const cost = ((input.inputTokens - cached) * rate.input +
    cached * (rate.cachedInput ?? rate.input) + input.outputTokens * rate.output) / 1_000_000;
  const estimatedUncachedCost = (input.inputTokens * rate.input + input.outputTokens * rate.output) / 1_000_000;
  return { pricedCount: 1, pricedCostUsd: cost, pricingSource: configured ? 'config' : 'builtin',
    estimatedUncachedCost, estimatedCacheSavingsUsd: Math.max(estimatedUncachedCost - cost, 0) };
}

export function priceEmbeddingUsage(input: {
  model?: string;
  costUsd?: number;
  totalTokens?: number;
}, config?: UsagePricingConfig): PricedUsage {
  if (validAmount(input.costUsd)) {
    return { pricedCount: 1, pricedCostUsd: input.costUsd, pricingSource: 'provider' };
  }
  const configured = input.model ? findRate(input.model, config?.embeddings) : undefined;
  const rate = configured ?? (input.model ? findRate(input.model, embeddingRates) : undefined);
  if (!rate || !validAmount(rate.input) || !validAmount(input.totalTokens)) {
    return { pricedCount: 0, pricingSource: 'unknown' };
  }
  return { pricedCount: 1, pricedCostUsd: input.totalTokens * rate.input / 1_000_000,
    pricingSource: configured ? 'config' : 'builtin' };
}

export type ResolvedLlmFemtoRates =
  | {
      isPriced: true;
      pricingSource: 'config' | 'builtin';
      uncachedInputFemtoPerToken: bigint;
      visibleOutputFemtoPerToken: bigint;
      cacheReadFemtoPerToken?: bigint;
    }
  | {
      isPriced: false;
      pricingSource: 'unknown';
    };

export type ResolvedEmbeddingFemtoRate =
  | {
      isPriced: true;
      pricingSource: 'config' | 'builtin';
      costFemtoPerToken: bigint;
    }
  | {
      isPriced: false;
      pricingSource: 'unknown';
    };

function tryParsePer1MRateToFemto(value: number | undefined): bigint | undefined {
  if (!validAmount(value)) {
    return undefined;
  }
  try {
    return ratePer1MToFemtoPerToken(String(value));
  } catch {
    return undefined;
  }
}

/**
 * Resolve exact `bigint` `femto_usd`-per-token LLM rates for a model.
 * Looks up `config?.llm` first, then built-in `llmRates`.
 * Returns `{ isPriced: false, pricingSource: 'unknown' }` whenever the model
 * is missing, unknown, or any rate cannot be converted exactly to `femto_usd`.
 */
export function resolveLlmFemtoRates(
  model: string | undefined,
  config?: UsagePricingConfig,
): ResolvedLlmFemtoRates {
  if (!model) {
    return { isPriced: false, pricingSource: 'unknown' };
  }
  const configured = findRate(model, config?.llm);
  const rate = configured ?? findRate(model, llmRates);
  if (!rate) {
    return { isPriced: false, pricingSource: 'unknown' };
  }
  const uncachedInputFemtoPerToken = tryParsePer1MRateToFemto(rate.input);
  const visibleOutputFemtoPerToken = tryParsePer1MRateToFemto(rate.output);
  if (uncachedInputFemtoPerToken === undefined || visibleOutputFemtoPerToken === undefined) {
    return { isPriced: false, pricingSource: 'unknown' };
  }
  let cacheReadFemtoPerToken: bigint | undefined;
  if (rate.cachedInput !== undefined) {
    cacheReadFemtoPerToken = tryParsePer1MRateToFemto(rate.cachedInput);
    if (cacheReadFemtoPerToken === undefined) {
      return { isPriced: false, pricingSource: 'unknown' };
    }
  }
  return {
    isPriced: true,
    pricingSource: configured ? 'config' : 'builtin',
    uncachedInputFemtoPerToken,
    visibleOutputFemtoPerToken,
    ...(cacheReadFemtoPerToken !== undefined ? { cacheReadFemtoPerToken } : {}),
  };
}

/**
 * Resolve exact `bigint` `femto_usd`-per-token embedding rate for a model.
 * Looks up `config?.embeddings` first, then built-in `embeddingRates`.
 * Returns `{ isPriced: false, pricingSource: 'unknown' }` whenever the model
 * is missing, unknown, or the rate cannot be converted exactly to `femto_usd`.
 */
export function resolveEmbeddingFemtoRate(
  model: string | undefined,
  config?: UsagePricingConfig,
): ResolvedEmbeddingFemtoRate {
  if (!model) {
    return { isPriced: false, pricingSource: 'unknown' };
  }
  const configured = findRate(model, config?.embeddings);
  const rate = configured ?? findRate(model, embeddingRates);
  if (!rate) {
    return { isPriced: false, pricingSource: 'unknown' };
  }
  const costFemtoPerToken = tryParsePer1MRateToFemto(rate.input);
  if (costFemtoPerToken === undefined) {
    return { isPriced: false, pricingSource: 'unknown' };
  }
  return {
    isPriced: true,
    pricingSource: configured ? 'config' : 'builtin',
    costFemtoPerToken,
  };
}
