import { describe, expect, it, vi } from 'vitest';
import { DevkitAdapter } from '../../src/core/devkit/devkit-adapter.js';

function adapterWithEnvelopeOk(ok: boolean) {
  const exec = vi.fn().mockResolvedValue({
    code: ok ? 0 : 1,
    stdout: JSON.stringify({
      ok,
      data: {
        elapsed: '1s',
        results: [{ Package: '@kb-labs/qa', Task: 'test', OK: true, Cached: false }],
        summary: { scheduled: 1, passed: 1, failed: 0, cached: 0 },
      },
    }),
    stderr: '',
  });
  return new DevkitAdapter({
    binaryPath: '/workspace/tools/kb-devkit',
    cwd: '/workspace',
    shell: { exec } as never,
  });
}

describe('DevkitAdapter current JSON envelope', () => {
  // case: S-326.2
  it('preserves the top-level success flag alongside the current summary', async () => {
    const adapter = adapterWithEnvelopeOk(true);

    await expect(adapter.run(['test'], '@kb-labs/qa')).resolves.toMatchObject({
      ok: true,
      summary: { scheduled: 1 },
    });
  });

  // case: S-326.2
  it('preserves the top-level failure flag alongside the current summary', async () => {
    const adapter = adapterWithEnvelopeOk(false);

    await expect(adapter.run(['test'], '@kb-labs/qa')).resolves.toMatchObject({
      ok: false,
      summary: { scheduled: 1 },
    });
  });

  // case: S-326.2
  it('does not accept a positive scheduled count with no result rows', async () => {
    const exec = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ ok: true, data: {
        elapsed: '1s', results: [], summary: { scheduled: 1, passed: 1, failed: 0, cached: 0 },
      } }),
      stderr: '',
    });
    const adapter = new DevkitAdapter({
      binaryPath: '/workspace/tools/kb-devkit', cwd: '/workspace', shell: { exec } as never,
    });

    await expect(adapter.run(['test'], '@kb-labs/qa')).rejects.toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID',
    });
  });

  // case: S-326.3
  it('rejects a successful empty run with actionable input guidance', async () => {
    const exec = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ ok: true, data: {
        elapsed: '0s', results: [], summary: { scheduled: 0, passed: 0, failed: 0, cached: 0 },
      } }),
      stderr: '',
    });
    const adapter = new DevkitAdapter({ binaryPath: '/workspace/tools/kb-devkit', cwd: '/workspace', shell: { exec } as never });

    await expect(adapter.run(['test'])).rejects.toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID',
      message: expect.stringMatching(/no test task results/i),
    });
  });

  // case: S-330.3
  it('rejects a scoped run when selected packages have no scheduled task results', async () => {
    const exec = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ ok: true, data: {
        elapsed: '0s', results: [], summary: { scheduled: 0, passed: 0, failed: 0, cached: 0 },
      } }),
      stderr: '',
    });
    const adapter = new DevkitAdapter({ binaryPath: '/workspace/tools/kb-devkit', cwd: '/workspace', shell: { exec } as never });

    await expect(adapter.run(['test'], '@kb-labs/qa')).rejects.toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID', message: expect.stringContaining('@kb-labs/qa'),
    });
  });

  // case: S-326.2
  it('preserves the original DevKit error when a failure envelope has no task data', async () => {
    const exec = vi.fn().mockResolvedValue({
      code: 1,
      stdout: JSON.stringify({ ok: false, error: {
        code: 'KB_DEVKIT_TASK_GRAPH_CYCLE', message: 'task graph cycle', hint: 'Fix the task graph.',
      } }),
      stderr: '',
    });
    const adapter = new DevkitAdapter({ binaryPath: '/workspace/tools/kb-devkit', cwd: '/workspace', shell: { exec } as never });

    await expect(adapter.run(['test'])).rejects.toMatchObject({
      code: 'KB_DEVKIT_TASK_GRAPH_CYCLE', message: 'task graph cycle', hint: 'Fix the task graph.',
    });
  });
});
