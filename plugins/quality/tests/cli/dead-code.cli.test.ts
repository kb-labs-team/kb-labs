import { describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { defaultQualityConfig } from '../../src/contracts/index.js';
import deadCodeCmd from '../../src/cli/commands/dead-code.js';
import { withQualityConfig } from '../helpers/temp-workspace.js';

describe('quality:dead-code', () => {
  it('skips knip cleanly when disabled in config', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: '/project' });
    const exec = vi.mocked(ctx.api.shell.exec);

    const result = await withQualityConfig(
      { ...defaultQualityConfig, knip: { enabled: false } },
      () => deadCodeCmd.execute(ctx as never, mockCLIInput({ flags: {} })),
    );

    expect(result).toEqual({});
    expect(exec).not.toHaveBeenCalled();
    expect(captured.success.some((entry) => entry.message.includes('knip is disabled'))).toBe(true);
  });

  it('parses real knip JSON output via shell API for clean and failing reports', async () => {
    await withQualityConfig(
      { ...defaultQualityConfig, knip: { enabled: true } },
      async () => {
        const cleanCtx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
        vi.mocked(cleanCtx.api.shell.exec).mockResolvedValueOnce({ code: 0, ok: true, stdout: '{}', stderr: '' });

        const cleanRes = await deadCodeCmd.execute(cleanCtx as never, mockCLIInput({ flags: { json: true } }));
        expect(cleanRes).toEqual({
          unusedFiles: [],
          unusedExports: [],
          unusedDependencies: [],
          unlistedDependencies: [],
          totalIssues: 0,
        });

        const failCtx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
        vi.mocked(failCtx.api.shell.exec).mockResolvedValueOnce({
          code: 1,
          ok: false,
          stdout: JSON.stringify({
            files: ['src/orphan.ts'],
            exports: [{ file: 'src/index.ts', exports: [{ symbol: 'unusedFn' }] }],
          }),
          stderr: '',
        });

        const failRes = await deadCodeCmd.execute(failCtx as never, mockCLIInput({ flags: { json: true } }));
        expect(failRes).toMatchObject({
          ok: false,
          error: {
            code: 'KB_RUNTIME_COMMAND_FAILED',
            diagnostics: [
              { code: 'KB_QUALITY_UNUSED_FILE', path: '/project/src/orphan.ts' },
              { code: 'KB_QUALITY_UNUSED_EXPORT', path: 'src/index.ts' },
            ],
          },
        });
      },
    );
  });
});
