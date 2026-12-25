/**
 * Plugin Context Descriptor for V3 Plugin System
 *
 * This is a JSON-serializable structure passed via IPC from parent to child process.
 * It contains all the DATA needed to create a full PluginContextV3 in the sandbox.
 *
 * IMPORTANT: This does NOT contain functions - only data that can be JSON.stringify'd.
 */

import type { HostType, HostContext } from './host-context.js';
import type { PermissionSpec } from './permissions.js';

/**
 * IPC-serializable caller authorization descriptor (ADR-0063 §5.2).
 *
 * Materialized into a frozen `PluginCallerContext` (`ctx.caller`) inside `context-factory.ts`
 * across `in-process`, `worker-pool`, and `container` execution backends.
 */
export interface PluginCallerDescriptor {
  readonly authenticated: boolean;
  readonly principalId: string;
  readonly principalType:
    | 'user'
    | 'pat'
    | 'proxy-session'
    | 'platform-app'
    | 'automation'
    | 'machine'
    | 'local';
  readonly source?: string;
  readonly assurance?:
    | 'none'
    | 'human-session'
    | 'browser-operator'
    | 'owner-reauthenticated';
  readonly tenantId: string;
  readonly projectId?: string;
  readonly userId?: string;
  readonly permissions: readonly string[];
  readonly policyRevision?: number;
}

/**
 * Plugin context descriptor.
 */
export interface PluginContextDescriptor {
  hostType: HostType;
  hostContext: HostContext;
  permissions: PermissionSpec;
  pluginId: string;
  pluginVersion: string;
  handlerId?: string;
  requestId: string;
  /** Trusted execution attempt identity, injected by the execution layer. */
  executionId?: string;
  tenantId?: string;
  /** Project identity resolved and bound by the invoking surface. */
  projectId?: string;
  /** Security mode enforced by the host for this execution. */
  readonly mode?: 'local' | 'secured';
  /** Trusted host type where this execution runs (local vs cloud execution node). */
  readonly executionHostType?: 'local' | 'cloud';
  /** Authenticated user identity resolved by the host. */
  readonly userId?: string;
  /** JSON-serializable caller RBAC identity and granted permissions (ADR-0063 §5.2). */
  readonly caller?: PluginCallerDescriptor;
  /** Host-issued Activity capability for this execution. */
  activityScope?: string;
  /** Host-issued analytics aggregate read capability. */
  analyticsReadScope?: string;
  /** Config section from manifest (for useConfig auto-detection) */
  configSection?: string;
}
