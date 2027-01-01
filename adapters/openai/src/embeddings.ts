/**
 * @module @kb-labs/adapters-openai/embeddings
 * OpenAI implementation of IEmbeddings interface.
 */

import OpenAI from "openai";
import { AdapterCredentialsMissingError } from "@kb-labs/sdk";
import type { IEmbeddings, EmbeddingUsageResult } from "@kb-labs/sdk/adapters";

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

const MAX_EMBEDDING_BATCH_SIZE = 512;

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
    const response = await this.client.embeddings.create(this.buildRequestParams(text));
    if (!response.data[0]) { throw new Error("OpenAI embeddings API returned empty response"); }
    return { vectors: [response.data[0].embedding], model: response.model, totalTokens: response.usage?.total_tokens };
  }

  async embedBatchWithUsage(texts: string[]): Promise<EmbeddingUsageResult> {
    if (texts.length === 0) { return { vectors: [], model: this.model, totalTokens: 0 }; }
    this.assertCredentials();

    const vectors: number[][] = [];
    let model = this.model as string;
    let totalTokens = 0;
    let hasUsage = false;

    for (let offset = 0; offset < texts.length; offset += MAX_EMBEDDING_BATCH_SIZE) {
      const chunk = texts.slice(offset, offset + MAX_EMBEDDING_BATCH_SIZE);
      const response = await this.client.embeddings.create(this.buildRequestParams(chunk));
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
      for (const item of sorted) {
        vectors.push(item.embedding);
      }
      model = response.model;
      if (typeof response.usage?.total_tokens === "number") {
        totalTokens += response.usage.total_tokens;
        hasUsage = true;
      }
    }

    return {
      vectors,
      model,
      totalTokens: hasUsage ? totalTokens : undefined,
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
