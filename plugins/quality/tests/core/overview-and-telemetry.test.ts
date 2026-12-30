import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import overviewShowCommand from '../../src/cli/commands/overview-show.js';
import historyHandler from '../../src/rest/handlers/history-handler.js';
import hotspotsHandler from '../../src/rest/handlers/hotspots-handler.js';
import overviewHandler from '../../src/rest/handlers/overview-handler.js';
import providersRefreshHandler from '../../src/rest/handlers/providers-refresh-handler.js';
import standardsHandler from '../../src/rest/handlers/standards-handler.js';
import {
  createRealTestFs,
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_DEVKIT_BIN = path.resolve(__dirname, '../../../../tools/kb-devkit/kb-devkit');

describe('S-475.2 — Layer 1 polyglot telemetry, reverse numstat trends, history persistence, and provider honesty', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  it('self-tests shared makeTsCodeLines and rooted createRealTestFs containment, globbing, and security guards', async () => {
    expect(makeTsCodeLines(0)).toBe('');
    expect(makeTsCodeLines(3, 'export const item_')).toBe(
      'export const item_0 = 0;\nexport const item_1 = 1;\nexport const item_2 = 2;\n',
    );

    const ws = await createTempQualityWorkspace({
      unreadableRelPaths: ['src/unreadable.ts'],
    });
    workspaces.push(ws);

    await ws.writeRawFile('src/a.ts', 'export const a = 1;\n');
    await ws.writeRawFile('src/nested/b.ts', 'export const b = 2;\n');
    await ws.writeRawFile('src/unreadable.ts', 'export const secret = 3;\n');
    await ws.writeRawFile('src/user-password.ts', 'export const pw = 4;\n');

    const testFs = createRealTestFs(ws.dir, false, new Set(['src/unreadable.ts']));

    // Real rooted glob discovers all matching files deterministically
    const matches = await testFs.glob('**/*.ts');
    expect(matches).toEqual([
      'src/a.ts',
      'src/nested/b.ts',
      'src/unreadable.ts',
      'src/user-password.ts',
    ]);

    // Path-containment blocks escaping rootDir across FS methods
    await expect(testFs.readFile('../outside.txt')).rejects.toMatchObject({
      name: 'PermissionError',
      code: 'PERMISSION_DENIED',
    });
    await expect(testFs.writeFile('../outside.txt', 'x')).rejects.toMatchObject({
      name: 'PermissionError',
      code: 'PERMISSION_DENIED',
    });

    // Security-pattern denial and unreadable-path fault injection apply across all FS operations
    await expect(testFs.readFile('src/user-password.ts')).rejects.toMatchObject({
      name: 'PermissionError',
      code: 'PERMISSION_DENIED',
    });
    await expect(testFs.rm('src/user-password.ts')).rejects.toMatchObject({
      name: 'PermissionError',
      code: 'PERMISSION_DENIED',
    });
    await expect(testFs.copy('src/a.ts', 'src/new-credentials.ts')).rejects.toMatchObject({
      name: 'PermissionError',
      code: 'PERMISSION_DENIED',
    });
    await expect(testFs.move('src/a.ts', 'src/prod.secret')).rejects.toMatchObject({
      name: 'PermissionError',
      code: 'PERMISSION_DENIED',
    });
    await expect(testFs.mkdir('src/credentials-dir')).rejects.toMatchObject({
      name: 'PermissionError',
      code: 'PERMISSION_DENIED',
    });
    await expect(testFs.readFile('src/unreadable.ts')).rejects.toMatchObject({
      name: 'PermissionError',
      code: 'EACCES',
    });
  });

  // case: S-475.2
  it('computes 100% deterministic polyglot LOC, exact anatomy, genuine 160000 gitlink skipping, multi-commit history upsert, and Tornhill rename trends', async () => {
    const ws = await createTempQualityWorkspace({
      unreadableRelPaths: ['packages/core/src/locked-cache.ts'],
    });
    workspaces.push(ws);

    // Seed a real nested Git sub-repository with 50 lines of TypeScript code to verify genuine 160000 gitlink skipping
    const subRepoDir = path.join(ws.dir, 'vendor-sub');
    await fs.mkdir(subRepoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: subRepoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Submodule Author'], { cwd: subRepoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'sub@example.com'], { cwd: subRepoDir, stdio: 'ignore' });
    await fs.writeFile(path.join(subRepoDir, 'sub-heavy.ts'), makeTsCodeLines(50, 'export const sub_'));
    execFileSync('git', ['add', '.'], { cwd: subRepoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: submodule commit'], { cwd: subRepoDir, stdio: 'ignore' });
    const subRepoSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: subRepoDir, encoding: 'utf-8' }).trim();

    // Initial commit with TS (13 code lines), TS test (4 code lines), Go (4 code lines), docs,
    // a pattern-protected password filename, AND an unreadable EACCES neighbor file
    await ws.writeRawFile(
      'packages/core/src/engine.ts',
      [
        '/* Multi-line header',
        '   still comment */',
        '// Single-line comment',
        '',
        'export function runEngine(items: number[]): number {',
        '  let total = 0;',
        '  for (const item of items) {',
        '    if (item > 0) {',
        '      if (item % 2 === 0) {',
        '        if (item < 100) {',
        '          total += item;',
        '        }',
        '      }',
        '    }',
        '  }',
        '  return total;',
        '}',
        '',
      ].join('\n'),
    );
    await ws.writeRawFile(
      'packages/core/src/engine.test.ts',
      [
        'import { runEngine } from "./engine.js";',
        '',
        'export function testRun(): number {',
        '  return runEngine([2, 4]);',
        '}',
        '',
      ].join('\n'),
    );
    await ws.writeRawFile(
      'services/worker/main.go',
      [
        'package main',
        '// Go comment',
        'func main() {',
        '\tprintln("ok")',
        '}',
        '',
      ].join('\n'),
    );
    await ws.writeRawFile('src/auth/password-policy.ts', 'export const MIN_LEN = 12;\n');
    await ws.writeRawFile('packages/core/src/locked-cache.ts', 'export const UNREADABLE = true;\n');
    await ws.writeRawFile('README.md', '# Polyglot Repo\n\nOverview docs.\n');

    ws.git(['add', 'packages', 'services', 'src', 'README.md']);
    ws.git(['update-index', '--add', '--cacheinfo', `160000,${subRepoSha},vendor-sub`]);
    const fifteenDaysAgoIso = new Date(Date.now() - 15 * 86_400 * 1000).toISOString();
    ws.git(['commit', '-m', 'feat: initial polyglot codebase'], {
      GIT_AUTHOR_DATE: fifteenDaysAgoIso,
      GIT_COMMITTER_DATE: fifteenDaysAgoIso,
    });
    const firstSha = ws.git(['rev-parse', 'HEAD']).trim();

    // Scan at firstSha to record first commit-keyed Track B history entry (17 prod lines, 4 test lines)
    const firstCommitOverview = await overviewHandler.execute(ws.ctx, { query: { window: '30d' } });
    expect(firstCommitOverview.metrics.prodLines).toBe(17);
    expect(firstCommitOverview.metrics.testLines).toBe(4);

    const historyAfterFirst = await historyHandler.execute(ws.ctx, { query: {} });
    expect(historyAfterFirst.entries).toHaveLength(1);
    expect(historyAfterFirst.entries[0]).toMatchObject({
      branch: 'main',
      commitSha: firstSha,
      prodLines: 17,
      testLines: 4,
    });

    // Second commit: rename engine.ts -> runner.ts AND add 3 code lines so reverse-numstat walks across -M rename
    ws.git(['mv', 'packages/core/src/engine.ts', 'packages/core/src/runner.ts']);
    await ws.writeRawFile(
      'packages/core/src/runner.ts',
      [
        '/* Multi-line header',
        '   still comment */',
        '// Single-line comment',
        '',
        'export function runEngine(items: number[]): number {',
        '  let total = 0;',
        '  for (const item of items) {',
        '    if (item > 0) {',
        '      if (item % 2 === 0) {',
        '        if (item < 100) {',
        '          total += item;',
        '        }',
        '      }',
        '    }',
        '  }',
        '  return total;',
        '}',
        'export function extraHelper(): number {',
        '  return 42;',
        '}',
        '',
      ].join('\n'),
    );
    ws.git(['add', 'packages/core/src/runner.ts']);
    ws.git(['update-index', '--add', '--cacheinfo', `160000,${subRepoSha},vendor-sub`]);
    ws.git(['commit', '-m', 'fix: rename engine to runner and add helper']);
    const secondSha = ws.git(['rev-parse', 'HEAD']).trim();
    expect(secondSha).not.toBe(firstSha);

    // Assert mode 160000 gitlink is genuinely present in the Git index right at scan time!
    const gitlinkStageEntry = ws.git(['ls-files', '--stage', 'vendor-sub']).trim();
    expect(gitlinkStageEntry).toBe(`160000 ${subRepoSha} 0\tvendor-sub`);

    // Construct a fresh context sharing documentDatabase (proving persistence across process/context boundaries)
    const freshWs = await createTempQualityWorkspace({
      existingDir: ws.dir,
      initGit: false,
      documentDatabase: ws.documentDatabase,
      unreadableRelPaths: ['packages/core/src/locked-cache.ts'],
    });
    workspaces.push(freshWs);

    const firstRun = await overviewShowCommand.execute(
      freshWs.cliCtx,
      mockCLIInput<Record<string, unknown>>({ flags: { window: '30d', json: true } }),
    );
    await freshWs.cache.clear();
    const secondRun = await overviewHandler.execute(freshWs.ctx, { query: { window: '30d' } });

    expect('metrics' in (firstRun as object)).toBe(true);
    const cliOverview = firstRun as typeof secondRun;

    // Both protected password-policy.ts AND unreadable locked-cache.ts were skipped safely;
    // vendor-sub (50 lines inside 160000 gitlink) contributed 0 LOC!
    expect(secondRun.meta.isGitRepo).toBe(true);
    expect(secondRun.meta.headSha).toBe(secondSha);
    expect(secondRun.meta.skippedProtectedFiles).toBe(2);

    // Exact line counts: runner.ts (16) + main.go (4) = 20 prod lines; engine.test.ts = 4 test lines
    expect(secondRun.metrics.prodLines).toBe(20);
    expect(secondRun.metrics.testLines).toBe(4);
    expect(secondRun.metrics.testToProdRatio).toBe(0.2);
    expect(secondRun.metrics.prodLinesDelta).toBe(20);

    // Assert exact anatomyByLanguage values BEFORE comparing CLI vs REST parity
    const tsAnatomy = secondRun.anatomyByLanguage.find((l) => l.language === 'TypeScript');
    const goAnatomy = secondRun.anatomyByLanguage.find((l) => l.language === 'Go');
    expect(tsAnatomy).toMatchObject({ language: 'TypeScript', prodLines: 16, testLines: 4 });
    expect(goAnatomy).toMatchObject({ language: 'Go', prodLines: 4, testLines: 0 });
    const totalLangProd = secondRun.anatomyByLanguage.reduce((acc, item) => acc + item.prodLines, 0);
    const totalLangTest = secondRun.anatomyByLanguage.reduce((acc, item) => acc + item.testLines, 0);
    expect(totalLangProd).toBe(20);
    expect(totalLangTest).toBe(4);

    // Assert exact anatomyByZone values (and verify docs README.md creates zero empty 'unassigned' zone)
    expect(secondRun.anatomyByZone.length).toBeGreaterThanOrEqual(2);
    expect(secondRun.anatomyByZone.some((z) => z.id === 'unassigned')).toBe(false);
    const totalZoneProd = secondRun.anatomyByZone.reduce((acc, z) => acc + z.prodLines, 0);
    const totalZoneTest = secondRun.anatomyByZone.reduce((acc, z) => acc + z.testLines, 0);
    expect(totalZoneProd).toBe(20);
    expect(totalZoneTest).toBe(4);
    expect(secondRun.anatomyByZone).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ prodLines: 16, testLines: 4 }),
        expect.objectContaining({ prodLines: 4, testLines: 0 }),
      ]),
    );

    // 100% deterministic across repeated cold CLI and REST runs
    expect(cliOverview.metrics).toEqual(secondRun.metrics);
    expect(cliOverview.anatomyByLanguage).toEqual(secondRun.anatomyByLanguage);
    expect(cliOverview.anatomyByZone).toEqual(secondRun.anatomyByZone);

    // 7d window only includes secondSha (+3 lines over firstSha baseline of 17 lines!)
    const sevenDayRun = await overviewHandler.execute(freshWs.ctx, { query: { window: '7d' } });
    expect(sevenDayRun.metrics.prodLinesDelta).toBe(3);

    // Reverse --numstat trend points in 30d window reconstructed across -M rename (firstSha 17 -> secondSha 20)
    expect(secondRun.trends).toHaveLength(2);
    expect(secondRun.trends[0]).toMatchObject({ commitSha: firstSha, prodLines: 17 });
    expect(secondRun.trends[1]).toMatchObject({ commitSha: secondSha, prodLines: 20, violationsTotal: 0 });

    // Tornhill nesting & rename-aware churn on runner.ts (2 commits with +3 netDelta <= 40 -> trend 'steady')
    const hotspots = await hotspotsHandler.execute(freshWs.ctx, { query: { window: '30d', filter: 'all' } });
    const runnerHotspot = hotspots.items.find((h) => h.path === 'packages/core/src/runner.ts');
    expect(runnerHotspot).toMatchObject({
      codeLines: 16,
      commentLines: 3,
      blankLines: 1,
      maxIndent: 5,
      deepLinesCount: 1,
      commits: 2,
      fixCommits: 1,
      trend: 'steady',
    });

    // Multi-commit Track B history persistence: 2 distinct records (firstSha & secondSha), zero duplicates on repeat scan!
    const historyAfterSecond = await historyHandler.execute(freshWs.ctx, { query: {} });
    expect(historyAfterSecond.entries).toHaveLength(2);
    expect(historyAfterSecond.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branch: 'main', commitSha: firstSha, prodLines: 17, testLines: 4 }),
        expect.objectContaining({ branch: 'main', commitSha: secondSha, prodLines: 20, testLines: 4 }),
      ]),
    );

    // Re-scan secondSha again on cold cache and verify idempotent upsert (still 2 records, zero duplicates)
    await freshWs.cache.clear();
    await overviewHandler.execute(freshWs.ctx, { query: { window: '30d' } });
    const historyAfterRepeat = await historyHandler.execute(freshWs.ctx, { query: {} });
    expect(historyAfterRepeat.entries).toHaveLength(2);
  });

  // case: S-475.2
  it('reports missing binaries (PATH-stripped), cold Knip, real compiled kb-devkit malformed config, and invalid provider JSON honestly', async () => {
    // 1. Non-Git directory without devkit.yaml or knip
    const nonGitWs = await createTempQualityWorkspace({ initGit: false });
    workspaces.push(nonGitWs);
    await nonGitWs.writeRawFile('src/app.py', '# Python app\ndef greet():\n    return "hi"\n');
    await nonGitWs.writeRawFile('tests/app.spec.py', 'def test_greet():\n    assert True\n');

    const nonGitOverview = await overviewHandler.execute(nonGitWs.ctx, { query: { window: '30d' } });
    expect(nonGitOverview.meta.isGitRepo).toBe(false);
    expect(nonGitOverview.trends).toEqual([]);
    expect(nonGitOverview.metrics.prodLinesDelta).toBeNull();
    expect(nonGitOverview.metrics.prodLines).toBe(2);
    expect(nonGitOverview.metrics.testLines).toBe(2);
    expect(nonGitOverview.providers.find((p) => p.id === 'devkit')?.status).toBe('unavailable');
    expect(nonGitOverview.providers.find((p) => p.id === 'knip')?.status).toBe('unavailable');
    expect(nonGitOverview.verdict.unavailableProviders).toBe(2);

    // 2. Missing binaries with devkit.yaml & knip.json present when PATH is stripped to /usr/bin:/bin (real OS ENOENT!)
    const strippedPathWs = await createTempQualityWorkspace({
      role: 'developer',
      envVars: { PATH: '/usr/bin:/bin' },
    });
    workspaces.push(strippedPathWs);
    await strippedPathWs.writeRawFile('devkit.yaml', 'schemaVersion: 2\nworkspace:\n  categories: {}\npresets: {}\n');
    await strippedPathWs.writeRawFile('knip.json', '{}\n');
    await strippedPathWs.writeRawFile('src/index.ts', 'export const ok = true;\n');
    strippedPathWs.git(['add', '.']);
    strippedPathWs.git(['commit', '-m', 'chore: repo with stripped PATH']);

    // Cold scan: devkit attempts execution and hits ENOENT ('unavailable'), knip is cold ('not-scanned')
    const coldStrippedStandards = await standardsHandler.execute(strippedPathWs.ctx, {});
    expect(coldStrippedStandards.providers.find((p) => p.id === 'devkit')?.status).toBe('unavailable');
    expect(coldStrippedStandards.providers.find((p) => p.id === 'knip')?.status).toBe('not-scanned');

    // Explicit refresh triggers knip execution against stripped PATH -> both 'unavailable'
    await providersRefreshHandler.execute(strippedPathWs.ctx, { body: { provider: 'all' } });
    const refreshedStrippedOverview = await overviewHandler.execute(strippedPathWs.ctx, { query: {} });
    expect(refreshedStrippedOverview.providers.find((p) => p.id === 'devkit')?.status).toBe('unavailable');
    expect(refreshedStrippedOverview.providers.find((p) => p.id === 'knip')?.status).toBe('unavailable');
    expect(refreshedStrippedOverview.verdict.unavailableProviders).toBe(2);
    expect(JSON.stringify(refreshedStrippedOverview.verdict)).not.toMatch(/all standards met/i);

    // 3. Real compiled kb-devkit Go binary executing against malformed devkit.yaml (zero shellInterceptor!)
    await fs.access(WORKSPACE_DEVKIT_BIN);
    const realMalformedWs = await createTempQualityWorkspace();
    workspaces.push(realMalformedWs);
    const linkedBin = path.join(realMalformedWs.dir, 'tools', 'kb-devkit', 'kb-devkit');
    await fs.mkdir(path.dirname(linkedBin), { recursive: true });
    await fs.symlink(WORKSPACE_DEVKIT_BIN, linkedBin);

    await realMalformedWs.writeRawFile('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    await realMalformedWs.writeRawFile('devkit.yaml', 'schemaVersion: 2\nworkspace:\n  invalid_yaml: [\n');
    await realMalformedWs.writeRawFile('knip.json', '{}\n');
    await realMalformedWs.writeRawFile('packages/a/src/index.ts', 'export const ok = true;\n');
    realMalformedWs.git(['add', '.']);
    realMalformedWs.git(['commit', '-m', 'chore: malformed devkit.yaml with real binary']);

    const malformedStandards = await standardsHandler.execute(realMalformedWs.ctx, {});
    expect(malformedStandards.providers.find((p) => p.id === 'devkit')?.status).toBe('error');
    expect(malformedStandards.providers.find((p) => p.id === 'knip')?.status).toBe('not-scanned');

    const knipStandards = malformedStandards.standards.filter((s) => s.provider === 'knip');
    expect(knipStandards).toHaveLength(4);
    expect(knipStandards.every((s) => s.status === 'not-scanned')).toBe(true);

    const devkitStandards = malformedStandards.standards.filter((s) => s.provider === 'devkit');
    expect(devkitStandards.length).toBeGreaterThan(0);
    expect(devkitStandards.every((s) => s.status === 'error')).toBe(true);

    const expectedEvaluatedStandards = malformedStandards.standards.filter(
      (s) => s.status === 'met' || s.status === 'under-ceiling' || s.status === 'breached',
    );
    const expectedMetCount = expectedEvaluatedStandards.filter((s) => s.status === 'met').length;

    const malformedOverview = await overviewHandler.execute(realMalformedWs.ctx, { query: {} });
    expect(malformedOverview.verdict.tone).toBe('warning');
    expect(malformedOverview.verdict.activeStandardsTotal).toBe(2);
    expect(malformedOverview.verdict.activeStandardsTotal).toBe(expectedEvaluatedStandards.length);
    expect(malformedOverview.verdict.standardsMet).toBe(2);
    expect(malformedOverview.verdict.standardsMet).toBe(expectedMetCount);
    expect(malformedOverview.verdict.activeStandardsTotal).toBeLessThan(malformedStandards.standards.length);
    expect(JSON.stringify(malformedOverview.verdict)).not.toMatch(/all standards met/i);

    // 4. Corrupt non-JSON stdout from external providers reports 'error' cleanly without crashing
    const corruptJsonWs = await createTempQualityWorkspace({
      role: 'developer',
      shellInterceptor: (cmd) => {
        if (cmd.includes('kb-devkit') || cmd.includes('knip')) {
          return {
            code: 1,
            stdout: '<<<NOT_VALID_JSON>>>',
            stderr: 'unexpected output format',
            ok: false,
          };
        }
        return null;
      },
    });
    workspaces.push(corruptJsonWs);
    await corruptJsonWs.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    await corruptJsonWs.writeRawFile('knip.json', '{}\n');
    await corruptJsonWs.writeRawFile('src/index.ts', 'export const ok = 1;\n');
    corruptJsonWs.git(['add', '.']);
    corruptJsonWs.git(['commit', '-m', 'chore: corrupt provider json fixture']);

    await providersRefreshHandler.execute(corruptJsonWs.ctx, { body: { provider: 'all' } });
    const corruptStandards = await standardsHandler.execute(corruptJsonWs.ctx, {});
    expect(corruptStandards.providers.find((p) => p.id === 'devkit')?.status).toBe('error');
    expect(corruptStandards.providers.find((p) => p.id === 'knip')?.status).toBe('error');
  });
});
