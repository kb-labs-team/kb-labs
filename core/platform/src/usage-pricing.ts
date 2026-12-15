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

export type PricingSource = 'provider' | 'config' | 'builtin' | 'unknown';

const llmRates: Record<string, LLMTokenRates> = {
  'gpt-4o-mini': { input: 0.15, output: 0.60, cachedInput: 0.075 },
  'gpt-4o': { input: 2.50, output: 10, cachedInput: 1.25 },
  'gpt-4-turbo': { input: 10, output: 30 },
  'gpt-4': { input: 30, output: 60 },
  'gpt-3.5-turbo': { input: 0.50, output: 1.50 },
  'claude-3-opus': { input: 15, output: 75 },
  'claude-3-sonnet': { input: 3, output: 15 },
  'claude-3-haiku': { input: 0.25, output: 1.25 },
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
