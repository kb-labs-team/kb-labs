import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_QUALITY_POLICY } from '../../src/contracts/index.js';
import {
  buildHotspotEntries,
  collectGitTelemetry,
  createExecutionEnv,
  parseGitNumstatLog,
  parseNumstatPathSpec,
  scanWorkspaceFiles,
  type GitTelemetryResult,
  type ScannedWorkspaceFile,
} from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/git-telemetry — numstat rename parsing, reverse-numstat trend spine, and hotspot trends', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('parses brace renames, plain renames, fix subjects, and ignores binary numstat entries', () => {
    expect(parseNumstatPathSpec('packages/{alpha/src/old.ts => beta/src/new.ts}')).toEqual({
      oldPath: 'packages/alpha/src/old.ts',
      newPath: 'packages/beta/src/new.ts',
    });
    expect(parseNumstatPathSpec('legacy/engine.ts => core/runner.ts')).toEqual({
      oldPath: 'legacy/engine.ts',
      newPath: 'core/runner.ts',
    });
    expect(parseNumstatPathSpec('./src/index.ts')).toEqual({
      oldPath: 'src/index.ts',
      newPath: 'src/index.ts',
    });

    const logOutput = [
      'commit:abc123456789|1700000100|fix(core): handle null state',
      '12\t4\tsrc/{old.ts => current.ts}',
      '-\t-\tassets/logo.png',
      'commit:def987654321|1700000000|feat: initial module',
      '20\t0\tsrc/old.ts',
    ].join('\n');

    const commits = parseGitNumstatLog(logOutput);
    expect(commits).toHaveLength(2);
    expect(commits[0]).toMatchObject({ sha: 'abc123456789', isFix: true });
    expect(commits[0]!.files).toEqual([
      { oldPath: 'src/old.ts', newPath: 'src/current.ts', added: 12, deleted: 4 },
    ]);
    expect(commits[1]).toMatchObject({ sha: 'def987654321', isFix: false });
  });

  // case: S-475.2
  it('reconstructs reverse-numstat trend points across Git renames and returns null deltas for non-Git workspaces', async () => {
    const nonGit = await createTempQualityWorkspace({ initGit: false });
    workspaces.push(nonGit);
    const nonGitTelemetry = await collectGitTelemetry(
      await createExecutionEnv(nonGit.ctx),
      false,
      [],
      DEFAULT_QUALITY_POLICY,
      '30d',
    );
    expect(nonGitTelemetry.trends).toEqual([]);
    expect(nonGitTelemetry.deltas.prodLinesDelta).toBeNull();

    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);
    await ws.writeRawFile('src/v1.ts', makeTsCodeLines(10));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: create v1']);
    const sha1 = ws.git(['rev-parse', 'HEAD']).trim();

    ws.git(['mv', 'src/v1.ts', 'src/v2.ts']);
    await ws.writeRawFile('src/v2.ts', makeTsCodeLines(15));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'fix: rename and add 5 lines']);
    const sha2 = ws.git(['rev-parse', 'HEAD']).trim();

    const env = await createExecutionEnv(ws.ctx);
    const scan = await scanWorkspaceFiles(env, DEFAULT_QUALITY_POLICY);
    const telemetry = await collectGitTelemetry(env, true, scan.files, DEFAULT_QUALITY_POLICY, '30d');

    expect(telemetry.trends.map((t) => ({ sha: t.commitSha, prod: t.prodLines }))).toEqual([
      { sha: sha1, prod: 10 },
      { sha: sha2, prod: 15 },
    ]);
    expect(telemetry.churnByFile.get('src/v2.ts')).toMatchObject({ commits: 2, fixCommits: 1, netDelta: 15 });
  });

  // case: S-475.2
  it('classifies steady, rising, and stabilizing hotspot trends from file churn and line budgets', () => {
    const makeFile = (path: string, codeLines: number): ScannedWorkspaceFile => ({
      path,
      language: 'TypeScript',
      role: 'prod',
      zoneId: 'src',
      zoneLabel: 'src',
      size: codeLines * 20,
      mtime: 1,
      codeLines,
      commentLines: 0,
      blankLines: 0,
      maxIndent: 2,
      p95Indent: 2,
      deepLinesCount: 0,
      imports: [],
    });

    const telemetry: GitTelemetryResult = {
      isShallowRepo: false,
      availableCommitsInWindow: 4,
      churnByFile: new Map([
        ['src/rising.ts', { commits: 3, fixCommits: 1, linesAdded: 60, linesDeleted: 5, netDelta: 55 }],
        ['src/stabilizing.ts', { commits: 2, fixCommits: 0, linesAdded: 5, linesDeleted: 30, netDelta: -25 }],
        ['src/steady.ts', { commits: 1, fixCommits: 0, linesAdded: 8, linesDeleted: 2, netDelta: 6 }],
      ]),
      churn30dByFile: new Map(),
      trends: [],
      fileHistories: new Map(),
      deltas: {
        prodLinesDelta: 36,
        testLinesDelta: 0,
        filesOverBudgetDelta: 0,
        testToProdRatioDelta: 0,
        zoneDeltas: new Map(),
        languageDeltas: new Map(),
      },
    };

    const entries = buildHotspotEntries(
      [makeFile('src/rising.ts', 650), makeFile('src/stabilizing.ts', 200), makeFile('src/steady.ts', 100)],
      DEFAULT_QUALITY_POLICY,
      telemetry,
    );
    expect(entries.find((e) => e.path === 'src/rising.ts')).toMatchObject({ trend: 'rising', budgetStatus: 'warn' });
    expect(entries.find((e) => e.path === 'src/stabilizing.ts')).toMatchObject({ trend: 'stabilizing', budgetStatus: 'within' });
    expect(entries.find((e) => e.path === 'src/steady.ts')).toMatchObject({ trend: 'steady', budgetStatus: 'within' });
  });
});
