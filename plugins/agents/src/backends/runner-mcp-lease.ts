/**
 * Ephemeral scoped `kbl_pat_*` lease helpers for external CLI runners (`ADR-0077`, `S-508.6`).
 *
 * Keeps `buildCliAllowedEnv` (`S-413.4`) strictly untouched: ambient `KB_*` and
 * `GATEWAY_*` vars are never forwarded. Only explicitly leased `KB_MCP_TOKEN*`
 * entries are overlaid into the subprocess environment for the lifetime of a run.
 *
 * Lease acquisition & revocation go strictly through the host-governed IPC
 * capability `ctx.platform.mcp.acquireRunnerLease` / `revokeRunnerLease` —
 * plugin workers NEVER hold `GATEWAY_INTERNAL_SECRET` (`ADR-0061`).
 */

import type { IMcpClient, McpRunnerLeaseReceipt } from '@kb-labs/sdk';
import { buildCliAllowedEnv } from './env-allowlist.js';
import type { ExternalRunnerId } from './types.js';

const EPHEMERAL_ENV_KEY_RE = /^KB_MCP_TOKEN(?:_[A-Z0-9_]{1,40})?$/;
const RUNNER_LEASE_TOKEN_RE = /^kbl_pat_[A-Za-z0-9_-]{8,}$/;
export const RUNNER_LEASE_DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
export const RUNNER_LEASE_MIN_TTL_MS = 60 * 1000;
export const RUNNER_LEASE_MAX_TTL_MS = 60 * 60 * 1000;

export function isAllowedEphemeralEnvKey(key: string): boolean {
  return EPHEMERAL_ENV_KEY_RE.test(key);
}

/** Compute bounded lease TTL aligned with the runner execution timeout plus a 60s grace buffer. */
export function computeRunnerLeaseTtlMs(runnerTimeoutMs?: number): number {
  const base = typeof runnerTimeoutMs === 'number' && Number.isFinite(runnerTimeoutMs) && runnerTimeoutMs > 0
    ? runnerTimeoutMs
    : RUNNER_LEASE_DEFAULT_TIMEOUT_MS;
  return Math.max(RUNNER_LEASE_MIN_TTL_MS, Math.min(RUNNER_LEASE_MAX_TTL_MS, Math.round(base + 60_000)));
}

/**
 * Build the allowlisted ephemeral env map from a host-issued lease receipt.
 * Populates both the shared `KB_MCP_TOKEN` and the project-isolated
 * `KB_MCP_TOKEN_<HASH8>` env var when supplied so both client config modes work.
 */
export function buildLeaseEphemeralEnv(
  receipt: McpRunnerLeaseReceipt | null | undefined,
): Record<string, string> | undefined {
  if (!receipt || typeof receipt.token !== 'string' || receipt.token.length === 0) {
    return undefined;
  }
  const out: Record<string, string> = {};
  if (isAllowedEphemeralEnvKey(receipt.envVarName)) {
    out[receipt.envVarName] = receipt.token;
  }
  if (receipt.isolatedEnvVarName && isAllowedEphemeralEnvKey(receipt.isolatedEnvVarName)) {
    out[receipt.isolatedEnvVarName] = receipt.token;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Starts from the positive POSIX allowlist (`buildCliAllowedEnv`) and overlays
 * ONLY strictly validated `KB_MCP_TOKEN*` ephemeral lease entries.
 */
export function mergeCliEphemeralEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  ephemeralEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const result = buildCliAllowedEnv(baseEnv);
  if (!ephemeralEnv) {
    return result;
  }
  for (const [key, value] of Object.entries(ephemeralEnv)) {
    if (isAllowedEphemeralEnvKey(key) && typeof value === 'string' && value.length > 0) {
      result[key] = value;
    }
  }
  return result;
}

export interface RunnerMcpLease {
  readonly leaseId: string;
  readonly ephemeralEnv: Record<string, string>;
  readonly expiresAt: number;
  readonly revoke: () => Promise<void>;
}

/**
 * Acquire a host-governed ephemeral runner lease via `ctx.platform.mcp`.
 * Never reads `GATEWAY_INTERNAL_SECRET` or calls Gateway internal routes directly.
 */
export async function acquireHostRunnerMcpLease(options: {
  readonly mcp: IMcpClient | undefined;
  readonly runId: string;
  readonly backendId: ExternalRunnerId;
  readonly executionScope: 'all' | 'dev' | 'read-only';
  readonly runnerTimeoutMs?: number;
  readonly onRevokeError?: (err: unknown) => void;
}): Promise<RunnerMcpLease | null> {
  if (!options.mcp?.acquireRunnerLease) {
    return null;
  }
  const receipt = await options.mcp.acquireRunnerLease({
    runId: options.runId,
    backendId: options.backendId,
    executionScope: options.executionScope,
    ttlMs: computeRunnerLeaseTtlMs(options.runnerTimeoutMs),
  });
  if (receipt === null || receipt === undefined) {
    return null;
  }
  if (
    typeof receipt.leaseId !== 'string'
    || receipt.leaseId.trim().length === 0
    || typeof receipt.token !== 'string'
    || !RUNNER_LEASE_TOKEN_RE.test(receipt.token)
    || typeof receipt.expiresAt !== 'number'
    || !Number.isFinite(receipt.expiresAt)
    || receipt.expiresAt <= Date.now()
    || typeof receipt.envVarName !== 'string'
    || !isAllowedEphemeralEnvKey(receipt.envVarName)
    || (receipt.isolatedEnvVarName !== undefined
      && (typeof receipt.isolatedEnvVarName !== 'string' || !isAllowedEphemeralEnvKey(receipt.isolatedEnvVarName)))
  ) {
    throw new Error('Runner lease broker returned a malformed receipt.');
  }
  const ephemeralEnv = buildLeaseEphemeralEnv(receipt);
  if (!ephemeralEnv) {
    throw new Error('Runner lease broker returned a malformed receipt.');
  }

  let revoked = false;
  const mcp = options.mcp;
  const leaseId = receipt.leaseId;
  const runId = options.runId;

  return {
    leaseId,
    ephemeralEnv,
    expiresAt: receipt.expiresAt,
    async revoke(): Promise<void> {
      if (revoked || !mcp.revokeRunnerLease) {
        return;
      }
      try {
        await mcp.revokeRunnerLease(leaseId, { runId });
        revoked = true;
      } catch (err) {
        options.onRevokeError?.(err);
      }
    },
  };
}
