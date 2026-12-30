import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import overviewShowCommand from '../../src/cli/commands/overview-show.js';
import { QUALITY_ERROR_CODES, type OverviewResponse } from '../../src/contracts/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.2 — CLI `kb quality overview show`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('evaluates `--window 7d|30d|90d` trends deterministically and separates `--json` from human `ctx.ui.sideBox` output', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const sixtyDaysAgo = new Date(Date.now() - 60 * 86_400 * 1000).toISOString();
    const twentyDaysAgo = new Date(Date.now() - 20 * 86_400 * 1000).toISOString();

    await ws.writeRawFile('src/service.ts', makeTsCodeLines(10, 'export const s_'));
    await ws.writeRawFile('src/service.test.ts', makeTsCodeLines(5, 'export const t_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: commit 60d ago'], {
      GIT_AUTHOR_DATE: sixtyDaysAgo,
      GIT_COMMITTER_DATE: sixtyDaysAgo,
    });

    await ws.writeRawFile('src/service.ts', makeTsCodeLines(16, 'export const s_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: commit 20d ago'], {
      GIT_AUTHOR_DATE: twentyDaysAgo,
      GIT_COMMITTER_DATE: twentyDaysAgo,
    });

    await ws.writeRawFile('src/service.ts', makeTsCodeLines(20, 'export const s_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: recent commit']);

    const ov7d = (await overviewShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { window: '7d', json: true } }),
    )) as OverviewResponse;
    expect(ov7d.meta.window).toBe('7d');
    expect(ov7d.meta.availableCommitsInWindow).toBe(1);
    expect(ov7d.metrics).toMatchObject({
      prodLines: 20,
      testLines: 5,
      testToProdRatio: 0.25,
      prodLinesDelta: 4,
    });
    expect(ws.cliCtx.ui.sideBox).not.toHaveBeenCalled();

    const ov30d = (await overviewShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { window: '30d', json: true } }),
    )) as OverviewResponse;
    expect(ov30d.meta.window).toBe('30d');
    expect(ov30d.meta.availableCommitsInWindow).toBe(2);
    expect(ov30d.trends).toHaveLength(2);
    expect(ov30d.metrics.prodLinesDelta).toBe(10);

    const ov90dHuman = (await overviewShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { window: '90d' } }),
    )) as OverviewResponse;
    expect(ov90dHuman.meta.window).toBe('90d');
    expect(ov90dHuman.meta.availableCommitsInWindow).toBe(3);
    expect(ov90dHuman.trends).toHaveLength(3);
    expect(vi.mocked(ws.cliCtx.ui.sideBox)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ws.cliCtx.ui.sideBox).mock.calls[0]?.[0]).toMatchObject({
      title: 'Quality Overview (90d)',
    });
  });

  // case: S-475.2
  it('rejects invalid `--window` with `KB_RUNTIME_INPUT_INVALID` and supports non-Git directory fallback', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const badWin = (await overviewShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { window: '14d', json: true } }),
    )) as CommandFailure;
    expect(badWin.ok).toBe(false);
    expect(badWin.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);

    const nonGitWs = await createTempQualityWorkspace({ initGit: false });
    workspaces.push(nonGitWs);
    await nonGitWs.writeRawFile('src/worker.go', 'package main\nfunc run() {}\n');

    const nonGitOv = (await overviewShowCommand.execute(
      nonGitWs.cliCtx,
      mockCLIInput({ flags: { window: '30d', json: true } }),
    )) as OverviewResponse;
    expect(nonGitOv.meta.isGitRepo).toBe(false);
    expect(nonGitOv.trends).toEqual([]);
    expect(nonGitOv.metrics.prodLines).toBe(2);
    expect(nonGitOv.metrics.prodLinesDelta).toBeNull();
  });
});
