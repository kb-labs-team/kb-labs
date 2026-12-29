import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import briefShowCommand from '../../src/cli/commands/brief-show.js';
import diffCommand from '../../src/cli/commands/diff.js';
import {
  QUALITY_ERROR_CODES,
  type BriefShowResponse,
  type QualityDiffResponse,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy, runTargetedDevkitPackageCheck, serializeQualityPolicy } from '../../src/core/index.js';
import architectureHandler from '../../src/rest/handlers/architecture-handler.js';
import historyHandler from '../../src/rest/handlers/history-handler.js';
import hotspotsHandler from '../../src/rest/handlers/hotspots-handler.js';
import overviewHandler from '../../src/rest/handlers/overview-handler.js';
import ratchetsPostHandler from '../../src/rest/handlers/ratchets-post-handler.js';
import standardsHandler from '../../src/rest/handlers/standards-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_DEVKIT_BIN = path.resolve(__dirname, '../../../../tools/kb-devkit/kb-devkit');

async function linkRealDevkitBinary(wsDir: string): Promise<string> {
  await fs.access(WORKSPACE_DEVKIT_BIN, fs.constants.X_OK);
  const targetPath = path.join(wsDir, 'tools', 'kb-devkit', 'kb-devkit');
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.symlink(WORKSPACE_DEVKIT_BIN, targetPath);
  return targetPath;
}

describe('S-475.1..S-475.4 — Real compiled kb-devkit Go binary & real Git topology scenarios (zero internal mocks)', () => {
  const workspaces: TempQualityWorkspace[] = [];
  const extraTempDirs: string[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
    while (extraTempDirs.length > 0) {
      const dir = extraTempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // case: S-475.1
  // case: S-475.2
  // case: S-475.3
  // case: S-475.4
  it('executes the real Go kb-devkit binary end-to-end: latched singleflight deduplication, topological layers, targeted package diff checks, anti-whack-a-mole enforcement, and RBAC', async () => {
    let devkitCheckInvocations = 0;
    const devkitCommandsUsed: string[] = [];
    const targetedPackageCalls: string[][] = [];

    let markLeaderEntered!: () => void;
    const leaderEnteredSingleflight = new Promise<void>((resolve) => {
      markLeaderEntered = resolve;
    });
    let releaseLeaderLatch!: () => void;
    const leaderLatch = new Promise<void>((resolve) => {
      releaseLeaderLatch = resolve;
    });

    const ws = await createTempQualityWorkspace({
      role: 'project-admin',
      // Strip PATH to /usr/bin:/bin so provider discovery MUST execute our workspace-linked ./tools/kb-devkit/kb-devkit
      // and can never silently fall back to an unrelated host PATH binary!
      envVars: { PATH: '/usr/bin:/bin' },
      shellInterceptor: async (cmd, args) => {
        if (cmd.includes('kb-devkit')) {
          devkitCommandsUsed.push(cmd);
        }
        if ((cmd.endsWith('kb-devkit') || cmd === 'kb-devkit') && args[0] === 'check') {
          if (args.includes('--package')) {
            targetedPackageCalls.push([...args]);
          } else {
            devkitCheckInvocations += 1;
            if (devkitCheckInvocations === 1) {
              markLeaderEntered();
              await leaderLatch;
            }
          }
        }
        // Return null so real-git-env spawns the actual compiled Go binary via child_process.execFile!
        return null;
      },
    });
    workspaces.push(ws);
    await linkRealDevkitBinary(ws.dir);

    await ws.writeRawFile('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n  - "packages/plugins/*"\n');
    await ws.writeRawFile(
      'devkit.yaml',
      [
        'schemaVersion: 2',
        'workspace:',
        '  packageManager: pnpm',
        '  categories:',
        '    core:',
        '      match: ["packages/core"]',
        '      language: typescript',
        '      preset: core-preset',
        '    plugins:',
        '      match: ["packages/plugins/*"]',
        '      language: typescript',
        '      preset: plugin-preset',
        '    ui:',
        '      match: ["packages/ui"]',
        '      language: typescript',
        '      preset: ui-preset',
        'presets:',
        '  core-preset:',
        '    language: typescript',
        '    dependencies:',
        '      check_circular: true',
        '      forbidden_deps: ["@acme/ui", "@acme/plugin-*"]',
        '  plugin-preset:',
        '    language: typescript',
        '    dependencies:',
        '      check_circular: true',
        '      allowed_deps: ["@acme/core"]',
        '      isolate_peers: true',
        '  ui-preset:',
        '    language: typescript',
        '    dependencies:',
        '      check_circular: true',
        '      allowed_deps: ["@acme/core", "@acme/plugin-*"]',
        '      forbidden_imports: ["node:*"]',
        '',
      ].join('\n'),
    );

    await ws.writeRawFile('packages/core/package.json', JSON.stringify({ name: '@acme/core', version: '1.0.0' }, null, 2));
    await ws.writeRawFile('packages/core/src/index.ts', 'export const CORE_VERSION = 1;\n');

    await ws.writeRawFile(
      'packages/plugins/alpha/package.json',
      JSON.stringify({ name: '@acme/plugin-alpha', version: '1.0.0', dependencies: { '@acme/core': 'workspace:*' } }, null, 2),
    );
    await ws.writeRawFile(
      'packages/plugins/alpha/src/index.ts',
      'import { CORE_VERSION } from "@acme/core";\nexport const ALPHA = CORE_VERSION;\n',
    );

    await ws.writeRawFile(
      'packages/plugins/beta/package.json',
      JSON.stringify({ name: '@acme/plugin-beta', version: '1.0.0', dependencies: { '@acme/core': 'workspace:*' } }, null, 2),
    );
    await ws.writeRawFile('packages/plugins/beta/src/index.ts', 'export const BETA = 2;\n');

    await ws.writeRawFile(
      'packages/ui/package.json',
      JSON.stringify(
        {
          name: '@acme/ui',
          version: '1.0.0',
          dependencies: { '@acme/core': 'workspace:*', '@acme/plugin-alpha': 'workspace:*' },
        },
        null,
        2,
      ),
    );
    await ws.writeRawFile(
      'packages/ui/src/app.ts',
      'import { ALPHA } from "@acme/plugin-alpha";\nexport const renderApp = () => ALPHA;\n',
    );

    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: clean 3-layer devkit workspace']);
    const mainCommitSha = ws.git(['rev-parse', 'HEAD']).trim();

    // 1. Deterministic Promise-latched singleflight stampede against cold cache:
    //    Hold the first `kb-devkit check --fast --json` call behind `leaderLatch`, start concurrent followers,
    //    confirm `devkitCheckInvocations === 1` while held, then release!
    const leaderPromise = overviewHandler.execute(ws.ctx, { query: { window: '30d' } });
    await leaderEnteredSingleflight;
    expect(devkitCheckInvocations).toBe(1);

    const followerOverviewPromise = overviewHandler.execute(ws.ctx, { query: { window: '30d' } });
    const followerStandardsPromise = standardsHandler.execute(ws.ctx, {});
    const followerArchPromise = architectureHandler.execute(ws.ctx, {});
    await Promise.resolve();
    releaseLeaderLatch();

    const [ov1, ov2, stdClean, archClean] = await Promise.all([
      leaderPromise,
      followerOverviewPromise,
      followerStandardsPromise,
      followerArchPromise,
    ]);

    expect(devkitCheckInvocations).toBe(1);
    expect(devkitCommandsUsed.every((c) => c.includes('tools/kb-devkit/kb-devkit'))).toBe(true);
    expect(ov1.metrics).toEqual(ov2.metrics);
    expect(ov1.metrics.prodLines).toBe(6);
    expect(ov1.metrics.testLines).toBe(0);
    expect(stdClean.providers.find((p) => p.id === 'devkit')?.status).toBe('ready');

    // Verify topological DAG layers reconstructed from real kb-devkit deps --json:
    // core (layer 0) -> plugins (layer 1) -> ui (layer 2)
    expect(archClean.source).toBe('devkit');
    expect(archClean.configured).toBe(true);
    expect(archClean.breaches).toEqual([]);
    expect(archClean.cycles).toEqual([]);

    const coreZone = archClean.zones.find((z) => z.id === 'core');
    const pluginsZone = archClean.zones.find((z) => z.id === 'plugins');
    const uiZone = archClean.zones.find((z) => z.id === 'ui');
    expect(coreZone?.layer).toBe(0);
    expect(pluginsZone?.layer).toBe(1);
    expect(uiZone?.layer).toBe(2);
    expect(pluginsZone?.isolateSiblings).toBe(true);
    expect(pluginsZone?.allowedTargets).toEqual(['@acme/core']);
    expect(uiZone?.forbidNodeBuiltins).toBe(true);

    // Verify exact commit-keyed history entry fields and zero duplicate rows after concurrent stampede
    const historyAfterStampede = await historyHandler.execute(ws.ctx, { query: {} });
    expect(historyAfterStampede.entries).toHaveLength(1);
    expect(historyAfterStampede.entries[0]).toMatchObject({
      branch: 'main',
      commitSha: mainCommitSha,
      prodLines: 6,
      testLines: 0,
    });

    // 2. Fast targeted `kb quality brief show` discovers devkit boundary rules without policy.zones!
    const brief = (await briefShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({
        flags: {
          paths: 'packages/plugins/alpha/src/index.ts,packages/ui/src/new-view.ts',
          json: true,
        },
      }),
    )) as BriefShowResponse;

    expect(brief.targets).toHaveLength(2);
    expect(brief.targets[0]).toMatchObject({
      packageName: '@acme/plugin-alpha',
      zoneId: 'plugins',
      allowedImports: ['@acme/core'],
      isolateSiblings: true,
    });
    expect(brief.targets[1]).toMatchObject({
      exists: false,
      packageName: '@acme/ui',
      forbidNodeBuiltins: true,
    });

    // 3. Introduce real boundary breaches & circular cycle on a feature branch:
    //    - @acme/plugin-alpha depends on sibling @acme/plugin-beta (isolate_peers breach)
    //    - @acme/ui imports node:path (forbidden_imports node:* breach)
    //    - @acme/core depends on @acme/ui (forbidden_deps + circular cycle)
    ws.git(['checkout', '-b', 'feat/bad-boundaries']);
    await ws.writeRawFile(
      'packages/plugins/alpha/package.json',
      JSON.stringify(
        {
          name: '@acme/plugin-alpha',
          version: '1.0.0',
          dependencies: { '@acme/core': 'workspace:*', '@acme/plugin-beta': 'workspace:*' },
        },
        null,
        2,
      ),
    );
    await ws.writeRawFile(
      'packages/ui/src/app.ts',
      'import { sep } from "node:path";\nimport { ALPHA } from "@acme/plugin-alpha";\nexport const renderApp = () => `${ALPHA}${sep}`;\n',
    );
    await ws.writeRawFile(
      'packages/core/package.json',
      JSON.stringify({ name: '@acme/core', version: '1.0.0', dependencies: { '@acme/ui': 'workspace:*' } }, null, 2),
    );
    await ws.cache.clear();
    targetedPackageCalls.length = 0;

    // Verify `kb quality diff` invokes `kb-devkit check --package <pkg> --package-only --fast --json` ONLY on affected packages!
    const failedDiff = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as CommandFailure;

    expect(targetedPackageCalls).toHaveLength(3);
    const checkedPkgs = targetedPackageCalls.map((callArgs) => callArgs[callArgs.indexOf('--package') + 1]).sort();
    expect(checkedPkgs).toEqual(['@acme/core', '@acme/plugin-alpha', '@acme/ui']);
    // Also verify `runTargetedDevkitPackageCheck` directly forwards `--package`, `--package-only`, `--fast`, `--json`
    targetedPackageCalls.length = 0;
    const directTargeted = await runTargetedDevkitPackageCheck(await createExecutionEnv(ws.cliCtx), ['@acme/ui']);
    expect(directTargeted.ok).toBe(false);
    expect(directTargeted.findings).toHaveLength(1);
    expect(targetedPackageCalls).toEqual([
      ['check', '--package', '@acme/ui', '--package-only', '--fast', '--json'],
    ]);

    expect(failedDiff.ok).toBe(false);
    expect(failedDiff.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
    const diffDiagnostics = failedDiff.error.diagnostics ?? [];
    expect(diffDiagnostics.filter((d) => d.code === 'QUALITY_DEVKIT_DEPS').length).toBeGreaterThanOrEqual(3);
    expect(diffDiagnostics.map((d) => d.path)).toEqual(
      expect.arrayContaining([
        'packages/core/package.json',
        'packages/plugins/alpha/package.json',
        'packages/ui/src/app.ts',
      ]),
    );

    // Verify `GET /standards` & `GET /architecture` unwrap the real exit-1 `KB_DEVKIT_STANDARDS_VIOLATIONS` envelope!
    const stdBreached = await standardsHandler.execute(ws.ctx, {});
    const devkitDepsStd = stdBreached.standards.find((s) => s.id === 'devkit:deps');
    const devkitCircularStd = stdBreached.standards.find((s) => s.id === 'devkit:circular');
    expect(devkitDepsStd).toMatchObject({ status: 'breached', currentCount: 3 });
    expect(devkitCircularStd?.status).toBe('breached');
    expect(devkitCircularStd?.currentCount).toBeGreaterThanOrEqual(2);

    const archBreached = await architectureHandler.execute(ws.ctx, {});
    expect(archBreached.breaches).toHaveLength(3);
    expect(archBreached.breaches.map((b) => b.kind).sort()).toEqual([
      'runtime-boundary',
      'sibling-isolation',
      'zone-boundary',
    ]);
    // Sibling breach messages strip raw pkg:/dir: prefixes cleanly
    for (const breach of archBreached.breaches) {
      expect(breach.message).not.toMatch(/\b(?:pkg|dir):/);
    }
    expect(archBreached.cycles.length).toBeGreaterThanOrEqual(1);
    expect(archBreached.cycles[0]?.packages).toEqual(expect.arrayContaining(['@acme/core', '@acme/ui']));

    // 4. Remove circular dep in @acme/core so only 2 `devkit:deps` findings remain, then test freeze -> anti-whack-a-mole -> tighten -> lock-strict!
    await ws.writeRawFile('packages/core/package.json', JSON.stringify({ name: '@acme/core', version: '1.0.0' }, null, 2));
    await ws.cache.clear();

    const freezeRes = await ratchetsPostHandler.execute(ws.ctx, {
      body: {
        action: 'freeze',
        standardId: 'devkit:deps',
        reason: 'Freeze 2 legacy boundary findings during migration',
      },
    });
    expect(freezeRes.ok).toBe(true);
    expect(freezeRes.newCeiling).toBe(2);

    const stdUnderCeiling = await standardsHandler.execute(ws.ctx, {});
    expect(stdUnderCeiling.standards.find((s) => s.id === 'devkit:deps')?.status).toBe('under-ceiling');

    // Anti-whack-a-mole: fix `packages/ui/src/app.ts` (-1 violation), BUT introduce a new peer violation in `@acme/plugin-beta` (+1 violation)!
    // Total stays 2, yet scoped ceiling MUST block BOTH `diffCommand` AND `ratchetsPostHandler(tighten)`!
    await ws.writeRawFile(
      'packages/ui/src/app.ts',
      'import { ALPHA } from "@acme/plugin-alpha";\nexport const renderApp = () => ALPHA;\n',
    );
    await ws.writeRawFile(
      'packages/plugins/beta/package.json',
      JSON.stringify(
        {
          name: '@acme/plugin-beta',
          version: '1.0.0',
          dependencies: { '@acme/core': 'workspace:*', '@acme/plugin-alpha': 'workspace:*' },
        },
        null,
        2,
      ),
    );
    await ws.cache.clear();

    const stdWhackAMole = await standardsHandler.execute(ws.ctx, {});
    const whackStd = stdWhackAMole.standards.find((s) => s.id === 'devkit:deps');
    expect(whackStd).toMatchObject({
      currentCount: 2,
      ceilingCount: 2,
      newBreachCount: 1,
      status: 'breached',
    });

    // Enforce anti-whack-a-mole through `diffCommand` BEFORE fixing `plugin-beta`
    const whackDiffFail = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as CommandFailure;
    expect(whackDiffFail.ok).toBe(false);
    expect(whackDiffFail.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
    expect(whackDiffFail.error.diagnostics?.some((d) => d.path === 'packages/plugins/beta/package.json')).toBe(true);

    // Enforce anti-whack-a-mole through `ratchetsPostHandler(tighten)` BEFORE fixing `plugin-beta`
    const devRole = ws.withRole('developer');
    const env = await createExecutionEnv(ws.ctx);
    const policyBeforeWhackTighten = serializeQualityPolicy((await loadQualityPolicy(env)).policy);
    await expect(
      ratchetsPostHandler.execute(devRole.ctx, {
        body: { action: 'tighten', standardId: 'devkit:deps' },
      }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(policyBeforeWhackTighten);

    // Fix `@acme/plugin-beta` -> 1 finding remains (`@acme/plugin-alpha`), `developer` tightens ceiling 2 -> 1!
    await ws.writeRawFile(
      'packages/plugins/beta/package.json',
      JSON.stringify({ name: '@acme/plugin-beta', version: '1.0.0', dependencies: { '@acme/core': 'workspace:*' } }, null, 2),
    );
    await ws.cache.clear();

    const tightenRes = await ratchetsPostHandler.execute(devRole.ctx, {
      body: { action: 'tighten', standardId: 'devkit:deps' },
    });
    expect(tightenRes.previousCeiling).toBe(2);
    expect(tightenRes.newCeiling).toBe(1);

    // Viewer cannot mutate ratchets (403 KB_AUTH_FORBIDDEN, zero policy mutation)
    const viewerRole = ws.withRole('viewer');
    const policyBeforeViewer = serializeQualityPolicy((await loadQualityPolicy(env)).policy);
    await expect(
      ratchetsPostHandler.execute(viewerRole.ctx, {
        body: { action: 'tighten', standardId: 'devkit:deps' },
      }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(policyBeforeViewer);

    // Fix `@acme/plugin-alpha` -> 0 findings remain -> `developer` locks strict (0) -> diff passes!
    await ws.writeRawFile(
      'packages/plugins/alpha/package.json',
      JSON.stringify({ name: '@acme/plugin-alpha', version: '1.0.0', dependencies: { '@acme/core': 'workspace:*' } }, null, 2),
    );
    await ws.cache.clear();

    const lockRes = await ratchetsPostHandler.execute(devRole.ctx, {
      body: { action: 'lock-strict', standardId: 'devkit:deps' },
    });
    expect(lockRes.previousCeiling).toBe(1);
    expect(lockRes.newCeiling).toBe(0);

    const savedPolicy = (await loadQualityPolicy(env)).policy;
    expect(savedPolicy.ratchets['devkit:deps']).toBeUndefined();
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const cleanDiffAgain = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as QualityDiffResponse;
    expect(cleanDiffAgain.passed).toBe(true);
    expect(cleanDiffAgain.breaches).toEqual([]);
  });

  // case: S-475.2
  // case: S-475.3
  it('verifies unborn-HEAD repos, shallow --depth=1 trend bounds, and linked Git worktree historical reconstruction & branch isolation', async () => {
    // 1. Unborn HEAD (`git init` with 0 commits)
    const unbornWs = await createTempQualityWorkspace({ initGit: true });
    workspaces.push(unbornWs);
    await unbornWs.writeRawFile('src/service.ts', 'export const greet = (name: string) => `hi ${name}`;\n');
    await unbornWs.writeRawFile(
      'src/service.test.ts',
      'import { greet } from "./service.js";\nconsole.assert(greet("kb") === "hi kb");\n',
    );

    const unbornOverview = await overviewHandler.execute(unbornWs.ctx, { query: { window: '30d' } });
    expect(unbornOverview.meta.isGitRepo).toBe(true);
    expect(unbornOverview.meta.headSha).toBeUndefined();
    expect(unbornOverview.trends).toEqual([]);
    expect(unbornOverview.metrics.prodLines).toBe(1);
    expect(unbornOverview.metrics.testLines).toBe(2);

    const unbornHotspots = await hotspotsHandler.execute(unbornWs.ctx, { query: { window: '30d', filter: 'all' } });
    expect(unbornHotspots.items.map((i) => i.path).sort()).toEqual(['src/service.test.ts', 'src/service.ts']);

    const unbornDiff = (await diffCommand.execute(
      unbornWs.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as QualityDiffResponse;
    expect(unbornDiff.passed).toBe(true);
    expect(unbornDiff.changedFilesChecked).toBe(2);

    // 2. Origin repo with 2 dated commits -> Shallow clone (`--depth=1`) AND linked Git worktree (`git worktree add`)
    const originWs = await createTempQualityWorkspace({ initGit: true });
    workspaces.push(originWs);
    await originWs.writeRawFile('src/math.ts', makeTsCodeLines(5, 'export const math_'));
    const tenDaysAgoIso = new Date(Date.now() - 10 * 86_400 * 1000).toISOString();
    originWs.git(['add', '.']);
    originWs.git(['commit', '-m', 'feat: commit 1'], {
      GIT_AUTHOR_DATE: tenDaysAgoIso,
      GIT_COMMITTER_DATE: tenDaysAgoIso,
    });
    const originFirstSha = originWs.git(['rev-parse', 'HEAD']).trim();

    await originWs.writeRawFile('src/math.ts', makeTsCodeLines(8, 'export const math_'));
    const fiveDaysAgoIso = new Date(Date.now() - 5 * 86_400 * 1000).toISOString();
    originWs.git(['add', '.']);
    originWs.git(['commit', '-m', 'feat: commit 2'], {
      GIT_AUTHOR_DATE: fiveDaysAgoIso,
      GIT_COMMITTER_DATE: fiveDaysAgoIso,
    });
    const originSecondSha = originWs.git(['rev-parse', 'HEAD']).trim();

    // Create shallow clone (`--depth=1`) via `file://` protocol
    const shallowParent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kb-quality-shallow-')));
    extraTempDirs.push(shallowParent);
    const shallowDir = path.join(shallowParent, 'clone');
    execFileSync('git', ['clone', '--depth=1', `file://${originWs.dir}`, shallowDir], { stdio: 'ignore' });

    const shallowWs = await createTempQualityWorkspace({ existingDir: shallowDir, initGit: false });
    workspaces.push(shallowWs);

    const shallowOverview = await overviewHandler.execute(shallowWs.ctx, { query: { window: '30d' } });
    expect(shallowOverview.meta.isGitRepo).toBe(true);
    expect(shallowOverview.meta.isShallowRepo).toBe(true);
    expect(shallowOverview.meta.headSha).toBe(originSecondSha);
    expect(shallowOverview.meta.availableCommitsInWindow).toBe(1);
    expect(shallowOverview.trends.length).toBeLessThanOrEqual(1);
    if (shallowOverview.trends.length === 1) {
      expect(shallowOverview.trends[0]).toMatchObject({ commitSha: originSecondSha, prodLines: 8 });
    }
    expect(shallowOverview.trends.some((t) => t.commitSha === originFirstSha)).toBe(false);
    expect(shallowOverview.metrics.prodLines).toBe(8);

    // Create linked Git worktree (`git worktree add`) where `.git` is a file (`gitdir: ...`)
    const wtParent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kb-quality-wt-')));
    extraTempDirs.push(wtParent);
    const wtDir = path.join(wtParent, 'linked-wt');
    originWs.git(['worktree', 'add', '-b', 'feat/in-worktree', wtDir]);

    const dotGitStat = await fs.stat(path.join(wtDir, '.git'));
    expect(dotGitStat.isFile()).toBe(true);

    const linkedWtWs = await createTempQualityWorkspace({ existingDir: wtDir, initGit: false });
    workspaces.push(linkedWtWs);
    await linkedWtWs.writeRawFile('src/extra.ts', makeTsCodeLines(4, 'export const extra_'));
    linkedWtWs.git(['add', 'src/extra.ts']);
    linkedWtWs.git(['commit', '-m', 'feat: worktree-only commit']);
    const wtCommitSha = linkedWtWs.git(['rev-parse', 'HEAD']).trim();

    const wtOverview = await overviewHandler.execute(linkedWtWs.ctx, { query: { window: '30d' } });
    expect(wtOverview.meta.isGitRepo).toBe(true);
    expect(wtOverview.meta.branch).toBe('feat/in-worktree');
    expect(wtOverview.meta.headSha).toBe(wtCommitSha);
    expect(wtOverview.metrics.prodLines).toBe(12);
    expect(wtOverview.trends.map((t) => ({ sha: t.commitSha, prodLines: t.prodLines }))).toEqual([
      { sha: originFirstSha, prodLines: 5 },
      { sha: originSecondSha, prodLines: 8 },
      { sha: wtCommitSha, prodLines: 12 },
    ]);

    // Verify original checkout remains 100% isolated on `main` at `originSecondSha` (8 prod lines, 2 trend points)!
    const originOverview = await overviewHandler.execute(originWs.ctx, { query: { window: '30d' } });
    expect(originOverview.meta.branch).toBe('main');
    expect(originOverview.meta.headSha).toBe(originSecondSha);
    expect(originOverview.metrics.prodLines).toBe(8);
    expect(originOverview.trends.map((t) => t.commitSha)).toEqual([originFirstSha, originSecondSha]);

    const wtDiff = (await diffCommand.execute(
      linkedWtWs.cliCtx,
      mockCLIInput({ flags: { base: 'main', json: true } }),
    )) as QualityDiffResponse;
    expect(wtDiff.passed).toBe(true);
    expect(wtDiff.mergeBaseSha).toBe(originSecondSha);
    expect(wtDiff.changedFilesChecked).toBe(1);
  });
});
