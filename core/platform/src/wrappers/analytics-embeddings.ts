/**
 * @module @kb-labs/core-platform/wrappers/analytics-embeddings
 * Analytics wrapper for IEmbeddings that tracks usage
 */

import type { IEmbeddings, EmbeddingUsageResult } from '../adapters/embeddings.js';
import type { IAnalytics } from '../adapters/analytics.js';
import { priceEmbeddingUsage, type UsagePricingConfig } from '../usage-pricing.js';

/**
 * Generate unique request ID for tracking
 */
function generateRequestId(): string {
  return `emb_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Analytics wrapper for embeddings adapter.
 * Tracks all embedding operations to analytics.
 */
export class AnalyticsEmbeddings implements IEmbeddings {
  constructor(
    private realEmbeddings: IEmbeddings,
    private analytics: IAnalytics,
    private pricing?: UsagePricingConfig
  ) {}

  get dimensions(): number {
    return this.realEmbeddings.dimensions;
  }

  get model(): string | undefined {
    const inner = this.realEmbeddings as { model?: unknown; getModel?: () => unknown };
    if (typeof inner.model === 'string' && inner.model.trim()) {
      return inner.model;
    }
    if (typeof inner.getModel === 'function') {
      const m = inner.getModel();
      if (typeof m === 'string' && m.trim()) {
        return m;
      }
    }
    return undefined;
  }

  async getDimensions(): Promise<number> {
    return this.realEmbeddings.getDimensions();
  }

  async embedWithUsage(text: string): Promise<EmbeddingUsageResult> {
    const startTime = Date.now();
    const requestId = generateRequestId();

    // Track start
    await this.analytics.track('embeddings.embed.started', {
      requestId,
      textLength: text.length,
      batchSize: 1,
    });

    try {
      const usage: EmbeddingUsageResult = this.realEmbeddings.embedWithUsage
        ? await this.realEmbeddings.embedWithUsage(text)
        : { vectors: [await this.realEmbeddings.embed(text)] };
      const result = usage.vectors[0] ?? [];
      const durationMs = Date.now() - startTime;

      // Track completion
      await this.analytics.track('embeddings.embed.completed', {
        requestId,
        textLength: text.length,
        dimensions: result.length,
        durationMs,
        model: usage.model,
        totalTokens: usage.totalTokens,
        ...priceEmbeddingUsage(usage, this.pricing),
        batchSize: 1,
      });

      return usage;
    } catch (error) {
      await this.analytics.track('embeddings.embed.error', {
        requestId,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
      });
      throw error;
    }
  }

  async embedBatchWithUsage(texts: string[]): Promise<EmbeddingUsageResult> {
    const startTime = Date.now();
    const requestId = generateRequestId();

    const totalTextLength = texts.reduce((sum, text) => sum + text.length, 0);

    // Track start
    await this.analytics.track('embeddings.embedBatch.started', {
      requestId,
      totalTextLength,
      batchSize: texts.length,
    });

    try {
      const usage: EmbeddingUsageResult = this.realEmbeddings.embedBatchWithUsage
        ? await this.realEmbeddings.embedBatchWithUsage(texts)
        : { vectors: await this.realEmbeddings.embedBatch(texts) };
      const results = usage.vectors;
      const durationMs = Date.now() - startTime;

      // Track completion
      await this.analytics.track('embeddings.embedBatch.completed', {
        requestId,
        totalTextLength,
        batchSize: texts.length,
        dimensions: results[0]?.length ?? 0,
        durationMs,
        model: usage.model,
        totalTokens: usage.totalTokens,
        ...priceEmbeddingUsage(usage, this.pricing),
        avgTextLength: texts.length ? Math.round(totalTextLength / texts.length) : 0,
      });

      return usage;
    } catch (error) {
      await this.analytics.track('embeddings.embedBatch.error', {
        requestId,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
        batchSize: texts.length,
      });
      throw error;
    }
  }

  async embed(text: string): Promise<number[]> {
    return (await this.embedWithUsage(text)).vectors[0] ?? [];
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return (await this.embedBatchWithUsage(texts)).vectors;
  }
}
