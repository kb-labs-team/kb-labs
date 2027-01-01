import { describe, expect, it } from 'vitest';
import { runBoundedCliProbe, sanitizeProbeMessage } from './probe.js';

describe('backends/probe', () => {
  it('redacts tokens and secret assignments in probe messages', () => {
    const raw = 'auth failed: Bearer super-secret-token api_key=abc123456 kbl_pat_xyz789';
    const clean = sanitizeProbeMessage(raw);
    expect(clean).not.toContain('super-secret-token');
    expect(clean).not.toContain('abc123456');
    expect(clean).not.toContain('kbl_pat_xyz789');
    expect(clean).toContain('[REDACTED]');
  });

  it('captures stdout/stderr and caps output length', async () => {
    const res = await runBoundedCliProbe(
      process.execPath,
      ['-e', 'process.stdout.write("A".repeat(200)); process.stderr.write("err");'],
      2_000,
      { maxOutputBytes: 64 },
    );
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.truncated).toBe(true);
    expect(res.stdout.length).toBe(64);
    expect(res.stderr).toBe('err');
  });

  it('terminates hung subprocesses within the bounded deadline', async () => {
    const start = Date.now();
    const res = await runBoundedCliProbe(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000);'],
      300,
    );
    const elapsed = Date.now() - start;
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBeNull();
    expect(elapsed).toBeLessThan(2_000);
  });

  it('reports spawnError when executable does not exist', async () => {
    const res = await runBoundedCliProbe('/nonexistent/kb-missing-binary', ['--version'], 1_000);
    expect(res.exitCode).toBeNull();
    expect(res.timedOut).toBe(false);
    expect(res.spawnError).toBeTruthy();
  });
});
