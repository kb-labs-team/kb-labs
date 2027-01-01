/**
 * Shared bounded local CLI probe helper (`S-492.9`).
 *
 * Enforces a SINGLE total deadline across execution, SIGTERM grace, and SIGKILL
 * cleanup so hung subprocesses never exceed the requested timeout budget.
 */

import { spawn } from 'node:child_process';
import { buildCliAllowedEnv } from './env-allowlist.js';

export const DEFAULT_PROBE_MAX_OUTPUT_BYTES = 32 * 1024;
const SIGTERM_GRACE_MAX_MS = 800;

export interface CliProbeResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly spawnError?: string;
}

export function sanitizeProbeMessage(text: string): string {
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
    if (process.platform !== 'win32') {
      process.kill(-pid, signal);
    } else {
      process.kill(pid, signal);
    }
  } catch {
    try { process.kill(pid, signal); } catch { /* already exited */ }
  }
}

export function runBoundedCliProbe(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  options?: { maxOutputBytes?: number },
): Promise<CliProbeResult> {
  const budgetMs = Math.max(200, Math.floor(timeoutMs));
  const maxBytes = options?.maxOutputBytes ?? DEFAULT_PROBE_MAX_OUTPUT_BYTES;
  // Reserve SIGTERM grace inside the total deadline budget (`S-492.9`).
  const graceMs = Math.min(SIGTERM_GRACE_MAX_MS, Math.max(80, Math.floor(budgetMs * 0.15)));
  const softDeadlineMs = Math.max(50, budgetMs - graceMs);

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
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
        truncated: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let softTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) { return; }
      settled = true;
      if (softTimer) { clearTimeout(softTimer); softTimer = undefined; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = undefined; }
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        truncated,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    softTimer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGTERM');
      hardTimer = setTimeout(() => {
        killGroup(child.pid, 'SIGKILL');
        finish(null);
      }, graceMs);
      hardTimer.unref?.();
    }, softDeadlineMs);
    softTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length >= maxBytes) {
        truncated = true;
        return;
      }
      const next = chunk.toString('utf8');
      const remaining = maxBytes - stdout.length;
      if (next.length > remaining) {
        stdout += next.slice(0, remaining);
        truncated = true;
      } else {
        stdout += next;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length >= maxBytes) {
        truncated = true;
        return;
      }
      const next = chunk.toString('utf8');
      const remaining = maxBytes - stderr.length;
      if (next.length > remaining) {
        stderr += next.slice(0, remaining);
        truncated = true;
      } else {
        stderr += next;
      }
    });
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code));
  });
}
