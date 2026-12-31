/**
 * Explicit local-only CLI backend verification (`S-492.3`, `S-492.6`, `S-492.9`).
 *
 * Security invariants:
 * - Never executes in `securedMode` (`403 KB_AUTH_FORBIDDEN`).
 * - Never reads or stores third-party OAuth tokens.
 * - Uses positive env allowlist (`buildCliAllowedEnv`) and kills the process
 *   group cleanly on the bounded `10s` timeout.
 * - Deduplicates concurrent in-flight verification requests per backend ID so
 *   rapid double-clicks share one probe instead of spawning duplicate processes.
 */

import { spawn } from 'node:child_process';
import { findExecutableOnPath } from './base-cli-runner.js';
import { buildCliAllowedEnv } from './env-allowlist.js';
import { getBackendCapabilities } from './registry.js';
import type { AgentBackendId, AgentsBackendsConfig } from './types.js';

export const BACKEND_VERIFY_TIMEOUT_MS = 10_000;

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
}

const LOGIN_COMMANDS: Partial<Record<AgentBackendId, string>> = {
  codex: 'codex login',
  claude: 'claude login',
};

const inflightVerifications = new Map<string, Promise<BackendVerifyResult>>();

function loginHintPattern(text: string): boolean {
  return /not logged in|login required|unauthenticated|sign in|authenticate|missing auth|please run.*login|401|unauthorized|needs.?login/i.test(text);
}

function sanitizeMessage(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/(sk-[A-Za-z0-9_-]{8,}|kbl_(?:pat|app)_[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]{16,}|xox[bpas]-[A-Za-z0-9-]{10,}|Bearer\s+\S+)/gi, '[REDACTED]')
    .replace(/\b(api[_-]?key|token|secret|password)\s*([:=])\s*['"]?[^\s'"]+['"]?/gi, '$1$2[REDACTED]')
    .trim()
    .slice(0, 240);
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) { return; }
  try {
    process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* already exited */ }
  }
}

function runProbe(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError?: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    let child;
    try {
      child = spawn(executable, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildCliAllowedEnv(),
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let hardDeadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
      if (hardDeadlineTimer) { clearTimeout(hardDeadlineTimer); hardDeadlineTimer = undefined; }
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ exitCode, stdout, stderr, timedOut, ...(spawnError ? { spawnError } : {}) });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGTERM');
      forceTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), 1000);
      forceTimer.unref();
      hardDeadlineTimer = setTimeout(() => finish(null), 1100);
      hardDeadlineTimer.unref();
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 8192) { stdout += chunk.toString('utf8'); }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 8192) { stderr += chunk.toString('utf8'); }
    });
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code));
  });
}

function probeArgsForBackend(backendId: AgentBackendId): string[] {
  if (backendId === 'codex') {
    return ['login', 'status'];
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

  if (!caps.implemented) {
    return {
      backendId,
      status: 'unavailable',
      checkedAt,
      code: 'KB_BACKEND_UNAVAILABLE',
      hint: `${caps.label} is not yet implemented.`,
    };
  }

  const entry = config?.[backendId as keyof AgentsBackendsConfig];
  const cfg = typeof entry === 'object' ? entry : undefined;
  if (cfg?.enabled === false) {
    return {
      backendId,
      status: 'unavailable',
      checkedAt,
      code: 'KB_BACKEND_DISABLED',
      hint: `${caps.label} is disabled in project configuration.`,
    };
  }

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

  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? BACKEND_VERIFY_TIMEOUT_MS, 250), BACKEND_VERIFY_TIMEOUT_MS);
  const dedupeKey = `${backendId}:${executable}`;
  const existing = inflightVerifications.get(dedupeKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<BackendVerifyResult> => {
    const probe = await runProbe(executable, probeArgsForBackend(backendId), timeoutMs);
    const now = new Date().toISOString();
    const combined = sanitizeMessage([probe.stdout, probe.stderr].filter(Boolean).join('\n'));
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
        message: sanitizeMessage(probe.spawnError),
        hint: 'Ensure the executable has run permissions and retry.',
      };
    }

    if (probe.exitCode === 0) {
      // Allow deterministic mock binaries or `codex login status` to report `needs_login` cleanly.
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
