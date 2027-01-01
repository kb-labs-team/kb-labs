/**
 * @module @kb-labs/adapters-openai/embeddings
 * OpenAI implementation of IEmbeddings interface.
 */

import OpenAI from "openai";
import { AdapterCredentialsMissingError } from "@kb-labs/sdk";
import type { IEmbeddings, EmbeddingUsageResult } from "@kb-labs/sdk/adapters";
import { annotateUpstreamError, extractCostUsd } from "./openai-utils.js";

/**
 * Supported OpenAI embedding models and their dimensions.
 */
export const EMBEDDING_MODELS = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
  "text-embedding-ada-002": 1536,
} as const;

export type EmbeddingModel = keyof typeof EMBEDDING_MODELS;

/**
 * Configuration for OpenAI embeddings adapter.
 */
export interface OpenAIEmbeddingsConfig {
  /** OpenAI API key (defaults to OPENAI_API_KEY env var) */
  apiKey?: string;
  /** Base URL for API (optional, for proxies or Azure) */
  baseURL?: string;
  /** Embedding model to use */
  model?: EmbeddingModel;
  /** Optional output vector dimensions (for v3 models) */
  dimensions?: number;
  /** Organization ID (optional) */
  organization?: string;
}

/**
 * Per-chunk verified settlement notification emitted during batched embeddings.
 */
export interface EmbeddingChunkSettledEvent {
  chunkId?: string;
  chunkIndex: number;
  offset: number;
  size: number;
  model: string;
  vectors: number[][];
  totalTokens?: number;
  costUsd?: string;
}

/**
 * Per-chunk error notification emitted when a batched embeddings chunk fails.
 */
export interface EmbeddingChunkErrorEvent {
  chunkId?: string;
  chunkIndex: number;
  offset: number;
  size: number;
  error: unknown;
  zeroLiabilityConfirmed: boolean;
  reconciliationState: "released" | "pending_reconciliation";
}

/**
 * Optional batch execution hooks for deterministic chunk tracking and settlement.
 */
export interface EmbedBatchOptions {
  /** Base operation ID used to derive deterministic `${operationId}:chunk:${chunkIndex}` IDs. */
  operationId?: string;
  /** Optional abort signal forwarded to each chunk request. */
  signal?: AbortSignal;
  /** Invoked after each 512-item chunk succeeds and passes validation. */
  onChunkSettled?: (event: EmbeddingChunkSettledEvent) => void | Promise<void>;
  /** Invoked when a chunk fails, indicating zero-liability vs pending_reconciliation. */
  onChunkError?: (event: EmbeddingChunkErrorEvent) => void | Promise<void>;
}

const MAX_EMBEDDING_BATCH_SIZE = 512;

function extractEmbeddingCost(response: OpenAI.CreateEmbeddingResponse): {
  costUsdString?: string;
  costUsdNumber?: number;
} {
  const root = response as unknown as { cost_usd?: unknown; costUsd?: unknown; cost?: unknown };
  const usage = response.usage as unknown as { cost_usd?: unknown; costUsd?: unknown; cost?: unknown } | undefined;
  return extractCostUsd(
    usage?.cost_usd ?? usage?.costUsd ?? usage?.cost ?? root.cost_usd ?? root.costUsd ?? root.cost,
  );
}

/**
 * OpenAI implementation of IEmbeddings interface.
 */
export class OpenAIEmbeddings implements IEmbeddings {
  private client: OpenAI;
  private model: EmbeddingModel;
  private readonly configuredDimensions?: number;
  private readonly hasApiKey: boolean;
  readonly dimensions: number;

  constructor(config: OpenAIEmbeddingsConfig = {}) {
    const apiKey = config.apiKey ?? process.env.OPENAI_API_KEY;
    const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
    this.hasApiKey = trimmedKey.length > 0;
    this.client = new OpenAI({
      apiKey: trimmedKey || "missing-openai-api-key",
      baseURL: config.baseURL,
      organization: config.organization,
      // ResourceBroker is the sole retry owner (ADR-0076 Rev 10).
      maxRetries: 0,
    });
    this.model = config.model ?? "text-embedding-3-small";
    this.configuredDimensions = config.dimensions;
    this.dimensions = config.dimensions ?? EMBEDDING_MODELS[this.model];
  }

  private buildRequestParams(input: string | string[]) {
    return {
      model: this.model,
      input,
      encoding_format: "float" as const,
      ...(this.configuredDimensions !== undefined ? { dimensions: this.configuredDimensions } : {}),
    };
  }

  async embedWithUsage(text: string): Promise<EmbeddingUsageResult> {
    this.assertCredentials();
    let response: OpenAI.CreateEmbeddingResponse;
    try {
      response = await this.client.embeddings.create(this.buildRequestParams(text));
    } catch (error) {
      throw annotateUpstreamError(error).error;
    }
    if (!response.data[0]) { throw new Error("OpenAI embeddings API returned empty response"); }
    const { costUsdNumber } = extractEmbeddingCost(response);
    return {
      vectors: [response.data[0].embedding],
      model: response.model,
      totalTokens: response.usage?.total_tokens,
      ...(costUsdNumber !== undefined ? { costUsd: costUsdNumber } : {}),
    };
  }

  async embedBatchWithUsage(texts: string[], options?: EmbedBatchOptions): Promise<EmbeddingUsageResult> {
    if (texts.length === 0) { return { vectors: [], model: this.model, totalTokens: 0 }; }
    this.assertCredentials();

    const vectors: number[][] = [];
    let model = this.model as string;
    let totalTokens = 0;
    let hasUsage = false;
    let costUsdSum = 0;
    let hasCost = false;

    for (let offset = 0, chunkIndex = 0; offset < texts.length; offset += MAX_EMBEDDING_BATCH_SIZE, chunkIndex++) {
      const chunk = texts.slice(offset, offset + MAX_EMBEDDING_BATCH_SIZE);
      const chunkId = options?.operationId ? `${options.operationId}:chunk:${chunkIndex}` : undefined;
      let response: OpenAI.CreateEmbeddingResponse;
      try {
        response = options?.signal
          ? await this.client.embeddings.create(this.buildRequestParams(chunk), { signal: options.signal })
          : await this.client.embeddings.create(this.buildRequestParams(chunk));
      } catch (rawError) {
        const { error, zeroLiabilityConfirmed } = annotateUpstreamError(rawError);
        await options?.onChunkError?.({
          ...(chunkId !== undefined ? { chunkId } : {}),
          chunkIndex,
          offset,
          size: chunk.length,
          error,
          zeroLiabilityConfirmed,
          reconciliationState: zeroLiabilityConfirmed ? "released" : "pending_reconciliation",
        });
        throw error;
      }

      if (response.data.length !== chunk.length) {
        throw new Error(
          `OpenAI embeddings API returned ${response.data.length} vectors for ${chunk.length} inputs`,
        );
      }
      const seenIndices = new Set<number>();
      for (const item of response.data) {
        if (!Number.isInteger(item.index) || item.index < 0 || item.index >= chunk.length) {
          throw new Error(
            `OpenAI embeddings API returned out-of-range index ${String(item.index)} for chunk of size ${chunk.length}`,
          );
        }
        if (seenIndices.has(item.index)) {
          throw new Error(`OpenAI embeddings API returned duplicate index ${item.index}`);
        }
        seenIndices.add(item.index);
        if (
          this.configuredDimensions !== undefined &&
          item.embedding.length !== this.configuredDimensions
        ) {
          throw new Error(
            `OpenAI embeddings API returned vector of length ${item.embedding.length}, expected ${this.configuredDimensions}`,
          );
        }
      }
      const sorted = [...response.data].sort((a, b) => a.index - b.index);
      const chunkVectors = sorted.map((item) => item.embedding);
      for (const vector of chunkVectors) {
        vectors.push(vector);
      }
      model = response.model;
      const chunkTokens = typeof response.usage?.total_tokens === "number"
        ? response.usage.total_tokens
        : undefined;
      if (chunkTokens !== undefined) {
        totalTokens += chunkTokens;
        hasUsage = true;
      }
      const { costUsdString, costUsdNumber } = extractEmbeddingCost(response);
      if (costUsdNumber !== undefined) {
        costUsdSum += costUsdNumber;
        hasCost = true;
      }

      await options?.onChunkSettled?.({
        ...(chunkId !== undefined ? { chunkId } : {}),
        chunkIndex,
        offset,
        size: chunk.length,
        model: response.model,
        vectors: chunkVectors,
        ...(chunkTokens !== undefined ? { totalTokens: chunkTokens } : {}),
        ...(costUsdString !== undefined ? { costUsd: costUsdString } : {}),
      });
    }

    return {
      vectors,
      model,
      totalTokens: hasUsage ? totalTokens : undefined,
      ...(hasCost ? { costUsd: costUsdSum } : {}),
    };
  }

  async embed(text: string): Promise<number[]> {
    return (await this.embedWithUsage(text)).vectors[0]!;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return (await this.embedBatchWithUsage(texts)).vectors;
  }

  /**
   * Get the dimensions of the embeddings.
   * This method is needed for IPC/Unix Socket transport to access the dimensions property.
   */
  async getDimensions(): Promise<number> {
    return this.dimensions;
  }

  private assertCredentials(): void {
    if (!this.hasApiKey) {
      throw new AdapterCredentialsMissingError(
        "embeddings",
        "OPENAI_API_KEY",
        "platform.adapterOptions.embeddings.apiKey",
      );
    }
  }
}

/**
 * Create OpenAI embeddings adapter.
 * This is the factory function called by initPlatform() when loading adapters.
 */
export function createAdapter(
  config?: OpenAIEmbeddingsConfig,
): OpenAIEmbeddings {
  return new OpenAIEmbeddings(config);
}


// Re-export manifest for adapter loading
export { manifest } from "./embeddings-manifest.js";

// Default export for direct import
export default createAdapter;
