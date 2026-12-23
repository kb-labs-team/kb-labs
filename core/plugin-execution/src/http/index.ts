/**
 * @module @kb-labs/plugin-execution/http
 */

export { mountRoutes, type MountRoutesOptions } from './route-mounter.js';
export type { PluginMounterIdentity } from '../caller-authz.js';

// Note: For silent/noop UI, use `noopUI` from @kb-labs/plugin-contracts directly
// import { noopUI } from '@kb-labs/plugin-contracts';
