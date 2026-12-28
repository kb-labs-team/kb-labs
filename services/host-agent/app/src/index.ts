/**
 * Library entry point — `main` / `exports["."]`.
 *
 * This module is safe to `import` on its own: it only re-exports functions
 * and types, with zero side effects at import time. Actually running the
 * daemon (as a process) happens in `bin.ts`, which is what the `kb-host-agent`
 * executable points at. Anything that merely imports this package (a
 * downstream library consumer, the pack-install verification, tooling that
 * pulls in types) must not trigger daemon startup as a side effect.
 */

export {
  startDaemon,
  executeClaimedCloudLeaseTask,
  resolveAdvertisedCapabilities,
  registerHostAgentCapabilityHandlers,
} from './daemon.js';
export type { RegisterHostAgentCapabilityHandlersOptions } from './daemon.js';
export {
  computeWorkspaceRevision,
  createGatewaySnapshotRemoteStore,
  persistWorkspaceSnapshot,
} from './workspace-snapshot.js';
export { collectNodeHardwarePassport } from './hardware-passport.js';
export type { CollectHardwarePassportOptions, StatFsLike } from './hardware-passport.js';
export {
  enrollNodeFromEnv,
  assertSecureGatewayUrl,
  ENROLL_TOKEN_ENV,
  ENROLL_TOKEN_PREFIX,
} from './enroll.js';
export type { EnrollNodeOptions, EnrollNodeResult, NodeEnrollCapability } from './enroll.js';
export { PullLeaseWorker } from './lease-worker.js';
export type {
  ClaimedLeaseTask,
  LeaseTaskExecutionResult,
  LeasePollOutcome,
  PullLeaseWorkerOptions,
} from './lease-worker.js';
