import { describe, expect, it } from 'vitest';
import {
  computeRunnerPolicyRevision,
  resolveRunnerAccess,
  resolveRunnerExecutionBoundary,
} from './policy.js';

describe('backends/policy', () => {
  it('resolves execution boundary from securedMode', () => {
    expect(resolveRunnerExecutionBoundary(false)).toEqual({ kind: 'local-host' });
    expect(resolveRunnerExecutionBoundary(true)).toEqual({ kind: 'disabled' });
  });

  it('always allows native runner regardless of mode or policy', () => {
    const decision = resolveRunnerAccess({
      backendId: 'native',
      operation: 'run',
      securedMode: true,
      config: { policy: { mode: 'disabled' } },
    });
    expect(decision.allowed).toBe(true);
    expect(decision.policyRevision).toBe(1);
  });

  it('fails closed for external CLI runners in secured mode', () => {
    const decision = resolveRunnerAccess({
      backendId: 'agy',
      operation: 'run',
      securedMode: true,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('KB_AUTH_FORBIDDEN');
  });

  it('enforces unimplemented, enabled:false, disabled policy, and allowlist', () => {
    expect(resolveRunnerAccess({
      backendId: 'gemini',
      operation: 'verify',
      securedMode: false,
    })).toMatchObject({ allowed: false, code: 'KB_BACKEND_UNAVAILABLE' });

    expect(resolveRunnerAccess({
      backendId: 'agy',
      operation: 'run',
      securedMode: false,
      config: { agy: { enabled: false } },
    })).toMatchObject({ allowed: false, code: 'KB_BACKEND_DISABLED' });

    expect(resolveRunnerAccess({
      backendId: 'codex',
      operation: 'limits',
      securedMode: false,
      config: { policy: { mode: 'disabled' } },
    })).toMatchObject({ allowed: false, code: 'KB_AUTH_FORBIDDEN' });

    expect(resolveRunnerAccess({
      backendId: 'codex',
      operation: 'run',
      securedMode: false,
      config: { policy: { mode: 'allowlist', allowedRunners: ['agy'] } },
    })).toMatchObject({ allowed: false, code: 'KB_AUTH_FORBIDDEN' });

    expect(resolveRunnerAccess({
      backendId: 'agy',
      operation: 'run',
      securedMode: false,
      config: { policy: { mode: 'allowlist', allowedRunners: ['agy'] } },
    })).toMatchObject({ allowed: true });
  });

  it('changes deterministic policyRevision when entry config or policy changes', () => {
    const r1 = computeRunnerPolicyRevision(undefined, 'agy');
    const r2 = computeRunnerPolicyRevision(undefined, 'agy');
    const r3 = computeRunnerPolicyRevision({ agy: { enabled: false } }, 'agy');
    const r4 = computeRunnerPolicyRevision({ policy: { mode: 'allowlist', allowedRunners: ['agy'] } }, 'agy');
    expect(r1).toBeGreaterThan(0);
    expect(r1).toBe(r2);
    expect(r3).not.toBe(r1);
    expect(r4).not.toBe(r1);
  });
});
