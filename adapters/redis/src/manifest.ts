/**
 * @module @kb-labs/adapters-redis/manifest
 * Adapter manifest for Redis cache.
 */

import type { AdapterManifest } from "@kb-labs/sdk/adapters";

/**
 * Adapter manifest for Redis cache.
 */
export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: "1.0.0",
  id: "redis-cache",
  name: "Redis Cache",
  version: "2.123.0",
  description: "High-performance distributed cache using Redis",
  author: "KB Labs Team",
  license: "KBPL-1.1",
  type: "core",
  implements: "ICache",
  networkRequired: true,
  capabilities: {
    custom: {
      ttl: true,
      patterns: true,
      atomic: true,
    },
  },
  configSchema: {
    url: {
      type: "string",
      secret: true,
      description: "Redis connection URL — takes precedence over host/port (e.g. redis://kb-redis:6379)",
    },
    host: {
      type: "string",
      default: "localhost",
      description: "Redis server host",
    },
    port: {
      type: "number",
      default: 6379,
      description: "Redis server port",
    },
    keyPrefix: {
      type: "string",
      default: "kb:",
      description: "Prefix for all cache keys",
    },
    password: {
      type: "string",
      secret: true,
      description: "Redis password (optional)",
    },
    connectTimeout: {
      type: "number",
      default: 10000,
      description: "TCP connection timeout in milliseconds",
    },
    commandTimeout: {
      type: "number",
      default: 5000,
      description: "Per-command timeout in milliseconds",
    },
    maxRetriesPerRequest: {
      type: "number",
      default: 3,
      description: "Maximum retries per Redis request before failing",
    },
    enableOfflineQueue: {
      type: "boolean",
      default: false,
      description: "Whether to queue commands while disconnected",
    },
    quitTimeoutMs: {
      type: "number",
      default: 2000,
      description: "Graceful quit timeout in milliseconds before forcing disconnect",
    },
  },
};
