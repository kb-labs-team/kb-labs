/**
 * @module @kb-labs/core-project-registry/residency-policy
 *
 * Project execution residency locks, strict allowlisted cloud metadata sync
 * validation, and explicit outage confirmation decisions (S-425.1, S-425.2).
 */

import type { ProjectExecutionResidency, ProjectRecord } from '@kb-labs/core-contracts';
import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform';

export const PROJECT_EXECUTION_RESIDENCIES: readonly ProjectExecutionResidency[] = [
  'local-only',
  'prefer-local',
  'prefer-cloud',
];

export const CLOUD_UNREACHABLE_LOCAL_FALLBACK_PROMPT = 'Cloud unreachable — run locally?' as const;

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const ALLOWED_PLUGIN_SEGMENT = '[A-Za-z0-9][A-Za-z0-9._-]{0,63}';
const ALLOWED_SYNC_PATH_PATTERNS: readonly RegExp[] = [
  /^project\.json$/,
  /^package\.json$/,
  new RegExp(`^manifests/(?:@${ALLOWED_PLUGIN_SEGMENT}/)?${ALLOWED_PLUGIN_SEGMENT}/manifest\\.json$`),
  new RegExp(`^plugins/(?:@${ALLOWED_PLUGIN_SEGMENT}/)?${ALLOWED_PLUGIN_SEGMENT}/dist/manifest\\.json$`),
];

const DENIED_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\.|$)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /^id_rsa/i,
];

/** Returns true when `value` is a supported `ProjectExecutionResidency`. */
export function isProjectExecutionResidency(value: unknown): value is ProjectExecutionResidency {
  return typeof value === 'string' && PROJECT_EXECUTION_RESIDENCIES.includes(value as ProjectExecutionResidency);
}

/**
 * Strict allowlist for cloud metadata sync. Only normalized POSIX relative
 * project descriptor and plugin manifest catalog paths are permitted; `.kb/**`
 * (including `.kb/kb.config.local.jsonc`), secrets, traversal, backslashes,
 * null bytes, and absolute paths are denied fail-closed.
 */
export function isAllowedCloudMetadataSyncPath(relativePath: string): boolean {
  if (relativePath.length === 0 || relativePath.trim() !== relativePath) {
    return false;
  }
  if (relativePath.includes('\0') || relativePath.includes('\\')) {
    return false;
  }
  if (relativePath.startsWith('/') || WINDOWS_DRIVE_PREFIX.test(relativePath)) {
    return false;
  }
  if (relativePath.endsWith('/') || relativePath.includes('//')) {
    return false;
  }

  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return false;
    }
    const lower = segment.toLowerCase();
    if (lower === '.kb' || lower === '.git') {
      return false;
    }
    if (DENIED_BASENAME_PATTERNS.some((pattern) => pattern.test(segment))) {
      return false;
    }
  }

  return ALLOWED_SYNC_PATH_PATTERNS.some((pattern) => pattern.test(relativePath));
}

/**
 * Blocks cloud registration, metadata sync, and telemetry locally before
 * network egress when a project is locked to `local-only`.
 */
export function assertCloudSyncAllowed(
  project: Pick<ProjectRecord, 'id' | 'name' | 'executionResidency'>,
): void {
  if (project.executionResidency === 'local-only') {
    throw new ErrorEnvelopeError(
      createErrorEnvelope('KB_CONFIG_CONFLICT', {
        message: `Project "${project.name}" (${project.id}) is locked to local-only execution; cloud registration, sync, and telemetry are blocked.`,
      }),
    );
  }
}

export type ExecutionTargetDecision =
  | { action: 'run-local' | 'run-cloud' }
  | { action: 'confirm-local-fallback'; prompt: typeof CLOUD_UNREACHABLE_LOCAL_FALLBACK_PROMPT };

/**
 * Resolves where a task should execute for a project's residency policy.
 * `prefer-cloud` never silently falls back to local when the cloud is unreachable.
 */
export function resolveExecutionTargetDecision(input: {
  residency?: ProjectExecutionResidency;
  cloudReachable: boolean;
  localFallbackConfirmed?: boolean;
}): ExecutionTargetDecision {
  const residency = input.residency ?? 'prefer-local';
  if (residency === 'local-only' || residency === 'prefer-local') {
    return { action: 'run-local' };
  }
  if (input.cloudReachable) {
    return { action: 'run-cloud' };
  }
  if (input.localFallbackConfirmed === true) {
    return { action: 'run-local' };
  }
  return {
    action: 'confirm-local-fallback',
    prompt: CLOUD_UNREACHABLE_LOCAL_FALLBACK_PROMPT,
  };
}
