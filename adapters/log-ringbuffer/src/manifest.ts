/**
 * @module @kb-labs/adapters-log-ringbuffer/manifest
 * Adapter manifest for log ring buffer extension.
 */

import type { AdapterManifest } from "@kb-labs/sdk/adapters";

/**
 * Adapter manifest for log ring buffer extension.
 */
export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: "1.0.0",
  id: "log-ringbuffer",
  name: "Log Ring Buffer",
  version: "2.123.0",
  description: "In-memory ring buffer for real-time log streaming",
  author: "KB Labs Team",
  license: "KBPL-1.1",
  type: "extension",
  implements: "ILogRingBuffer",
  networkRequired: false,
  defaultFor: { logRingBuffer: [] },
  configSchema: {
    maxSize: { type: "number", default: 100, integer: true, minimum: 1 },
    ttl: { type: "number", default: 3600000, integer: true, minimum: 0 },
  },
  extends: {
    adapter: "logger",
    hook: "onLog",
    method: "append",
    priority: 10,
  },
  capabilities: {
    streaming: true,
  },
};
