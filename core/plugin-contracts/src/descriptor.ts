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
  /** Authenticated user identity resolved by the host. */
  readonly userId?: string;
  /** Host-issued Activity capability for this execution. */
  activityScope?: string;
  /** Host-issued analytics aggregate read capability. */
  analyticsReadScope?: string;
  /** Config section from manifest (for useConfig auto-detection) */
  configSection?: string;
}
