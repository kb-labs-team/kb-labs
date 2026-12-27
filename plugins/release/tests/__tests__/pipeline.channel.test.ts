import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import { runReleasePipeline } from '../../src/core/pipeline.js';
import type { PackagePublisher, PublishablePackage, PublishResult } from '../../src/core/types';
import {
  createFixtureTarball,
  createLoopbackRegistry,
  initTempGitRepo,
  installPathShim,
  type LoopbackServer,
  type TempGitRepo,
} from './helpers/fixture-helpers.js';

const testShell = { async exec() { return { code: 0, stdout: '', stderr: '', ok: true }; } };

function makePublisherSpy(): PackagePublisher & { calls: Array<{ packages: PublishablePackage[]; options: { dryRun?: boolean; access?: string; tag?: string; registry?: string } }> } {
  const calls: Array<{ packages: PublishablePackage[]; options: { dryRun?: boolean; access?: string; tag?: string; registry?: string } }> = [];
  return {
    calls,
    async publish(packages, options): Promise<PublishResult> {
      calls.push({ packages, options });
      return {
        published: packages.map(p => `${p.name}@${p.version}`),
        alreadyPublished: [],
        failed: [],
        skipped: [],
        errors: [],
      };
    },
  };
}

describe('runReleasePipeline — channel behavior', () => {
  let repo: TempGitRepo;
  let registryServer: LoopbackServer;
  let shimDir: string;
  let restorePath: () => void;

  beforeEach(async () => {
    repo = initTempGitRepo('kb-pipeline-channel-test-', {
      withRemote: true,
      packages: [{ dir: 'packages/alpha', name: '@scope/alpha', version: '1.0.0' }],
    });

    shimDir = mkdtempSync(join(tmpdir(), 'kb-pipeline-npm-shim-'));
    const tgzFixture = join(shimDir, 'scope-alpha-1.0.1.tgz');
    createFixtureTarball(tgzFixture, { name: '@scope/alpha', version: '1.0.1' });

    restorePath = installPathShim(
      shimDir,
      'npm',
      `
const { copyFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'pack') {
  const destIdx = args.indexOf('--pack-destination');
  const destDir = destIdx >= 0 ? args[destIdx + 1] : process.cwd();
  copyFileSync(${JSON.stringify(tgzFixture)}, join(destDir, 'scope-alpha-1.0.1.tgz'));
  process.exit(0);
}
process.exit(1);
`,
    );

    registryServer = await createLoopbackRegistry((req, res) => {
      if (req.url === '/-/whoami') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ username: 'test-user' }));
        return;
      }
      if (req.method === 'HEAD' && req.url?.toLowerCase() === '/@scope%2falpha/1.0.1') {
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    process.env['NPM_TOKEN'] = 'test-token';
  });

  afterEach(async () => {
    restorePath();
    await registryServer.close();
    rmSync(shimDir, { recursive: true, force: true });
    repo.cleanup();
    delete process.env['NPM_TOKEN'];
  });

  it('stable: publishes with tag=latest, bumps package.json, and commits/tags git', async () => {
    const publisher = makePublisherSpy();
    const result = await runReleasePipeline({
      cwd: repo.root,
      repoRoot: repo.root,
      scopeCwd: repo.root,
      shell: testShell,
      config: { bump: 'patch', registry: registryServer.url },
      skipChecks: true,
      skipBuild: true,
      skipVerify: true,
      publisher,
    });

    expect(result.success).toBe(true);
    expect(result.plan.channel).toBe('stable');
    expect(publisher.calls).toHaveLength(1);
    expect(publisher.calls[0]!.options.tag).toBe('latest');

    const pkgJson = JSON.parse(readFileSync(join(repo.root, 'packages', 'alpha', 'package.json'), 'utf-8'));
    expect(pkgJson.version).toBe('1.0.1');

    const tags = execSync('git tag', { cwd: repo.root }).toString();
    expect(tags).toContain('release-v1.0.1');
  });

  it('canary: publishes with tag=canary, never bumps package.json, and skips git entirely', async () => {
    const publisher = makePublisherSpy();
    const result = await runReleasePipeline({
      cwd: repo.root,
      repoRoot: repo.root,
      scopeCwd: repo.root,
      shell: testShell,
      config: { bump: 'patch', channel: 'canary', publish: { npmRegistry: registryServer.url } },
      skipChecks: true,
      skipBuild: true,
      skipVerify: true,
      publisher,
    });

    expect(result.success).toBe(true);
    expect(result.plan.channel).toBe('canary');
    expect(publisher.calls).toHaveLength(1);
    expect(publisher.calls[0]!.options.tag).toBe('canary');
    const shortSha = execSync('git rev-parse --short HEAD', { cwd: repo.root }).toString().trim();
    const canaryIdentifier = /^0\d+$/.test(shortSha) ? `sha${shortSha}` : shortSha;
    expect(publisher.calls[0]!.packages[0]!.version).toBe(`1.0.1-canary.${canaryIdentifier}`);

    const pkgJson = JSON.parse(readFileSync(join(repo.root, 'packages', 'alpha', 'package.json'), 'utf-8'));
    expect(pkgJson.version).toBe('1.0.0');

    const tags = execSync('git tag', { cwd: repo.root }).toString();
    expect(tags).not.toContain('canary');

    expect(existsSync(join(repo.root, 'packages', 'alpha', 'CHANGELOG.md'))).toBe(false);
  });

  it('skipPublish: never calls the publisher, but still bumps package.json and commits/tags git', async () => {
    const publisher = makePublisherSpy();
    delete process.env['NPM_TOKEN'];

    const result = await runReleasePipeline({
      cwd: repo.root,
      repoRoot: repo.root,
      scopeCwd: repo.root,
      shell: testShell,
      config: { bump: 'patch', registry: 'http://127.0.0.1:1' },
      skipChecks: true,
      skipBuild: true,
      skipVerify: true,
      skipPublish: true,
      publisher,
    });

    expect(result.success).toBe(true);
    expect(publisher.calls).toHaveLength(0);

    const pkgJson = JSON.parse(readFileSync(join(repo.root, 'packages', 'alpha', 'package.json'), 'utf-8'));
    expect(pkgJson.version).toBe('1.0.1');

    const tags = execSync('git tag', { cwd: repo.root }).toString();
    expect(tags).toContain('release-v1.0.1');

    expect(result.report.result.published ?? []).toHaveLength(0);
    expect(result.report.result.skipped ?? []).toContain('@scope/alpha@1.0.1 (prepared, not published)');
  });
});
