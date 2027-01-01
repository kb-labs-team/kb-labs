/**
 * Unified external runner access policy (`ADR-0075`, `S-413.4`, `S-492.6`, `S-492.13`).
 *
 * Separates three independent decisions:
 *  1. Deployment execution boundary (`local-host` | `disabled` | future `isolated`)
 *  2. Project/admin allowlist policy (`AgentsBackendsConfig.policy` + `enabled`)
 *  3. Runner implementation availability
 *
 * In `securedMode`, boundary is strictly `disabled` (Native-only, zero host PATH
 * probing, zero subprocess spawning) until a trusted isolated execution scope
 * is provided by the Host/SDK.
 */

import { createHash } from 'node:crypto';
import { getBackendCapabilities } from './registry.js';
import {
  getCliBackendEntry,
  type AgentBackendId,
  type AgentsBackendsConfig,
  type ExternalRunnerId,
  type RunnerAccessDecision,
  type RunnerExecutionBoundary,
  type RunnerOperation,
} from './types.js';

export function resolveRunnerExecutionBoundary(securedMode: boolean): RunnerExecutionBoundary {
  return securedMode ? { kind: 'disabled' } : { kind: 'local-host' };
}

/**
 * Deterministic positive integer revision derived from runner policy + entry config.
 * Invalidates cached probes and vendor session bindings whenever policy changes.
 */
export function computeRunnerPolicyRevision(
  config: AgentsBackendsConfig | undefined,
  backendId: AgentBackendId,
): number {
  if (backendId === 'native') { return 1; }
  const entry = getCliBackendEntry(config, backendId);
  const payload = JSON.stringify({
    policy: config?.policy ?? null,
    enabled: entry?.enabled !== false,
    binaryPath: entry?.binaryPath ?? null,
  });
  const digest = createHash('sha256').update(payload).digest();
  // Positive 31-bit non-zero integer.
  return ((digest.readUInt32BE(0) & 0x7fffffff) || 1);
}

export function resolveRunnerAccess(options: {
  backendId: AgentBackendId;
  operation: RunnerOperation;
  securedMode: boolean;
  config?: AgentsBackendsConfig;
  boundary?: RunnerExecutionBoundary;
}): RunnerAccessDecision {
  const { backendId, operation, securedMode, config } = options;
  const policyRevision = computeRunnerPolicyRevision(config, backendId);

  if (backendId === 'native') {
    return { allowed: true, policyRevision };
  }

  const boundary = options.boundary ?? resolveRunnerExecutionBoundary(securedMode);
  if (boundary.kind === 'disabled') {
    return {
      allowed: false,
      code: 'KB_AUTH_FORBIDDEN',
      reason: `External CLI runner "${backendId}" is disabled in secured mode.`,
      policyRevision,
    };
  }

  const caps = getBackendCapabilities(backendId);
  if (!caps.implemented) {
    return {
      allowed: false,
      code: 'KB_BACKEND_UNAVAILABLE',
      reason: `${caps.label} is not yet implemented.`,
      policyRevision,
    };
  }

  const entry = getCliBackendEntry(config, backendId as ExternalRunnerId);
  if (entry?.enabled === false) {
    return {
      allowed: false,
      code: 'KB_BACKEND_DISABLED',
      reason: `${caps.label} is disabled in project configuration.`,
      policyRevision,
    };
  }

  const policy = config?.policy;
  if (policy) {
    if (policy.mode === 'disabled') {
      return {
        allowed: false,
        code: 'KB_AUTH_FORBIDDEN',
        reason: `External CLI runners are disabled by administrator policy (blocked "${operation}" for "${backendId}").`,
        policyRevision,
      };
    }
    if (policy.mode === 'allowlist' && !policy.allowedRunners.includes(backendId)) {
      return {
        allowed: false,
        code: 'KB_AUTH_FORBIDDEN',
        reason: `${caps.label} is not in the allowed external runners list.`,
        policyRevision,
      };
    }
  }

  return { allowed: true, policyRevision };
}
