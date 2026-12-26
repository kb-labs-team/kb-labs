/**
 * @module webhook/idempotency-store
 *
 * Deduplication store for webhook deliveries.
 *
 * Uses `cache.setIfNotExists` for atomic check-and-mark — safe under
 * concurrent deliveries of the same event (e.g. retry storms from GitHub).
 *
 * Key format:
 *   `webhook:idempotency:{namespaceId}:{pluginId}:{event}:{deliveryKey}`
 *   `webhook:idempotency:{namespaceId}:{pluginId}:{event}:inst:{instanceId}:{deliveryKey}` (multi-instance)
 * TTL: 7 days — covers typical webhook retry windows.
 */

import type { ICache } from '@kb-labs/core-platform';

const IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function idempotencyCacheKey(
  namespaceId: string,
  pluginId: string,
  event: string,
  key: string,
  instanceId?: string,
): string {
  const base = `webhook:idempotency:${namespaceId}:${pluginId}:${event}`;
  return instanceId !== undefined && instanceId.length > 0
    ? `${base}:inst:${encodeURIComponent(instanceId)}:${key}`
    : `${base}:${key}`;
}

export class WebhookIdempotencyStore {
  constructor(private readonly cache: ICache) {}

  /**
   * Check if this delivery has already been processed, and mark it atomically.
   * Keys are scoped by namespaceId (and optional instanceId) to prevent
   * cross-tenant and cross-instance collisions.
   *
   * @returns `true` if duplicate (already processed), `false` if first time
   */
  async checkAndMark(
    namespaceId: string,
    pluginId: string,
    event: string,
    key: string,
    instanceId?: string,
  ): Promise<boolean> {
    const cacheKey = idempotencyCacheKey(namespaceId, pluginId, event, key, instanceId);
    const isNew = await this.cache.setIfNotExists(cacheKey, 1, IDEMPOTENCY_TTL_MS);
    return !isNew; // true = duplicate
  }

  /**
   * Release a previously marked delivery key so transient pre-persist,
   * offline-host (503), or dispatch failures do not burn the delivery key.
   */
  async release(
    namespaceId: string,
    pluginId: string,
    event: string,
    key: string,
    instanceId?: string,
  ): Promise<void> {
    const cacheKey = idempotencyCacheKey(namespaceId, pluginId, event, key, instanceId);
    await this.cache.delete(cacheKey);
  }
}
