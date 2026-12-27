import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { platformFlowPolicies } from '../../../src/core/platform-flow-policy.mjs';

const publishPackagesProgrammatic = vi.fn();

vi.mock('../../../src/shared/publish-programmatic.js', () => ({
  publishPackagesProgrammatic: (...args: unknown[]) => publishPackagesProgrammatic(...args),
}));

vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn(),
    useEnv: vi.fn((name: string) => process.env[name]),
    useLoader: vi.fn(() => ({ start: vi.fn(), fail: vi.fn(), succeed: vi.fn() })),
  };
});

import { useConfig } from '@kb-labs/sdk';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import deliverCommand from '../../../src/cli/commands/deliver.js';
import { createCandidateBundle } from '../../../src/shared/candidate-bundle.js';
import type { CandidateGateProvenance } from '../../../src/core/delivery-policy.js';
import {
  createFixtureTarball,
  createLoopbackRegistry,
  installPathShim,
  type LoopbackServer,
} from '../helpers/fixture-helpers.js';

const stableDeliveryTargetName = platformFlowPolicies.platform.channelDeliveryTargets.stable;
const stableDeliveryTarget = platformFlowPolicies.platform.deliveryTargets[stableDeliveryTargetName];
if (!stableDeliveryTarget || stableDeliveryTarget.kind !== 'public') {
  throw new Error('Platform stable channel must declare a public delivery target');
}
const packageName = '@kb-labs/fixture';
const packageVersion = '1.0.0';
const tarball = 'kb-labs-fixture-1.0.0.tgz';

let root: string;
let trusted: { candidateId: string; commit: string; flow: string; version: string; expectedDigest: string };
let server: LoopbackServer;
let restorePath: () => void;
let registry: string;
let servedBytes: Buffer;
let metadataStatus = 200;
let headStatus = 200;
let packCallsLog: string;

function writeBundle(
  channel: 'canary' | 'stable' = 'canary',
  gate: CandidateGateProvenance = { policy: 'none', result: 'skipped' },
): void {
  const sourceDir = join(root, 'source');
  mkdirSync(sourceDir, { recursive: true });
  const tarballPath = join(sourceDir, tarball);
  createFixtureTarball(tarballPath, { name: packageName, version: packageVersion });
  const bytes = readFileSync(tarballPath);
  servedBytes = bytes;
  writeFileSync(join(sourceDir, 'manifest.json'), JSON.stringify([{
    name: packageName,
    version: packageVersion,
    tarball,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }]));
  const releaseIndexPath = join(root, 'release-index.json');
  writeFileSync(releaseIndexPath, JSON.stringify({ platforms: [{ id: 'platform', version: packageVersion }] }));
  const binariesDir = join(root, 'binaries');
  mkdirSync(binariesDir, { recursive: true });
  writeFileSync(join(binariesDir, 'executable'), 'binary');
  chmodSync(join(binariesDir, 'executable'), 0o700);
  const provenance = createCandidateBundle({
    candidateId: 'test-candidate',
    commit: '1234567890123456789012345678901234567890',
    flow: 'platform',
    version: packageVersion,
    channel,
    gate,
    workflowRunId: '1234',
    artifactsDir: sourceDir,
    releaseIndexPath,
    binariesDir,
    outputDir: join(root, 'bundle'),
  });
  trusted = {
    candidateId: 'test-candidate',
    commit: '1234567890123456789012345678901234567890',
    flow: 'platform',
    version: packageVersion,
    expectedDigest: provenance.bundleDigest,
  };
}

function readPackCalls(): string[][] {
  try {
    return readFileSync(packCallsLog, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as string[]);
  } catch {
    return [];
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'x241-deliver-'));
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
  packCallsLog = join(root, 'npm-pack-calls.jsonl');
  metadataStatus = 200;
  headStatus = 200;
  writeBundle();

  server = await createLoopbackRegistry((req, res) => {
    const reqUrl = req.url ?? '';
    if (req.method === 'HEAD' && reqUrl.toLowerCase() === '/@kb-labs%2ffixture/1.0.0') {
      res.writeHead(headStatus);
      res.end();
      return;
    }
    if (reqUrl === '/tarball.tgz') {
      if (metadataStatus !== 200) {
        res.writeHead(metadataStatus);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(servedBytes);
      return;
    }
    if (req.method === 'GET' && reqUrl.toLowerCase() === '/@kb-labs%2ffixture/1.0.0') {
      if (metadataStatus !== 200) {
        res.writeHead(metadataStatus);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ dist: { tarball: `${server.origin}/tarball.tgz` } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  registry = server.url;

  const servedTarballPath = join(root, 'source', tarball);
  restorePath = installPathShim(
    join(root, 'bin'),
    'npm',
    `
const { appendFileSync, copyFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'pack') {
  appendFileSync(${JSON.stringify(packCallsLog)}, JSON.stringify(args) + '\\n');
  const destIdx = args.indexOf('--pack-destination');
  const destDir = destIdx >= 0 ? args[destIdx + 1] : process.cwd();
  copyFileSync(${JSON.stringify(servedTarballPath)}, join(destDir, ${JSON.stringify(tarball)}));
  process.exit(0);
}
process.exit(1);
`,
  );

  vi.mocked(useConfig).mockResolvedValue({
    flows: {
      platform: {
        deliveryTargets: {
          local: { registry, kind: 'test' },
          npm: { registry, kind: 'public' },
        },
      },
    },
  } as never);

  publishPackagesProgrammatic.mockResolvedValue({
    results: [{ name: packageName, version: packageVersion, success: true }],
    published: [`${packageName}@${packageVersion}`],
    alreadyPublished: [],
    failed: [],
    skipped: [],
    errors: [],
  });
});

afterEach(async () => {
  restorePath();
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

describe('release:deliver candidate bundle', () => {
  // case: S-284.16
  it('dry-runs delivery after transport strips every executable permission', async () => {
    const normalize = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) normalize(path);
        else chmodSync(path, 0o644);
      }
    };
    normalize(join(root, 'bundle'));
    const { ui } = createCapturedUI();
    const result = await deliverCommand.execute(createMockContext({ ui, cwd: root }), mockCLIInput({ flags: {
      flow: 'platform', 'bundle-dir': 'bundle', 'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId, commit: trusted.commit, version: trusted.version,
      target: 'local', 'dry-run': true, json: true,
    } }));
    expect(result).toMatchObject({ success: true });
    expect(publishPackagesProgrammatic).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true, packageManager: 'npm' }));
    expect(readPackCalls()).toHaveLength(0);
    expect(statSync(join(root, 'bundle', 'binaries', 'executable')).mode & 0o777).toBe(0o700);
  });

  // case: S-284.1
  it('publishes the bundle tarballs to the configured registry after validating the bundle root', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: 'local',
      json: true,
    } }));

    expect(publishPackagesProgrammatic).toHaveBeenCalledWith(expect.objectContaining({
      registry,
      packages: [expect.objectContaining({
        name: packageName,
        version: packageVersion,
        tarballPath: join(root, 'bundle', 'npm', tarball),
      })],
    }));
    expect(readPackCalls()[0]).toEqual(expect.arrayContaining(['pack', `${packageName}@${packageVersion}`, '--registry', registry]));
    expect(result).toMatchObject({ success: true, registry });
  });

  // case: S-284.5
  it('refuses a canary bundle at a public target with the catalogued policy error', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: 'npm',
      json: true,
    } }));

    expect(result).toMatchObject({ ok: false, error: {
      code: 'KB_RELEASE_CANDIDATE_POLICY_REJECTED',
      hint: expect.stringContaining('--target local'),
    } });
    expect(publishPackagesProgrammatic).not.toHaveBeenCalled();
  });

  // case: S-284.5
  it('delivers a stable bundle with a passed release-case gate at a public target', async () => {
    rmSync(join(root, 'bundle'), { recursive: true, force: true });
    writeBundle('stable', { policy: 'release-cases', result: 'passed', runId: 'journey-run-17' });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: stableDeliveryTargetName,
      json: true,
    } }));

    expect(stableDeliveryTarget.registry).toBe('https://registry.npmjs.org');
    expect(result).toMatchObject({ success: true, registry });
    expect(publishPackagesProgrammatic).toHaveBeenCalledWith(expect.objectContaining({ registry }));
  });

  // case: S-284.5
  it('requires an explicit declared target and reports how to declare it', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      json: true,
    } }));

    expect(result).toMatchObject({ ok: false, error: {
      code: 'KB_RELEASE_DELIVERY_TARGET_INVALID',
      hint: expect.stringContaining('release.flows.platform.deliveryTargets'),
    } });
    expect(publishPackagesProgrammatic).not.toHaveBeenCalled();
  });

  // case: S-284.5
  it('refuses a target name that the flow did not declare', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: 'undeclared',
      json: true,
    } }));

    expect(result).toMatchObject({ ok: false, error: {
      code: 'KB_RELEASE_DELIVERY_TARGET_INVALID',
      hint: expect.stringContaining('deliveryTargets.undeclared'),
    } });
    expect(publishPackagesProgrammatic).not.toHaveBeenCalled();
  });

  // case: S-284.2
  it('treats an already-published version with identical bytes as idempotent success', async () => {
    publishPackagesProgrammatic.mockResolvedValueOnce({
      results: [{ name: packageName, version: packageVersion, success: true, alreadyPublished: true }],
      published: [],
      alreadyPublished: [`${packageName}@${packageVersion}`],
      failed: [],
      skipped: [],
      errors: [],
    });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: 'local',
      json: true,
    } }));

    expect(result).toMatchObject({ success: true, registry });
    expect(readPackCalls()).toHaveLength(1);
  });

  // case: S-284.2
  it('refuses an immutable version whose registry bytes differ from the candidate bundle', async () => {
    servedBytes = Buffer.from('different bytes');
    publishPackagesProgrammatic.mockResolvedValueOnce({
      results: [{ name: packageName, version: packageVersion, success: true, alreadyPublished: true }],
      published: [],
      alreadyPublished: [`${packageName}@${packageVersion}`],
      failed: [],
      skipped: [],
      errors: [],
    });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: 'local',
      json: true,
    } }));

    expect(result).toMatchObject({ ok: false, error: { code: 'KB_RELEASE_VERSION_CONFLICT' } });
    expect(readPackCalls()).toHaveLength(0);
  });

  // case: S-284.2
  it('refuses an already-published version when existing registry bytes cannot be verified', async () => {
    metadataStatus = 404;
    publishPackagesProgrammatic.mockResolvedValueOnce({
      results: [{ name: packageName, version: packageVersion, success: true, alreadyPublished: true }],
      published: [],
      alreadyPublished: [`${packageName}@${packageVersion}`],
      failed: [],
      skipped: [],
      errors: [],
    });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: 'local',
      json: true,
    } }));

    expect(result).toMatchObject({ ok: false, error: { code: 'KB_RELEASE_VERSION_CONFLICT' } });
    expect(readPackCalls()).toHaveLength(0);
  });

  // case: S-284.1
  it('reports missing registry credentials with the registry login and exact retry command', async () => {
    publishPackagesProgrammatic.mockResolvedValueOnce({
      results: [{
        name: packageName,
        version: packageVersion,
        success: false,
        error: 'No registry auth token found.',
        errorCode: 'E401',
        errorHint: 'Registry authentication failed.',
      }],
      published: [],
      alreadyPublished: [],
      failed: [`${packageName}@${packageVersion}`],
      skipped: [],
      errors: ['No registry auth token found.'],
    });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: 'platform',
      'bundle-dir': 'bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: 'local',
      json: true,
    } }));

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: expect.stringContaining(`${packageName}@${packageVersion}`),
        hint: expect.stringContaining(`npm adduser --registry "${registry}" --auth-type=legacy`),
      },
    });
    expect(readPackCalls()).toHaveLength(0);
  });

  // case: S-284.1
  it('rejects a bundle whose recomputed seal differs from the hosted trust anchor before running a command', async () => {
    const attackerDir = join(root, 'attacker-source');
    mkdirSync(attackerDir);
    const attackerTarball = join(attackerDir, tarball);
    createFixtureTarball(attackerTarball, {
      name: packageName,
      version: packageVersion,
      files: { 'dist/index.js': 'export const attacker = true;\n' },
    });
    const attackerBytes = readFileSync(attackerTarball);
    writeFileSync(join(attackerDir, 'manifest.json'), JSON.stringify([{
      name: packageName,
      version: packageVersion,
      tarball,
      sha256: createHash('sha256').update(attackerBytes).digest('hex'),
    }]));
    const indexPath = join(root, 'attacker-index.json');
    writeFileSync(indexPath, JSON.stringify({ platforms: [{ id: 'platform', version: packageVersion }] }));
    createCandidateBundle({
      candidateId: trusted.candidateId,
      commit: trusted.commit,
      flow: trusted.flow,
      version: trusted.version,
      channel: 'canary',
      gate: { policy: 'none', result: 'skipped' },
      workflowRunId: '1234',
      artifactsDir: attackerDir,
      releaseIndexPath: indexPath,
      outputDir: join(root, 'attacker-bundle'),
    });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
      flow: trusted.flow,
      'bundle-dir': 'attacker-bundle',
      'expected-digest': trusted.expectedDigest,
      'candidate-id': trusted.candidateId,
      commit: trusted.commit,
      version: trusted.version,
      target: 'local',
      json: true,
    } }));

    expect(result).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
    expect(publishPackagesProgrammatic).not.toHaveBeenCalled();
    expect(readPackCalls()).toHaveLength(0);
  });

  // case: S-284.1
  it('refuses a shell metacharacter tarball path without invoking publish or exposing the registry token', async () => {
    const sentinel = 'x241-registry-token-sentinel';
    const npmDir = join(root, 'bundle', 'npm');
    const maliciousTarball = 'kb-labs-fixture-1.0.0.tgz;printenv NODE_AUTH_TOKEN > x241-token-leak';
    const originalTarball = join(npmDir, tarball);
    const bytes = readFileSync(originalTarball);
    writeFileSync(join(npmDir, maliciousTarball), bytes);
    const manifestPath = join(npmDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Array<{ tarball: string; sha256: string }>;
    manifest[0]!.tarball = maliciousTarball;
    manifest[0]!.sha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    rmSync(originalTarball);
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });
    const previousToken = process.env.NODE_AUTH_TOKEN;
    process.env.NODE_AUTH_TOKEN = sentinel;

    let result: Awaited<ReturnType<typeof deliverCommand.execute>>;
    try {
      result = await deliverCommand.execute(ctx as never, mockCLIInput({ flags: {
        flow: trusted.flow,
        'bundle-dir': 'bundle',
        'expected-digest': trusted.expectedDigest,
        'candidate-id': trusted.candidateId,
        commit: trusted.commit,
        version: trusted.version,
        target: 'local',
        json: true,
      } }));
    } finally {
      if (previousToken === undefined) delete process.env.NODE_AUTH_TOKEN;
      else process.env.NODE_AUTH_TOKEN = previousToken;
    }

    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('digest') } });
    expect(publishPackagesProgrammatic).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(sentinel);
    const files = readdirSync(root, { recursive: true, withFileTypes: true });
    expect(files.some(entry => entry.name === 'x241-token-leak')).toBe(false);
    for (const entry of files) {
      if (!entry.isFile()) continue;
      expect(readFileSync(join(entry.parentPath, entry.name)).toString()).not.toContain(sentinel);
    }
  });
});
