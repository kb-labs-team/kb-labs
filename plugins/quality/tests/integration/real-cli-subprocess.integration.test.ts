import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QUALITY_CONFIG_SECTION,
  QUALITY_ERROR_CODES,
  type BriefShowResponse,
  type OverviewResponse,
  type QualityDebtListResponse,
  type QualityDiffResponse,
  type RatchetMutationResponse,
} from '../../src/contracts/index.js';
import { makeTsCodeLines } from '../helpers/real-git-env.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, '../../../..');
const WORKSPACE_CLI_BIN = path.join(WORKSPACE_ROOT, 'cli', 'bin', 'dist', 'bin.js');

interface SubprocessCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runRealKbCli(
  cwd: string,
  kbHome: string,
  args: string[],
): Promise<SubprocessCliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [WORKSPACE_CLI_BIN, ...args], {
      cwd,
      encoding: 'utf-8',
      timeout: 45_000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        KB_HOME: kbHome,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
    };
  }
}

async function runRealQualityCli(
  cwd: string,
  kbHome: string,
  args: string[],
): Promise<SubprocessCliResult> {
  return runRealKbCli(cwd, kbHome, ['quality', ...args]);
}

function runGit(cwd: string, args: string[], envOverrides?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'CLI Subprocess Tester',
      GIT_AUTHOR_EMAIL: 'cli-e2e@example.com',
      GIT_COMMITTER_NAME: 'CLI Subprocess Tester',
      GIT_COMMITTER_EMAIL: 'cli-e2e@example.com',
      ...(envOverrides ?? {}),
    },
  });
}

describe('S-475.2..S-475.4 — Real workspace CLI subprocess OS contract (kb.config.jsonc plugins.quality, exit codes, JSON envelopes, human output, and SQLite ratchets)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // case: S-475.2, S-475.3, S-475.4
  it('spawns the built workspace CLI against a registered Git project configured via `kb config set plugins.quality.*` with zero `.kb/quality.json` files', async () => {
      await fs.access(WORKSPACE_CLI_BIN, fs.constants.R_OK);

      const repoDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kb-quality-cli-repo-')));
      const kbHomeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kb-quality-cli-home-')));
      tempDirs.push(repoDir, kbHomeDir);

      runGit(repoDir, ['init', '-b', 'main']);
      runGit(repoDir, ['config', 'user.name', 'CLI Subprocess Tester']);
      runGit(repoDir, ['config', 'user.email', 'cli-e2e@example.com']);

      const writeRepoFile = async (rel: string, content: string): Promise<void> => {
        const full = path.join(repoDir, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, content, 'utf-8');
      };

      await writeRepoFile('src/core/math.ts', makeTsCodeLines(10, 'export const core_'));
      await writeRepoFile('src/core/math.test.ts', makeTsCodeLines(5, 'export const test_'));
      await writeRepoFile(
        'src/features/feature.ts',
        'import { core_0 } from "../core/math.js";\n' + makeTsCodeLines(14, 'export const feat_'),
      );

      const tenDaysAgo = new Date(Date.now() - 10 * 86_400 * 1000).toISOString();
      runGit(repoDir, ['add', '.']);
      runGit(repoDir, ['commit', '-m', 'feat: initial core and feature'], {
        GIT_AUTHOR_DATE: tenDaysAgo,
        GIT_COMMITTER_DATE: tenDaysAgo,
      });
      const firstCommitSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim();

      // Second commit adding 5 lines to feature.ts (total prod = 10 + 20 = 30, test = 5)
      await writeRepoFile(
        'src/features/feature.ts',
        'import { core_0 } from "../core/math.js";\n' + makeTsCodeLines(19, 'export const feat_'),
      );
      runGit(repoDir, ['add', '.']);
      runGit(repoDir, ['commit', '-m', 'feat: expand feature module']);
      const secondCommitSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim();

      // Register repo in isolated KB_HOME and configure `plugins.quality` via `kb config set` (zero repo files!)
      const addProjRes = await runRealKbCli(repoDir, kbHomeDir, ['project', 'add', '.', '--json']);
      expect(addProjRes.code, `project add failed: ${addProjRes.stdout}\n${addProjRes.stderr}`).toBe(0);

      const setBudgetsRes = await runRealKbCli(repoDir, kbHomeDir, [
        'config',
        'set',
        'plugins.quality.budgets',
        JSON.stringify({
          prodFileLines: { warn: 30, error: 50 },
          testFileLines: { warn: 80, error: 120 },
          maxNestingWarn: 5,
        }),
        '--json',
      ]);
      expect(setBudgetsRes.code, `config set budgets failed: ${setBudgetsRes.stdout}\n${setBudgetsRes.stderr}`).toBe(0);

      const setZonesRes = await runRealKbCli(repoDir, kbHomeDir, [
        'config',
        'set',
        'plugins.quality.zones',
        JSON.stringify([
          { id: 'core', label: 'Core', globs: ['src/core/**'], layer: 0, allowOnly: [] },
          {
            id: 'features',
            label: 'Features',
            globs: ['src/features/**'],
            layer: 1,
            allowOnly: ['core'],
            isolateSiblings: true,
            forbidNodeBuiltins: true,
          },
        ]),
        '--json',
      ]);
      expect(setZonesRes.code, `config set zones failed: ${setZonesRes.stdout}\n${setZonesRes.stderr}`).toBe(0);

      // Verify repository working tree remains 100% clean after registration and plugin settings configuration!
      expect(runGit(repoDir, ['status', '--porcelain']).trim()).toBe('');

      // 1. `quality overview show --window 30d --json` -> exit 0, exact LOC and historical trends
      const ovRes = await runRealQualityCli(repoDir, kbHomeDir, ['overview', 'show', '--window', '30d', '--json']);
      expect(ovRes.code, `overview stderr: ${ovRes.stderr}`).toBe(0);
      const ovEnv = JSON.parse(ovRes.stdout) as { ok: boolean; data: OverviewResponse };
      expect(ovEnv.ok).toBe(true);
      expect(ovEnv.data.metrics.prodLines).toBe(30);
      expect(ovEnv.data.metrics.testLines).toBe(5);
      expect(ovEnv.data.trends).toHaveLength(2);
      expect(ovEnv.data.trends[0]).toMatchObject({ commitSha: firstCommitSha, prodLines: 25 });
      expect(ovEnv.data.trends[1]).toMatchObject({ commitSha: secondCommitSha, prodLines: 30 });

      // 2. `quality brief show --paths src/features/feature.ts,src/features/new-file.ts --json` -> exit 0, exact headroom & zone rules
      const briefRes = await runRealQualityCli(repoDir, kbHomeDir, [
        'brief',
        'show',
        '--paths',
        'src/features/feature.ts,src/features/new-file.ts',
        '--json',
      ]);
      expect(briefRes.code, `brief stderr: ${briefRes.stderr}`).toBe(0);
      const briefEnv = JSON.parse(briefRes.stdout) as { ok: boolean; data: BriefShowResponse };
      expect(briefEnv.ok).toBe(true);
      expect(briefEnv.data.configSection).toBe(QUALITY_CONFIG_SECTION);
      expect(briefEnv.data.targets).toHaveLength(2);
      expect(briefEnv.data.targets[0]).toMatchObject({
        path: 'src/features/feature.ts',
        exists: true,
        codeLines: 20,
        remainingToWarn: 10,
        remainingToError: 30,
        zoneId: 'features',
        allowedImports: ['core'],
        isolateSiblings: true,
        forbidNodeBuiltins: true,
      });
      expect(briefEnv.data.targets[1]).toMatchObject({
        path: 'src/features/new-file.ts',
        exists: false,
        codeLines: 0,
        remainingToError: 50,
        zoneId: 'features',
      });

      // 3. `quality diff --json` on clean feature branch -> exit 0, ok: true, data.passed: true
      runGit(repoDir, ['checkout', '-b', 'feat/subprocess-check']);
      await writeRepoFile('src/features/clean-helper.ts', 'export const cleanHelper = 42;\n');

      const cleanDiffRes = await runRealQualityCli(repoDir, kbHomeDir, ['diff', '--json']);
      expect(cleanDiffRes.code, `clean diff stderr: ${cleanDiffRes.stderr}`).toBe(0);
      const cleanDiffEnv = JSON.parse(cleanDiffRes.stdout) as { ok: boolean; data: QualityDiffResponse };
      expect(cleanDiffEnv.ok).toBe(true);
      expect(cleanDiffEnv.data.passed).toBe(true);
      expect(cleanDiffEnv.data.baseRef).toBe('main');
      expect(cleanDiffEnv.data.mergeBaseSha).toBe(secondCommitSha);
      expect(cleanDiffEnv.data.breaches).toEqual([]);

      // 4. `quality diff --json` AND human `quality diff` (without `--json`) after introducing an oversized file & forbidden cast -> exit 1!
      const unsafeCast = ['as', 'any'].join(' ');
      await writeRepoFile('src/features/oversized-handler.ts', makeTsCodeLines(55, 'export const big_'));
      await writeRepoFile('src/features/bad-cast.ts', `export const x = 1;\nexport const bad = ({} ${unsafeCast}).v;\n`);

      const gitIndexBeforeFail = runGit(repoDir, ['diff', '--cached', '--name-status']);

      const failJsonRes = await runRealQualityCli(repoDir, kbHomeDir, ['diff', '--json']);
      expect(failJsonRes.code).toBe(1);
      const failJsonEnv = JSON.parse(failJsonRes.stdout) as {
        ok: boolean;
        error: {
          code: string;
          message: string;
          diagnostics?: Array<{ code: string; severity: string; path?: string; line?: number; message: string; hint?: string }>;
        };
      };
      expect(failJsonEnv.ok).toBe(false);
      expect(failJsonEnv.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
      expect(failJsonEnv.error.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'QUALITY_BUDGET_EXCEEDED',
            severity: 'error',
            path: 'src/features/oversized-handler.ts',
          }),
          expect.objectContaining({
            code: 'QUALITY_DIFF_GUARD_NO_EXPLICIT_AS_ANY',
            severity: 'error',
            path: 'src/features/bad-cast.ts',
            line: 2,
          }),
        ]),
      );
      for (const diag of failJsonEnv.error.diagnostics ?? []) {
        expect((diag.hint ?? '').trim().length).toBeGreaterThan(5);
      }

      // Human `quality diff` (without `--json`) exits 1 and surfaces actionable file paths & hints without `[object Object]`
      const failHumanRes = await runRealQualityCli(repoDir, kbHomeDir, ['diff']);
      expect(failHumanRes.code).toBe(1);
      const combinedHumanOut = `${failHumanRes.stdout}\n${failHumanRes.stderr}`;
      expect(combinedHumanOut).toContain('src/features/oversized-handler.ts');
      expect(combinedHumanOut).toContain('src/features/bad-cast.ts');
      expect(combinedHumanOut).not.toContain('[object Object]');
      expect(runGit(repoDir, ['diff', '--cached', '--name-status'])).toBe(gitIndexBeforeFail);

      // 5. Stage oversized-handler.ts so tracked workspace telemetry sees the 55-line budget violation,
      //    then verify `quality debt list --kind all --json` and `quality ratchet update --action freeze` -> `tighten` -> `lock-strict`
      await fs.rm(path.join(repoDir, 'src/features/bad-cast.ts'));
      runGit(repoDir, ['add', 'src/features/clean-helper.ts', 'src/features/oversized-handler.ts']);

      const debtRes = await runRealQualityCli(repoDir, kbHomeDir, ['debt', 'list', '--kind', 'all', '--json']);
      expect(debtRes.code, `debt stderr: ${debtRes.stderr}`).toBe(0);
      const debtEnv = JSON.parse(debtRes.stdout) as { ok: boolean; data: QualityDebtListResponse };
      expect(debtEnv.ok).toBe(true);
      expect(debtEnv.data.totalCount).toBeGreaterThanOrEqual(1);
      expect(debtEnv.data.items.some((item) => item.path === 'src/features/oversized-handler.ts')).toBe(true);

      const freezeRes = await runRealQualityCli(repoDir, kbHomeDir, [
        'ratchet',
        'update',
        '--action',
        'freeze',
        '--standard',
        'budgets:prod-file-error',
        '--reason',
        'Subprocess CLI freeze test',
        '--json',
      ]);
      expect(
        freezeRes.code,
        `freeze failed (stdout=${freezeRes.stdout}, stderr=${freezeRes.stderr})`,
      ).toBe(0);
      const freezeEnv = JSON.parse(freezeRes.stdout) as { ok: boolean; data: RatchetMutationResponse };
      expect(freezeEnv.ok).toBe(true);
      expect(freezeEnv.data.newCeiling).toBe(1);
      expect(freezeEnv.data.configSection).toBe(QUALITY_CONFIG_SECTION);

      // Verify zero .kb/quality.json file created on disk, and verify subsequent CLI subprocess sees the frozen SQLite ratchet!
      await expect(fs.access(path.join(repoDir, '.kb', 'quality.json'))).rejects.toThrow();
      const ratchetsDebtAfterFreeze = await runRealQualityCli(repoDir, kbHomeDir, [
        'debt',
        'list',
        '--kind',
        'ratchets',
        '--json',
      ]);
      expect(ratchetsDebtAfterFreeze.code).toBe(0);
      const ratchetsDebtEnv = JSON.parse(ratchetsDebtAfterFreeze.stdout) as {
        ok: boolean;
        data: QualityDebtListResponse;
      };
      expect(ratchetsDebtEnv.data.items).toEqual([
        expect.objectContaining({
          category: 'ceiling',
          standardId: 'budgets:prod-file-error',
          path: 'src/features/oversized-handler.ts',
        }),
      ]);

      // Shrink oversized-handler.ts below budget (55 -> 18 lines) and tighten ceiling 1 -> 0 via real CLI!
      await writeRepoFile('src/features/oversized-handler.ts', makeTsCodeLines(18, 'export const small_'));

      const tightenRes = await runRealQualityCli(repoDir, kbHomeDir, [
        'ratchet',
        'update',
        '--action',
        'tighten',
        '--standard',
        'budgets:prod-file-error',
        '--json',
      ]);
      expect(
        tightenRes.code,
        `tighten failed (stdout=${tightenRes.stdout}, stderr=${tightenRes.stderr})`,
      ).toBe(0);
      const tightenEnv = JSON.parse(tightenRes.stdout) as { ok: boolean; data: RatchetMutationResponse };
      expect(tightenEnv.ok).toBe(true);
      expect(tightenEnv.data.previousCeiling).toBe(1);
      expect(tightenEnv.data.newCeiling).toBe(0);

      const lockStrictRes = await runRealQualityCli(repoDir, kbHomeDir, [
        'ratchet',
        'update',
        '--action',
        'lock-strict',
        '--standard',
        'budgets:prod-file-error',
        '--json',
      ]);
      expect(
        lockStrictRes.code,
        `lock-strict failed (stdout=${lockStrictRes.stdout}, stderr=${lockStrictRes.stderr})`,
      ).toBe(0);
      const lockStrictEnv = JSON.parse(lockStrictRes.stdout) as { ok: boolean; data: RatchetMutationResponse };
      expect(lockStrictEnv.ok).toBe(true);
      expect(lockStrictEnv.data.newCeiling).toBe(0);

      await expect(fs.access(path.join(repoDir, '.kb', 'quality.json'))).rejects.toThrow();
    },
    120_000,
  );
});
