import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createCandidateBundle } from '../../../plugins/release/dist/shared/candidate-bundle.js';
import { platformFlowPolicies } from '../../../plugins/release/src/core/platform-flow-policy.mjs';
import { createMarketplaceReleaseManifest } from '../../../tools/kb-create/scripts/marketplace-release-artifact.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
let moduleBuild = 0;

test('keeps candidate and Marketplace verification before registry and binary channel transitions', () => {
  const source = readFileSync(resolve(root, '.kb/workflows/scripts/promote-release-channel.mjs'), 'utf8');
  const steps = [
    'const verified = verifyCandidateBundle(bundle',
    'const marketplace = await verifyMarketplaceCandidateRegistry({',
    'expectedRegistry: registry,',
    'transitionRegistryTags({',
    "if (flow === 'platform') promoteBinaryChannel(bundle",
  ].map(marker => source.indexOf(marker));
  assert.ok(steps.every(index => index >= 0), 'all verification and transition stages are present');
  assert.deepEqual(steps, [...steps].sort((a, b) => a - b),
    'candidate identity and Marketplace registry verification precede tags, which precede GitHub Release');
});

function copyScratchRelease(temp, policyText) {
  const packageRoot = join(temp, 'plugins/release');
  const sourceRoot = join(packageRoot, 'src');
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  mkdirSync(join(sourceRoot, 'core'), { recursive: true });
  mkdirSync(join(sourceRoot, 'shared'), { recursive: true });
  writeFileSync(join(sourceRoot, 'core/platform-flow-policy.mjs'), policyText);
  cpSync(resolve(root, 'plugins/release/src/core/delivery-policy.ts'), join(sourceRoot, 'core/delivery-policy.ts'));
  cpSync(resolve(root, 'plugins/release/src/core/candidate-identity.ts'), join(sourceRoot, 'core/candidate-identity.ts'));
  cpSync(resolve(root, 'plugins/release/src/shared/candidate-bundle.ts'), join(sourceRoot, 'shared/candidate-bundle.ts'));
  const built = spawnSync(resolve(root, 'node_modules/.bin/tsup'), [
    'src/shared/candidate-bundle.ts', '--format', 'esm', '--platform', 'node', '--out-dir', 'dist/shared', '--no-splitting',
  ], { cwd: packageRoot, encoding: 'utf8' });
  assert.equal(built.status, 0, `${built.stdout}\n${built.stderr}`);
  return {
    packageRoot,
    policyPath: join(sourceRoot, 'core/platform-flow-policy.mjs'),
    verifierPath: join(packageRoot, 'dist/shared/candidate-bundle.js'),
  };
}

async function makeScratchBundle(verifierPath, temp, gate, channel = 'stable', candidateId = 'stable-candidate') {
  const { createCandidateBundle } = await import(`${pathToFileURL(verifierPath).href}?build=${moduleBuild++}`);
  const source = join(temp, 'source');
  mkdirSync(source, { recursive: true });
  const tarball = 'kb-labs-fixture-1.0.0.tgz';
  const bytes = 'fixture';
  writeFileSync(join(source, tarball), bytes);
  writeFileSync(join(source, 'manifest.json'), JSON.stringify([{
    name: '@kb-labs/fixture', version: '1.0.0', tarball,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }]));
  const indexPath = join(temp, 'release-index.json');
  writeFileSync(indexPath, JSON.stringify({ platforms: [{ id: 'platform', version: '1.0.0' }] }));
  const bundle = join(temp, `${channel}-bundle`);
  const provenance = createCandidateBundle({
    candidateId, commit: '1234567890123456789012345678901234567890',
    flow: 'platform', version: '1.0.0', channel, gate, workflowRunId: '1234',
    artifactsDir: source, releaseIndexPath: indexPath, outputDir: bundle,
  });
  return { bundle, provenance };
}

function makePackageTarball({ root, outputDir, name, version, files = {} }) {
  const packageRoot = join(root, `package-${name.replaceAll('/', '-')}`);
  mkdirSync(join(packageRoot, 'package'), { recursive: true });
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(packageRoot, 'package', 'package.json'), JSON.stringify({ name, version }));
  for (const [file, contents] of Object.entries(files)) {
    const destination = join(packageRoot, 'package', file);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, typeof contents === 'string' ? contents : JSON.stringify(contents));
  }
  const tarball = `${name.split('/').at(-1)}-${version}.tgz`;
  const tarballPath = join(outputDir, tarball);
  spawnSync('tar', ['-czf', tarballPath, '-C', packageRoot, 'package'], { encoding: 'utf8' });
  return { tarball, tarballPath, bytes: readFileSync(tarballPath) };
}

function spawnCapture(command, args, options, timeoutMs = 30_000) {
  return new Promise(resolve => {
    const child = spawn(command, args, { ...options, detached: process.platform !== 'win32' });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch { /* the child may have exited at the deadline */ }
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      clearTimeout(timer);
      resolve({ status: null, error, stdout, stderr, timedOut });
    });
    child.on('close', status => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

test('delivery and promotion follow the scratch declaration for stable gate and target policy', async () => {
  const stableTargetName = platformFlowPolicies.platform.channelDeliveryTargets.stable;
  const stableTarget = platformFlowPolicies.platform.deliveryTargets[stableTargetName];
  assert.equal(stableTargetName, 'kblabs');
  assert.deepEqual(stableTarget, { registry: 'https://npm.kblabs.ru', kind: 'public' });

  const temp = mkdtempSync(join(tmpdir(), 'x245-policy-mutation-'));
  try {
    const originalPolicy = readFileSync(resolve(root, 'plugins/release/src/core/platform-flow-policy.mjs'), 'utf8');
    const ungatedPolicy = originalPolicy
      .replace("stable: { policy: 'release-cases' }", "stable: { policy: 'none' }")
      .replace("stable: 'kblabs'", "stable: 'local'");
    assert.notEqual(ungatedPolicy, originalPolicy, 'scratch mutation must change stable gate and target declarations');
    assert.match(ungatedPolicy, /stable: 'local'/, 'scratch mutation must change the declared stable delivery target');
    const scratch = copyScratchRelease(temp, ungatedPolicy);
    const skipped = await makeScratchBundle(scratch.verifierPath, temp, { policy: 'none', result: 'skipped' });
    const verifierUrl = `${pathToFileURL(scratch.verifierPath).href}?build=${moduleBuild++}`;
    let { verifyCandidateBundle } = await import(verifierUrl);
    const trust = {
      candidateId: 'stable-candidate', commit: skipped.provenance.commit, flow: 'platform',
      version: '1.0.0', expectedDigest: skipped.provenance.bundleDigest,
    };
    assert.doesNotThrow(() => verifyCandidateBundle(skipped.bundle, trust, { targetKind: 'test' }));
    assert.throws(
      () => verifyCandidateBundle(skipped.bundle, trust, { targetKind: 'public' }),
      /Public delivery requires a channel with a passed release-case gate/,
    );

    const gatedPolicy = ungatedPolicy.replace("stable: { policy: 'none' }", "stable: { policy: 'release-cases' }");
    writeFileSync(scratch.policyPath, gatedPolicy);
    const rebuilt = spawnSync(resolve(root, 'node_modules/.bin/tsup'), [
      'src/shared/candidate-bundle.ts', '--format', 'esm', '--platform', 'node', '--out-dir', 'dist/shared', '--no-splitting',
    ], { cwd: scratch.packageRoot, encoding: 'utf8' });
    assert.equal(rebuilt.status, 0, `${rebuilt.stdout}\n${rebuilt.stderr}`);
    ({ verifyCandidateBundle } = await import(`${pathToFileURL(scratch.verifierPath).href}?build=${moduleBuild++}`));
    assert.throws(
      () => verifyCandidateBundle(skipped.bundle, trust, { targetKind: 'test' }),
      /gate policy differs from the release flow declaration/,
    );

    const scriptDir = join(temp, '.kb/workflows/scripts');
    mkdirSync(scriptDir, { recursive: true });
    const promotionScript = join(scriptDir, 'promote-release-channel.mjs');
    cpSync(resolve(root, '.kb/workflows/scripts/promote-release-channel.mjs'), promotionScript);
    cpSync(resolve(root, '.kb/workflows/scripts/registry-tag-transition.mjs'), join(scriptDir, 'registry-tag-transition.mjs'));
    const fakeBin = join(temp, 'bin');
    mkdirSync(fakeBin);
    const gh = join(fakeBin, 'gh');
    writeFileSync(gh, `#!/usr/bin/env node\nconst fs=require('node:fs');const args=process.argv.slice(2);if(args[0]==='run'&&args[1]==='download'){fs.cpSync(process.env.PROMOTION_FIXTURE,args[args.indexOf('--dir')+1],{recursive:true});process.exit(0)}if(args[0]==='release')process.exit(0);process.exit(2)\n`);
    chmodSync(gh, 0o755);
    const npm = join(fakeBin, 'npm');
    writeFileSync(npm, '#!/usr/bin/env node\nif(process.argv.includes("view"))process.stdout.write("{}\\n");\n');
    chmodSync(npm, 0o755);
    const pnpm = join(fakeBin, 'pnpm');
    writeFileSync(pnpm, '#!/bin/sh\nexit 0\n');
    chmodSync(pnpm, 0o755);
    const promoted = spawnSync(process.execPath, [promotionScript,
      '--candidate-run-id', '17', '--candidate-id', 'stable-candidate', '--flow', 'platform',
      '--version', '1.0.0', '--channel', 'stable', '--commit', skipped.provenance.commit,
      '--expected-digest', skipped.provenance.bundleDigest,
    ], {
      cwd: temp,
      encoding: 'utf8',
      env: {
        ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, PROMOTION_FIXTURE: skipped.bundle,
        NPM_TOKEN: 'test-token', GITHUB_REPOSITORY: 'fixture/repo',
      },
    });
    assert.notEqual(promoted.status, 0);
    assert.match(`${promoted.stdout}${promoted.stderr}`, /gate policy differs from the release flow declaration/);
    assert.doesNotMatch(promoted.stdout, /"promoted":true/);

    const canary = await makeScratchBundle(scratch.verifierPath, temp, { policy: 'none', result: 'skipped' }, 'canary', 'canary-candidate');
    const canaryPromotion = spawnSync(process.execPath, [promotionScript,
      '--candidate-run-id', '18', '--candidate-id', 'canary-candidate', '--flow', 'platform',
      '--version', '1.0.0', '--channel', 'stable', '--commit', canary.provenance.commit,
      '--expected-digest', canary.provenance.bundleDigest,
    ], {
      cwd: temp,
      encoding: 'utf8',
      env: {
        ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, PROMOTION_FIXTURE: canary.bundle,
        NPM_TOKEN: 'test-token', GITHUB_REPOSITORY: 'fixture/repo',
      },
    });
    assert.notEqual(canaryPromotion.status, 0);
    assert.match(`${canaryPromotion.stdout}${canaryPromotion.stderr}`, /Candidate channel canary does not match promotion channel stable/);
    assert.doesNotMatch(canaryPromotion.stdout, /"promoted":true/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('platform promotion uses npm against the local policy registry before uploading its binary pointer', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'platform-promotion-local-registry-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const version = '2.1.0-canary.123456789';
  const candidateId = 'local-candidate';
  const commit = 'c'.repeat(40);
  const candidate = { id: candidateId, commitSha: commit, runId: '987654321', platformVersion: version };
  const adapterName = '@kb-labs/adapters-fs';
  const coreName = '@kb-labs/core-runtime';
  const eventsFile = join(temp, 'side-effects.log');
  const packages = new Map();
  const requests = [];
  const registryTagWrites = [];
  let registry;

  const server = createServer((request, response) => {
    const requestPath = decodeURIComponent(new URL(request.url, registry).pathname).replace(/^\/+/, '');
    const pathname = requestPath.replace(/^mismatch\//, '');
    requests.push(`${request.method} ${requestPath}`);
    const distTagsPath = /^-\/package\/(.+)\/dist-tags$/.exec(pathname);
    if (request.method === 'GET' && distTagsPath) {
      const packageRecord = packages.get(distTagsPath[1]);
      if (!packageRecord) { response.writeHead(404).end(); return; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(packageRecord.tags));
      return;
    }
    const tagPath = /^-\/package\/(.+)\/dist-tags\/([^/]+)$/.exec(pathname);
    if (request.method === 'PUT' && tagPath) {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const packageRecord = packages.get(tagPath[1]);
        if (!packageRecord) { response.writeHead(404).end(); return; }
        let packageVersion;
        try { packageVersion = JSON.parse(body); } catch { packageVersion = body; }
        packageRecord.tags[tagPath[2]] = packageVersion;
        registryTagWrites.push(`${tagPath[1]}@${packageVersion} ${tagPath[2]}`);
        appendFileSync(eventsFile, `npm-dist-tag ${tagPath[1]}@${packageVersion} ${tagPath[2]}\n`);
        response.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
      return;
    }
    if (pathname.startsWith('files/')) {
      const key = pathname.slice('files/'.length);
      const record = [...packages.entries()].find(([name, value]) => key === `${name}@${value.version}`)?.[1];
      if (!record) { response.writeHead(404).end(); return; }
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(record.bytes);
      return;
    }
    const tarballRecord = [...packages.entries()].find(([name, record]) =>
      pathname === `${name}/-/${name.split('/').at(-1)}-${record.version}.tgz`);
    if (tarballRecord) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarballRecord[1].bytes);
      return;
    }

    const entry = [...packages.entries()].find(([name]) => pathname === name || pathname.startsWith(`${name}/`));
    if (!entry || request.method !== 'GET') { response.writeHead(404).end(); return; }
    const [name, record] = entry;
    const suffix = pathname.slice(name.length).replace(/^\//, '');
    const packageMetadata = {
      name,
      'dist-tags': record.tags,
      versions: {
        [record.version]: {
          name,
          version: record.version,
          dist: { tarball: `${registry}/files/${encodeURIComponent(`${name}@${record.version}`)}` },
        },
      },
    };
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      suffix && suffix !== name ? JSON.stringify(packageMetadata.versions[record.version]) : JSON.stringify(packageMetadata),
    );
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); });
  registry = `http://127.0.0.1:${server.address().port}`;

  const sourceRoot = join(temp, 'candidate-source');
  const platformPackage = makePackageTarball({ root: join(temp, 'candidate-package-sources'), outputDir: sourceRoot, name: coreName, version });
  const platformManifest = [{ name: coreName, version, tarball: platformPackage.tarball,
    sha256: createHash('sha256').update(platformPackage.bytes).digest('hex') }];
  writeFileSync(join(sourceRoot, 'manifest.json'), JSON.stringify(platformManifest));
  const releaseIndex = join(temp, 'release-index.json');
  writeFileSync(releaseIndex, JSON.stringify({ platforms: [{ id: 'platform', version }] }));
  const bundleDir = join(temp, 'release-candidate');
  packages.set(coreName, { version, bytes: platformPackage.bytes, tags: { latest: version } });

  const marketplaceDir = join(temp, 'marketplace-candidate');
  const adapter = makePackageTarball({
    root: temp,
    outputDir: marketplaceDir,
    name: adapterName,
    version: '1.2.3',
    files: {
      'dist/manifest.json': { schema: 'kb.adapter/1', id: 'fs-storage', implements: 'IStorage', defaultFor: { storage: [] } },
    },
  });
  const adapterManifest = [{ name: adapterName, version: '1.2.3', tarball: adapter.tarball,
    sha256: createHash('sha256').update(adapter.bytes).digest('hex') }];
  writeFileSync(join(marketplaceDir, 'manifest.json'), JSON.stringify(adapterManifest));
  const releaseConfig = {
    profiles: [{ id: 'default', products: { release: { flows: { platform: { platformMembers: [coreName] } } } } }],
    platform: { adapters: { storage: adapterName } },
    marketplace: { sources: [{ kind: 'npm', url: 'https://npm.kblabs.ru' }], packages: [adapterName] },
  };
  const configDir = join(temp, 'tools/kb-create/config');
  mkdirSync(configDir, { recursive: true });
  const releaseConfigPath = join(configDir, 'platform-release.jsonc');
  writeFileSync(releaseConfigPath, JSON.stringify(releaseConfig));
  const marketplaceManifestPath = join(marketplaceDir, 'marketplace-release-manifest.json');
  createMarketplaceReleaseManifest({
    artifactsDir: marketplaceDir,
    config: { marketplacePackages: [adapterName], marketplacePlugins: [], marketplaceSources: releaseConfig.marketplace.sources,
      adapters: releaseConfig.platform.adapters },
    candidate,
    outputPath: marketplaceManifestPath,
  });
  const provenance = createCandidateBundle({
    candidateId,
    commit,
    flow: 'platform',
    version,
    channel: 'canary',
    gate: { policy: 'none', result: 'skipped' },
    workflowRunId: candidate.runId,
    artifactsDir: sourceRoot,
    releaseIndexPath: releaseIndex,
    outputDir: bundleDir,
    marketplaceArtifactsDir: marketplaceDir,
  });
  packages.set(adapterName, { version: '1.2.3', bytes: adapter.bytes, tags: { latest: '1.2.3' } });

  const fixtureScriptDir = join(temp, '.kb/workflows/scripts');
  mkdirSync(fixtureScriptDir, { recursive: true });
  mkdirSync(join(temp, 'plugins/release/src/core'), { recursive: true });
  symlinkSync(resolve(root, 'plugins/release/dist'), join(temp, 'plugins/release/dist'), 'dir');
  const policySource = readFileSync(resolve(root, 'plugins/release/src/core/platform-flow-policy.mjs'), 'utf8');
  const fixturePolicy = policySource.replace('http://127.0.0.1:4873', registry);
  assert.notEqual(fixturePolicy, policySource, 'fixture policy points only to the loopback registry created by this test');
  writeFileSync(join(temp, 'plugins/release/src/core/platform-flow-policy.mjs'), fixturePolicy);
  mkdirSync(join(temp, 'tools/kb-create'), { recursive: true });
  symlinkSync(resolve(root, 'tools/kb-create/scripts'), join(temp, 'tools/kb-create/scripts'), 'dir');
  const promotionScript = join(fixtureScriptDir, 'promote-release-channel.mjs');
  cpSync(resolve(root, '.kb/workflows/scripts/promote-release-channel.mjs'), promotionScript);
  cpSync(resolve(root, '.kb/workflows/scripts/registry-tag-transition.mjs'), join(fixtureScriptDir, 'registry-tag-transition.mjs'));
  const fakeBin = join(temp, 'bin');
  mkdirSync(fakeBin);
  const gh = join(fakeBin, 'gh');
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'run' && args[1] === 'download') {
  const name = args[args.indexOf('--name') + 1];
  const source = name.startsWith('release-candidate-') ? process.env.TEST_CANDIDATE_DIR : process.env.TEST_MARKETPLACE_DIR;
  fs.cpSync(source, args[args.indexOf('--dir') + 1], { recursive: true });
  process.exit(0);
}
if (args[0] === 'release' && args[1] === 'view') {
  fs.appendFileSync(process.env.TEST_EVENTS_FILE, 'gh-release-view ' + args[2] + '\\n');
  process.exit(0);
}
if (args[0] === 'release' && args[1] === 'upload') {
  const pointer = JSON.parse(fs.readFileSync(args[3], 'utf8'));
  fs.appendFileSync(process.env.TEST_EVENTS_FILE, 'gh-binary-pointer ' + pointer.channel + ' ' + pointer.candidateId + '\\n');
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });
  const pnpm = join(fakeBin, 'pnpm');
  writeFileSync(pnpm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const result = await spawnCapture(process.execPath, [promotionScript,
    '--candidate-run-id', candidate.runId, '--candidate-id', candidateId, '--flow', 'platform',
    '--version', version, '--channel', 'canary', '--commit', commit,
    '--expected-digest', provenance.bundleDigest, '--repository', 'fixture/repo'], {
    cwd: temp,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      HOME: join(temp, 'home'),
      NPM_CONFIG_CACHE: join(temp, 'npm-cache'),
      NPM_CONFIG_UPDATE_NOTIFIER: 'false',
      NPM_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'fixture/repo',
      TEST_CANDIDATE_DIR: bundleDir,
      TEST_MARKETPLACE_DIR: marketplaceDir,
      TEST_EVENTS_FILE: eventsFile,
    },
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}${result.error?.message ?? ''}\nRequests: ${requests.join(', ')}`);
  assert.equal(result.timedOut, false, 'promotion subprocess completed within the test deadline');
  assert.match(result.stdout, /"npmTag":"canary","promoted":true/);
  assert.equal(packages.get(coreName).tags.canary, version);
  assert.equal(packages.get(adapterName).tags.canary, '1.2.3');
  const events = readFileSync(eventsFile, 'utf8').trim().split('\n');
  assert.deepEqual(events, [
    `npm-dist-tag ${coreName}@${version} canary`,
    `npm-dist-tag ${adapterName}@1.2.3 canary`,
    `gh-release-view v${version}-binaries`,
    `gh-release-view binaries-canary`,
    `gh-binary-pointer canary ${candidateId}`,
  ]);

  await t.test('rejects a Marketplace manifest that differs from the trusted candidate bundle before writes', async () => {
    assert.equal(platformFlowPolicies.platform.channelDeliveryTargets.stable, 'kblabs');
    assert.deepEqual(platformFlowPolicies.platform.deliveryTargets.kblabs,
      { registry: 'https://npm.kblabs.ru', kind: 'public' });
    const priorTags = JSON.stringify([...packages].map(([name, record]) => [name, record.tags]));
    const mismatchRegistry = `${registry}/mismatch`;
    releaseConfig.marketplace.sources = [{ kind: 'npm', url: mismatchRegistry }];
    writeFileSync(releaseConfigPath, JSON.stringify(releaseConfig));
    rmSync(marketplaceManifestPath);
    createMarketplaceReleaseManifest({
      artifactsDir: marketplaceDir,
      config: { marketplacePackages: [adapterName], marketplacePlugins: [], marketplaceSources: releaseConfig.marketplace.sources,
        adapters: releaseConfig.platform.adapters },
      candidate,
      outputPath: marketplaceManifestPath,
    });
    writeFileSync(eventsFile, '');
    requests.length = 0;
    registryTagWrites.length = 0;

    const rejected = await spawnCapture(process.execPath, [promotionScript,
      '--candidate-run-id', candidate.runId, '--candidate-id', candidateId, '--flow', 'platform',
      '--version', version, '--channel', 'canary', '--commit', commit,
      '--expected-digest', provenance.bundleDigest, '--repository', 'fixture/repo'], {
      cwd: temp,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        HOME: join(temp, 'home'),
        NPM_CONFIG_CACHE: join(temp, 'npm-cache'),
        NPM_CONFIG_UPDATE_NOTIFIER: 'false',
        NPM_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'fixture/repo',
        TEST_CANDIDATE_DIR: bundleDir,
        TEST_MARKETPLACE_DIR: marketplaceDir,
        TEST_EVENTS_FILE: eventsFile,
      },
    });

    assert.notEqual(rejected.status, 0, rejected.stdout);
    assert.match(rejected.stderr, /Marketplace artifact marketplace-release-manifest.json differs from its manifest in the trusted candidate bundle/);
    assert.equal(rejected.timedOut, false);
    assert.deepEqual(registryTagWrites, [], 'a detached Marketplace manifest is rejected before npm dist-tag writes');
    assert.deepEqual(JSON.stringify([...packages].map(([name, record]) => [name, record.tags])), priorTags,
      'registry tags remain unchanged');
    assert.equal(readFileSync(eventsFile, 'utf8'), '', 'GitHub binary pointer upload does not run');
  });
});

test('promotion refuses a canary candidate when the requested channel is stable', () => {
  const temp = mkdtempSync(join(tmpdir(), 'x245-promote-test-'));
  try {
    const source = join(temp, 'source');
    mkdirSync(source);
    const tarball = 'kb-labs-fixture-1.0.0.tgz';
    const bytes = 'fixture';
    writeFileSync(join(source, tarball), bytes);
    writeFileSync(join(source, 'manifest.json'), JSON.stringify([{
      name: '@kb-labs/fixture',
      version: '1.0.0',
      tarball,
      sha256: 'sha256-placeholder',
    }]));
    const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
    manifest[0].sha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(source, 'manifest.json'), JSON.stringify(manifest));
    const indexPath = join(temp, 'release-index.json');
    writeFileSync(indexPath, JSON.stringify({ platforms: [{ id: 'platform', version: '1.0.0' }] }));
    const bundle = join(temp, 'bundle');
    const provenance = createCandidateBundle({
      candidateId: 'test-candidate',
      commit: '1234567890123456789012345678901234567890',
      flow: 'platform',
      version: '1.0.0',
      channel: 'canary',
      gate: { policy: 'none', result: 'skipped' },
      workflowRunId: '1234',
      artifactsDir: source,
      releaseIndexPath: indexPath,
      outputDir: bundle,
    });
    const fakeBin = join(temp, 'bin');
    mkdirSync(fakeBin);
    const gh = join(fakeBin, 'gh');
    writeFileSync(gh, `#!/usr/bin/env node\nconst fs=require('node:fs');const path=require('node:path');const args=process.argv.slice(2);if(args[0]==='run'&&args[1]==='download'){const dir=args[args.indexOf('--dir')+1];fs.cpSync(process.env.PROMOTION_FIXTURE,dir,{recursive:true});process.exit(0)}if(args[0]==='release')process.exit(0);process.exit(2)\n`);
    chmodSync(gh, 0o755);
    const npm = join(fakeBin, 'npm');
    writeFileSync(npm, '#!/usr/bin/env node\nif(process.argv.includes("view"))process.stdout.write("{\\"latest\\":\\"1.0.0\\"}\\n");\n');
    chmodSync(npm, 0o755);
    const pnpm = join(fakeBin, 'pnpm');
    writeFileSync(pnpm, '#!/bin/sh\nexit 0\n');
    chmodSync(pnpm, 0o755);

    const script = resolve(root, '.kb/workflows/scripts/promote-release-channel.mjs');
    const result = spawnSync(process.execPath, [script,
      '--candidate-run-id', '17', '--candidate-id', 'test-candidate', '--flow', 'platform',
      '--version', '1.0.0', '--channel', 'stable', '--commit', provenance.commit,
      '--expected-digest', provenance.bundleDigest,
    ], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        PROMOTION_FIXTURE: bundle,
        NPM_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'fixture/repo',
      },
    });

    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /Candidate channel canary does not match promotion channel stable/);
    assert.doesNotMatch(result.stdout, /"promoted":true/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
