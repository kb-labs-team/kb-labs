/**
 * Unified Release Train core API.
 * Shared by CLI (`kb release train *`), REST (`/v1/plugins/release/trains/*`),
 * and MCP/Agent tools (`release_train_*`).
 */

export * from './types.js';
export * from './manifest.js';
export * from './store.js';
export * from './planner.js';
export * from './changelog.js';
export * from './orchestrator.js';
export * from './status.js';
export * from './github-executor.js';
