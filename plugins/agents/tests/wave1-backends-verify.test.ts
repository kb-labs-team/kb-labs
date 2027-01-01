// Wave 1 unit tests: local CLI backend verification, timeout, dedupe, secured fail-closed, workspace-context redaction.
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyCliBackend } from '../src/backends/verify.js';
import { getBackendCapabilities, listAvailableBackends } from '../src/backends/registry.js';
import { CodexCliRunner } from '../src/backends/codex-cli-runner.js';

const tempDirs: string[] = [];

function makeMockBin(name: string, script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-mock-cli-'));
  tempDirs.push(dir);
  const fullPath = join(dir, name);
  writeFileSync(fullPath, `#!/bin/sh\n${script}\n`, 'utf8');
  chmodSync(fullPath, 0o755);
  return fullPath;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('passive backend discovery', () => {
  // case: S-492.6
  it('returns only native in secured mode without probing PATH', () => {
    const mock = makeMockBin('codex', 'echo "codex 1.2.3"');
    const result = listAvailableBackends({
      securedMode: true,
      config: { codex: { binaryPath: mock, enabled: true } },
    });
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('native');
  });

  // case: S-492.1
  it('marks unimplemented stubs unavailable and implemented mock codex available in local mode', () => {
    const mock = makeMockBin('codex', 'exit 1');
    const result = listAvailableBackends({
      securedMode: false,
      config: { codex: { binaryPath: mock, enabled: true } },
    });
    const codex = result.find((b) => b.id === 'codex');
    const gemini = result.find((b) => b.id === 'gemini');
    expect(codex?.available).toBe(true);
    expect(codex?.enabled).toBe(true);
    expect(gemini?.implemented).toBe(false);
    expect(gemini?.available).toBe(false);
  });
});

describe('explicit CLI backend verification', () => {
  // case: S-492.3
  it('reports needs_login with login command when mock requires authentication', async () => {
    const mock = makeMockBin('codex', 'echo "Not logged in. Please run codex login." >&2; exit 1');
    const res = await verifyCliBackend({
      backendId: 'codex',
      config: { codex: { binaryPath: mock } },
    });
    expect(res.status).toBe('needs_login');
    expect(res.loginCommand).toBe('codex login');
    expect(res.code).toBe('KB_BACKEND_NEEDS_LOGIN');
  });

  it('reports ready when mock reports authenticated status', async () => {
    const mock = makeMockBin('codex', 'echo "Logged in using ChatGPT (0.42.1)"');
    const res = await verifyCliBackend({
      backendId: 'codex',
      config: { codex: { binaryPath: mock } },
    });
    expect(res.status).toBe('ready');
    expect(res.version).toBe('0.42.1');
  });

  // case: S-483.8
  it('redacts secrets emitted by a CLI during verification', async () => {
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abc123def456'].join('.');
    const mock = makeMockBin('codex', `echo "error Bearer sk-secret-123456789012 api_key=topsecretval ${fakeJwt}" >&2; exit 2`);
    const res = await verifyCliBackend({
      backendId: 'codex',
      config: { codex: { binaryPath: mock } },
    });
    expect(res.status).toBe('error');
    expect(res.message).not.toContain('sk-secret-123456789012');
    expect(res.message).not.toContain('topsecretval');
    expect(res.message).not.toContain('abc123def456');
    expect(res.message).toContain('[REDACTED]');
  });

  // case: S-492.9
  it('enforces bounded timeout and deduplicates concurrent in-flight verifications', async () => {
    const mock = makeMockBin('codex', 'sleep 2; echo "Logged in"');
    const [first, second] = await Promise.all([
      verifyCliBackend({ backendId: 'codex', config: { codex: { binaryPath: mock } }, timeoutMs: 300 }),
      verifyCliBackend({ backendId: 'codex', config: { codex: { binaryPath: mock } }, timeoutMs: 300 }),
    ]);
    expect(first.code).toBe('KB_BACKEND_VERIFY_TIMEOUT');
    expect(second.code).toBe('KB_BACKEND_VERIFY_TIMEOUT');
    expect(first.checkedAt).toBe(second.checkedAt);
  });

  it('settles on hard deadline even if child ignores SIGTERM', async () => {
    const mock = makeMockBin('codex', 'trap "" TERM; sleep 10');
    const started = Date.now();
    const res = await verifyCliBackend({
      backendId: 'codex',
      config: { codex: { binaryPath: mock } },
      timeoutMs: 250,
    });
    expect(res.code).toBe('KB_BACKEND_VERIFY_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('passes --model and --effort on codex exec and resume and separates native vs external capabilities', () => {
    const nativeCaps = getBackendCapabilities('native');
    const codexCaps = getBackendCapabilities('codex');
    const claudeCaps = getBackendCapabilities('claude');
    expect(nativeCaps.supportsTierRouting).toBe(true);
    expect(nativeCaps.supportsAutoEscalation).toBe(true);
    expect(nativeCaps.supportsCompaction).toBe(true);
    expect(codexCaps.supportsTierRouting).toBe(false);
    expect(codexCaps.supportsAutoEscalation).toBe(false);
    expect(codexCaps.supportsCompaction).toBe(false);
    expect(codexCaps.supportsModelSelection).toBe(true);
    expect(codexCaps.supportsEffortSelection).toBe(true);
    expect(claudeCaps.supportsModelSelection).toBe(true);
    expect(claudeCaps.supportsEffortSelection).toBe(false);

    const runner = new CodexCliRunner({
      sessionId: 's1',
      runId: 'r1',
      tenantId: 'local',
      projectId: 'p1',
      userId: 'u1',
      workspaceId: 'w1',
      workingDir: '/tmp',
      securedMode: false,
      mode: 'plan',
      toolPolicyMode: 'ask',
      accessProfileId: 'read-only',
      policyRevision: 1,
      model: 'gpt-6.3-astra',
      effort: 'high',
    }) as unknown as {
      buildArgs: (opts: { readOnly: boolean; resumeVendorSessionId?: string }) => string[];
    };
    const execArgs = runner.buildArgs({ readOnly: true });
    expect(execArgs).toContain('--model');
    expect(execArgs).toContain('gpt-6.3-astra');
    expect(execArgs).toContain('--effort');
    expect(execArgs).toContain('high');
    const resumeArgs = runner.buildArgs({ readOnly: true, resumeVendorSessionId: 'thr-1' });
    expect(resumeArgs).toContain('resume');
    expect(resumeArgs).toContain('--model');
    expect(resumeArgs).toContain('--effort');
  });

  it('never leaks local model catalogs in secured mode', () => {
    const result = listAvailableBackends({ securedMode: true });
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('native');
    expect(result[0]?.models).toBeUndefined();
  });
});
