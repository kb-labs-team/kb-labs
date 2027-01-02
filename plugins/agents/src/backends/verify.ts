/**
 * Explicit local-only CLI backend verification (`S-492.3`, `S-492.6`, `S-492.9`, `S-492.13`).
 *
 * Security invariants:
 * - Never executes in `securedMode` (`403 KB_AUTH_FORBIDDEN`).
 * - Never reads or stores third-party OAuth tokens.
 * - Uses shared `runBoundedCliProbe()` with a single total deadline budget (`<= 10s`).
 * - Deduplicates concurrent in-flight verification requests per backend ID + executable.
 */

import { findExecutableOnPath } from './base-cli-runner.js';
import { parseAgyModelsOutput, storeCachedAgyModels } from './agy-cli-runner.js';
import { computeRunnerPolicyRevision, resolveRunnerAccess } from './policy.js';
import { runBoundedCliProbe, sanitizeProbeMessage } from './probe.js';
import { getBackendCapabilities } from './registry.js';
import { getCliBackendEntry, type AgentBackendId, type AgentsBackendsConfig, type BackendModelOption } from './types.js';

export const BACKEND_VERIFY_TIMEOUT_MS = 10_000;
export const AGY_VERIFY_TIMEOUT_MS = 20_000;
export const BACKEND_VERIFY_CACHE_TTL_MS = 30 * 60_000;

export function buildVerifyCacheKey(
  backendId: AgentBackendId,
  scopeKey: string,
  policyRevision: number,
): string {
  return `agent:backend-verify:${backendId}:${scopeKey}:${policyRevision}`;
}

export type BackendVerifyStatus = 'ready' | 'needs_login' | 'unavailable' | 'error';

export interface BackendVerifyResult {
  readonly backendId: AgentBackendId;
  readonly status: BackendVerifyStatus;
  readonly checkedAt: string;
  readonly version?: string;
  readonly loginCommand?: string;
  readonly code?: string;
  readonly hint?: string;
  readonly message?: string;
  /** Returned directly on explicit verify so Studio does not rely on hitting the same worker cache. */
  readonly models?: readonly BackendModelOption[];
}

const LOGIN_COMMANDS: Partial<Record<AgentBackendId, string>> = {
  codex: 'codex login',
  agy: 'agy login',
  claude: 'claude login',
};

const inflightVerifications = new Map<string, Promise<BackendVerifyResult>>();

function loginHintPattern(text: string): boolean {
  return /not logged in|login required|unauthenticated|sign in|authenticate|missing auth|please run.*login|401|unauthorized|needs.?login/i.test(text);
}

function probeArgsForBackend(backendId: AgentBackendId): string[] {
  if (backendId === 'codex') {
    return ['login', 'status'];
  }
  if (backendId === 'agy') {
    return ['models'];
  }
  if (backendId === 'claude') {
    return ['--version'];
  }
  return ['--version'];
}

export async function verifyCliBackend(options: {
  backendId: AgentBackendId;
  config?: AgentsBackendsConfig;
  timeoutMs?: number;
  securedMode?: boolean;
}): Promise<BackendVerifyResult> {
  const { backendId, config } = options;
  const checkedAt = new Date().toISOString();
  const caps = getBackendCapabilities(backendId);

  if (backendId === 'native') {
    return {
      backendId,
      status: 'ready',
      checkedAt,
      hint: 'KB Labs Native runner is built in and ready when an LLM provider is configured.',
    };
  }

  const access = resolveRunnerAccess({
    backendId,
    operation: 'verify',
    securedMode: options.securedMode ?? false,
    config,
  });
  if (!access.allowed) {
    return {
      backendId,
      status: 'unavailable',
      checkedAt,
      code: access.code ?? 'KB_BACKEND_UNAVAILABLE',
      hint: access.reason ?? `${caps.label} is unavailable.`,
    };
  }

  const cfg = getCliBackendEntry(config, backendId);
  const binaryName = cfg?.binaryPath ?? backendId;
  const executable = findExecutableOnPath(binaryName);
  if (!executable) {
    return {
      backendId,
      status: 'unavailable',
      checkedAt,
      code: 'KB_BACKEND_BINARY_MISSING',
      loginCommand: LOGIN_COMMANDS[backendId],
      hint: `${caps.label} binary "${binaryName}" was not found on PATH.`,
    };
  }

  const maxTimeout = backendId === 'agy' ? AGY_VERIFY_TIMEOUT_MS : BACKEND_VERIFY_TIMEOUT_MS;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? maxTimeout, 250), maxTimeout);
  const policyRevision = computeRunnerPolicyRevision(config, backendId);
  const dedupeKey = `${backendId}:${executable}:${policyRevision}`;
  const existing = inflightVerifications.get(dedupeKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<BackendVerifyResult> => {
    const probe = await runBoundedCliProbe(executable, probeArgsForBackend(backendId), timeoutMs);
    const now = new Date().toISOString();
    const combined = sanitizeProbeMessage([probe.stdout, probe.stderr].filter(Boolean).join('\n'));
    const loginCommand = LOGIN_COMMANDS[backendId];

    if (probe.timedOut) {
      return {
        backendId,
        status: 'error',
        checkedAt: now,
        code: 'KB_BACKEND_VERIFY_TIMEOUT',
        message: `${caps.label} verification timed out after ${Math.round(timeoutMs / 1000)}s.`,
        hint: 'Check that the CLI responds quickly in your terminal, then click Check again.',
      };
    }

    if (probe.spawnError) {
      return {
        backendId,
        status: 'error',
        checkedAt: now,
        code: 'KB_BACKEND_VERIFY_FAILED',
        message: sanitizeProbeMessage(probe.spawnError),
        hint: 'Ensure the executable has run permissions and retry.',
      };
    }

    if (probe.exitCode === 0) {
      if (loginHintPattern(combined)) {
        return {
          backendId,
          status: 'needs_login',
          checkedAt: now,
          code: 'KB_BACKEND_NEEDS_LOGIN',
          ...(loginCommand ? { loginCommand } : {}),
          message: combined || `${caps.label} requires login.`,
          hint: loginCommand ? `Run \`${loginCommand}\` in your terminal, then check again.` : 'Authenticate the CLI and check again.',
        };
      }

      if (backendId === 'agy') {
        const models = parseAgyModelsOutput(probe.stdout);
        if (models.length === 0) {
          return {
            backendId,
            status: 'error',
            checkedAt: now,
            code: 'KB_BACKEND_VERIFY_FAILED',
            message: 'Antigravity CLI did not return a valid model catalog.',
            hint: 'Run `agy login` or check `agy models` in your terminal, then click Check again.',
          };
        }
        storeCachedAgyModels(executable, policyRevision, models);
        return {
          backendId,
          status: 'ready',
          checkedAt: now,
          message: `${caps.label} is ready (${models.length} models).`,
          models,
        };
      }

      const versionMatch = /\b\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?\b/.exec(combined);
      return {
        backendId,
        status: 'ready',
        checkedAt: now,
        ...(versionMatch ? { version: versionMatch[0] } : {}),
        message: combined || `${caps.label} is ready.`,
      };
    }

    if (loginHintPattern(combined)) {
      return {
        backendId,
        status: 'needs_login',
        checkedAt: now,
        code: 'KB_BACKEND_NEEDS_LOGIN',
        ...(loginCommand ? { loginCommand } : {}),
        message: combined || `${caps.label} requires login.`,
        hint: loginCommand ? `Run \`${loginCommand}\` in your terminal, then check again.` : 'Authenticate the CLI and check again.',
      };
    }

    return {
      backendId,
      status: 'error',
      checkedAt: now,
      code: 'KB_BACKEND_VERIFY_FAILED',
      message: combined || `${caps.label} exited with code ${probe.exitCode}.`,
      hint: loginCommand ? `Verify your CLI installation or run \`${loginCommand}\`, then check again.` : 'Verify your CLI installation and check again.',
    };
  })().finally(() => {
    inflightVerifications.delete(dedupeKey);
  });

  inflightVerifications.set(dedupeKey, promise);
  return promise;
}
