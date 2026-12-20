/**
 * @module @kb-labs/plugin-execution/backends
 */

export { InProcessBackend, type InProcessBackendOptions } from './in-process.js';
export { WorkerPoolBackend } from './worker-pool/backend.js';
export type { WorkerPoolBackendOptions } from './worker-pool/types.js';
