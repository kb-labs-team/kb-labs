import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKEND_VERIFY_TIMEOUT_MS, verifyCliBackend } from '../../src/backends/verify.js';

const tempDirs: string[] = [];

function makeMockBin(name: string, script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-verify-unit-'));
  tempDirs.push(dir);
  const fullPath = join(dir, name);
  writeFileSync(fullPath, `#!/bin/sh\n${script}\n`, 'utf8');
  chmodSync(fullPath, 0o755);
  return fullPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('verifyCliBackend', () => {
  it('exports the bounded 10s default timeout', () => {
    expect(BACKEND_VERIFY_TIMEOUT_MS).toBe(10_000);
  });

  it('returns ready immediately for the native backend', async () => {
    const result = await verifyCliBackend({ backendId: 'native' });
    expect(result.backendId).toBe('native');
    expect(result.status).toBe('ready');
    expect(result.checkedAt).toBeTruthy();
  });

  it('returns unavailable for unimplemented backends', async () => {
    const result = await verifyCliBackend({ backendId: 'gemini' });
    expect(result.status).toBe('unavailable');
    expect(result.code).toBe('KB_BACKEND_UNAVAILABLE');
  });

  it('returns unavailable when disabled in project config', async () => {
    const result = await verifyCliBackend({
      backendId: 'codex',
      config: { codex: { enabled: false } },
    });
    expect(result.status).toBe('unavailable');
    expect(result.code).toBe('KB_BACKEND_DISABLED');
  });

  it('returns unavailable when binary is missing on PATH', async () => {
    const result = await verifyCliBackend({
      backendId: 'claude',
      config: { claude: { binaryPath: '/nonexistent/path/to/claude-missing-bin' } },
    });
    expect(result.status).toBe('unavailable');
    expect(result.code).toBe('KB_BACKEND_BINARY_MISSING');
    expect(result.loginCommand).toBe('claude login');
  });

  it('extracts version and reports ready for claude --version', async () => {
    const mock = makeMockBin('claude', 'echo "claude 2.3.4-beta.1"');
    const result = await verifyCliBackend({
      backendId: 'claude',
      config: { claude: { binaryPath: mock } },
    });
    expect(result.status).toBe('ready');
    expect(result.version).toBe('2.3.4-beta.1');
  });

  it('reports needs_login even on exit code 0 when output asks to authenticate', async () => {
    const mock = makeMockBin('codex', 'echo "Not logged in"');
    const result = await verifyCliBackend({
      backendId: 'codex',
      config: { codex: { binaryPath: mock } },
    });
    expect(result.status).toBe('needs_login');
    expect(result.code).toBe('KB_BACKEND_NEEDS_LOGIN');
    expect(result.loginCommand).toBe('codex login');
  });

  it('reports error with redacted secrets on non-zero exit', async () => {
    const fakeToken = ['ghp', '12345678901234567890'].join('_');
    const mock = makeMockBin('codex', `echo "password=supersecret token: ${fakeToken}" >&2; exit 3`);
    const result = await verifyCliBackend({
      backendId: 'codex',
      config: { codex: { binaryPath: mock } },
    });
    expect(result.status).toBe('error');
    expect(result.code).toBe('KB_BACKEND_VERIFY_FAILED');
    expect(result.message).not.toContain('supersecret');
    expect(result.message).not.toContain(fakeToken);
    expect(result.message).toContain('[REDACTED]');
  });

  it('deduplicates concurrent in-flight verification calls and times out cleanly', async () => {
    const mock = makeMockBin('codex', 'sleep 2; echo "Logged in"');
    const [a, b] = await Promise.all([
      verifyCliBackend({ backendId: 'codex', config: { codex: { binaryPath: mock } }, timeoutMs: 250 }),
      verifyCliBackend({ backendId: 'codex', config: { codex: { binaryPath: mock } }, timeoutMs: 250 }),
    ]);
    expect(a.code).toBe('KB_BACKEND_VERIFY_TIMEOUT');
    expect(b.code).toBe('KB_BACKEND_VERIFY_TIMEOUT');
    expect(a.checkedAt).toBe(b.checkedAt);
  });
});
