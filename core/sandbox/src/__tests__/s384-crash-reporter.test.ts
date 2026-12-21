import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const writeHeapSnapshotMock = vi.hoisted(() => vi.fn((filepath?: string) => String(filepath ?? 'heap.heapsnapshot')));

vi.mock('node:v8', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:v8')>();
  return {
    ...actual,
    writeHeapSnapshot: writeHeapSnapshotMock,
  };
});

import {
  CrashReporter,
  getDefaultCrashDir,
  redactCrashEnv,
  redactCrashText,
} from '../diagnostics/crash-reporter.js';
import { CrashReporter as ObservabilityCrashReporter } from '../observability/outputs/crash-reporter.js';

describe('S-384.4 crash reporter directory, permissions, heap gating, and redaction', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalHeapFlag = process.env.KB_ENABLE_HEAP_SNAPSHOT;
  const tempRoots: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-crash-s384-'));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalHeapFlag === undefined) {
      delete process.env.KB_ENABLE_HEAP_SNAPSHOT;
    } else {
      process.env.KB_ENABLE_HEAP_SNAPSHOT = originalHeapFlag;
    }
    vi.restoreAllMocks();
    await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  // case: S-384.4
  it('defaults crash directory to <cwd>/.kb/logs/crashes with 0700 dir and 0600 files', async () => {
    const fakeCwd = await makeTempDir();
    vi.spyOn(process, 'cwd').mockReturnValue(fakeCwd);
    const expectedDir = path.join(fakeCwd, '.kb', 'logs', 'crashes');

    expect(getDefaultCrashDir()).toBe(expectedDir);

    const reporter = new CrashReporter({ generateHeapSnapshot: false });
    const report = await reporter.generateReport(new Error('boom'));
    const savedPath = await reporter.saveReport(report);

    expect(path.dirname(savedPath)).toBe(expectedDir);
    const dirStat = await fs.stat(expectedDir);
    const fileStat = await fs.stat(savedPath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
  });

  // case: S-384.4
  it('never falls back to /tmp when crash directory write fails', async () => {
    const tempRoot = await makeTempDir();
    const blockingFile = path.join(tempRoot, 'not-a-dir');
    await fs.writeFile(blockingFile, 'x', 'utf-8');
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const reporter = new CrashReporter({
      crashDir: path.join(blockingFile, 'nested'),
      generateHeapSnapshot: false,
    });
    const report = await reporter.generateReport(new Error('boom'));
    const result = await reporter.saveReport(report);

    expect(result).toBe('<failed>');
    expect(stderrSpy).toHaveBeenCalled();
  });

  // case: S-384.4
  it('disables automatic heap snapshots in production unless KB_ENABLE_HEAP_SNAPSHOT=true', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.KB_ENABLE_HEAP_SNAPSHOT;

    const crashDir = await makeTempDir();
    const disabledReporter = new CrashReporter({ crashDir });
    await expect(disabledReporter.generateHeapSnapshot()).resolves.toBeNull();

    process.env.KB_ENABLE_HEAP_SNAPSHOT = 'true';
    writeHeapSnapshotMock.mockClear();
    const enabledReporter = new CrashReporter({ crashDir });
    const snapshotPath = await enabledReporter.generateHeapSnapshot();
    expect(writeHeapSnapshotMock).toHaveBeenCalledTimes(1);
    expect(snapshotPath).toContain('crash-heap-');
  });

  // case: S-384.4
  it('redacts secret env keys and token/JWT/Bearer/PEM values in crash diagnostics', async () => {
    const kblPat = 'kbl_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
    const kbrt = 'kbrt_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----';

    const redactedEnv = redactCrashEnv({
      PATH: '/usr/bin',
      GATEWAY_INTERNAL_SECRET: 's1',
      API_TOKEN: 's2',
      SIGNING_KEY: 's3',
      DB_PASSWORD: 's4',
      AWS_CREDENTIAL: 's5',
      DATABASE_DSN: 'postgres://user:pass@host/db',
      SESSION_COOKIE: 'sid=123',
      AUTH_HEADER: `Bearer ${kblPat}`,
      NOTE: `pat=${kblPat} rt=${kbrt} jwt=${jwt}`,
    });

    expect(redactedEnv.PATH).toBe('/usr/bin');
    expect(redactedEnv.GATEWAY_INTERNAL_SECRET).toBe('[REDACTED]');
    expect(redactedEnv.API_TOKEN).toBe('[REDACTED]');
    expect(redactedEnv.SIGNING_KEY).toBe('[REDACTED]');
    expect(redactedEnv.DB_PASSWORD).toBe('[REDACTED]');
    expect(redactedEnv.AWS_CREDENTIAL).toBe('[REDACTED]');
    expect(redactedEnv.DATABASE_DSN).toBe('[REDACTED]');
    expect(redactedEnv.SESSION_COOKIE).toBe('[REDACTED]');
    expect(redactedEnv.AUTH_HEADER).toBe('[REDACTED]');
    expect(redactedEnv.NOTE).not.toContain(kblPat);
    expect(redactedEnv.NOTE).not.toContain(kbrt);
    expect(redactedEnv.NOTE).not.toContain(jwt);

    const text = redactCrashText(
      `Header: Bearer abcdefghijklmnopqrstuvwx\n` +
      `sk-1234567890abcdefghijklmnop\n` +
      `ghp_1234567890abcdefghijklmnop\n` +
      `AKIAIOSFODNN7EXAMPLE\n${pem}`,
    );
    expect(text).not.toContain('abcdefghijklmnopqrstuvwx');
    expect(text).not.toContain('sk-1234567890abcdefghijklmnop');
    expect(text).not.toContain('ghp_1234567890abcdefghijklmnop');
    expect(text).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(text).not.toContain('MIIBVQIBADANBgkqhkiG9w0BAQEFAASC');

    const crashDir = await makeTempDir();
    const reporter = new CrashReporter({ crashDir, generateHeapSnapshot: false });
    const report = await reporter.generateReport(new Error(`failed with ${kblPat} ${jwt}`));
    report.env = { GATEWAY_INTERNAL_SECRET: 'super-secret', SAFE: 'ok' };
    const savedPath = await reporter.saveReport(report);
    const savedContent = await fs.readFile(savedPath, 'utf-8');
    expect(savedContent).not.toContain(kblPat);
    expect(savedContent).not.toContain(jwt);
    expect(savedContent).not.toContain('super-secret');
    expect(savedContent).toContain('"SAFE": "ok"');

    const obsReporter = new ObservabilityCrashReporter();
    const formatted = obsReporter.generate(
      {
        pluginId: 'test',
        pluginVersion: '1.0.0',
        command: `run --token ${kblPat}`,
        errorName: 'Error',
        errorMessage: 'boom',
        errorStack: [`Error: Bearer ${kbrt}`],
        timestamp: Date.now(),
        duration: 1,
        pid: process.pid,
      },
      {},
    );
    expect(formatted).not.toContain(kblPat);
    expect(formatted).not.toContain(kbrt);
  });
});
