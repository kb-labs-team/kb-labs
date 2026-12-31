import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLAN_CHECK_MAX_BUFFER,
  formatPlanCheckFailure,
  resolveCandidateChannel,
  resolveCandidateRegistryContext,
  runPlanSealCheck,
  validateMarketplaceArtifact,
  validatePlatformBundle,
  verifyArtifactAPIRecords,
  verifyConfigParity,
  buildS3531Evidence,
  verifyCandidateRunIdentity,
  verifyPlanPackageSet,
  writeEvidenceFile,
} from './verify_release_candidate_artifacts.mjs';
import { createMarketplaceReleaseManifest } from '../kb-create/scripts/marketplace-release-artifact.mjs';
import { readMarketplaceReleaseManifest } from '../kb-create/scripts/marketplace-release-manifest.mjs';
import { createCandidateBundle, verifyCandidateBundle } from '../../plugins/release/dist/shared/candidate-bundle.js';

const candidateId = 'candidate-353';
const runId = '987654321';
const commitSha = 'a'.repeat(40);
const version = '2.0.0';
const digestA = `sha256:${'1'.repeat(64)}`;
const digestB = `sha256:${'2'.repeat(64)}`;

function artifactRows() {
  return [
    { id: 21, name: `release-candidate-${candidateId}`, digest: digestA,
      workflow_run: { id: Number(runId) }, expired: false },
    { id: 22, name: `marketplace-candidate-${candidateId}`, digest: digestB,
      workflow_run: { id: Number(runId) }, expired: false },
  ];
}

test('S-375.1 binds exactly the two uploaded artifact API records to this run and upload digests', () => {
  const result = verifyArtifactAPIRecords({ records: artifactRows(), candidateId, runId,
    platformArtifactId: '21', marketplaceArtifactId: '22',
    platformDigest: digestA, marketplaceDigest: digestB });
  assert.deepEqual(result, {
    [`release-candidate-${candidateId}`]: { id: '21', workflowRunId: runId, digest: digestA },
    [`marketplace-candidate-${candidateId}`]: { id: '22', workflowRunId: runId, digest: digestB },
  });
});

test('S-375.1 normalizes bare 64-hex upload-artifact digests to match prefixed API digests', () => {
  const result = verifyArtifactAPIRecords({
    records: artifactRows(),
    candidateId,
    runId,
    platformArtifactId: '21',
    marketplaceArtifactId: '22',
    platformDigest: '1'.repeat(64).toUpperCase(),
    marketplaceDigest: '2'.repeat(64),
  });
  assert.deepEqual(result, {
    [`release-candidate-${candidateId}`]: { id: '21', workflowRunId: runId, digest: digestA },
    [`marketplace-candidate-${candidateId}`]: { id: '22', workflowRunId: runId, digest: digestB },
  });
  assert.throws(() => verifyArtifactAPIRecords({
    records: artifactRows(),
    candidateId,
    runId,
    platformArtifactId: '21',
    marketplaceArtifactId: '22',
    platformDigest: 'not-a-digest',
    marketplaceDigest: digestB,
  }), /upload metadata is incomplete/);
});

test('S-375.1 rejects duplicate, stale, differently named, or digest-mismatched artifact records', () => {
  const expected = { candidateId, runId, platformArtifactId: '21', marketplaceArtifactId: '22',
    platformDigest: digestA, marketplaceDigest: digestB };
  for (const mutate of [
    rows => rows.push({ ...rows[0] }),
    rows => { rows[0].workflow_run.id = 1; },
    rows => { rows[0].digest = digestB; },
    rows => { delete rows[0].expired; },
    rows => { rows[0].expired = true; },
    rows => { rows[1].name = 'marketplace-candidate-other'; },
  ]) {
    const records = artifactRows();
    mutate(records);
    assert.throws(() => verifyArtifactAPIRecords({ records, ...expected }), /artifact API|exactly one/);
  }
});

test('S-375.1 requires matching candidate, commit, run, and version in both uploaded manifests', () => {
  const expected = { candidateId, commitSha, runId, version };
  const platformProvenance = { candidateId, commit: commitSha, flow: 'platform', version,
    workflowRunId: runId };
  const marketplaceCandidate = { id: candidateId, commitSha, runId, platformVersion: version };
  assert.doesNotThrow(() => verifyCandidateRunIdentity({
    platformProvenance, marketplaceCandidate, ...expected,
  }));
  for (const field of ['candidateId', 'commit', 'workflowRunId', 'version']) {
    assert.throws(() => verifyCandidateRunIdentity({
      platformProvenance: { ...platformProvenance, [field]: 'mismatch' }, marketplaceCandidate,
      ...expected,
    }), /platform bundle provenance/);
  }
  for (const field of ['id', 'commitSha', 'runId', 'platformVersion']) {
    assert.throws(() => verifyCandidateRunIdentity({
      platformProvenance, marketplaceCandidate: { ...marketplaceCandidate, [field]: 'mismatch' },
      ...expected,
    }), /Marketplace manifest/);
  }
});

test('S-375.1 requires the uploaded platform package set to match the release plan exactly', () => {
  const plan = { flow: 'platform', packages: [
    { name: '@kb-labs/core-runtime' }, { name: '@kb-labs/gateway-app' },
  ] };
  const rows = [{ name: '@kb-labs/gateway-app' }, { name: '@kb-labs/core-runtime' }];
  assert.deepEqual(verifyPlanPackageSet(plan, rows), new Set(rows.map(row => row.name)));
  assert.throws(() => verifyPlanPackageSet(plan, rows.slice(1)), /differs from the same-run/);
  assert.throws(() => verifyPlanPackageSet({ ...plan, flow: 'sdk' }, rows), /unsupported shape/);
});

test('S-375.1 hosted evidence keeps both artifact identities and verified package digests reviewable', () => {
  const platformDigest = digestA;
  const marketplaceDigest = digestB;
  const apiArtifacts = verifyArtifactAPIRecords({ records: artifactRows(), candidateId, runId,
    platformArtifactId: '21', marketplaceArtifactId: '22', platformDigest, marketplaceDigest });
  const evidence = buildS3531Evidence({
    candidate: { candidateId, commitSha, runId, version },
    artifactRecords: apiArtifacts, platformDigest, marketplaceDigest,
    platformData: { platformNames: new Set(['@kb-labs/core-runtime']),
      manifestRows: [{ name: '@kb-labs/core-runtime', version: '2.0.0', sha256: '3'.repeat(64) }],
      runtimeArtifacts: new Map([['@kb-labs/core-runtime', { integrity: 'sha512-exact',
        tarball: 'https://npm.kblabs.ru/@kb-labs/core-runtime/-/core-runtime-2.0.0.tgz' }]]),
      index: { digest: '4'.repeat(64) } },
    marketplaceData: { adapters: [{ id: 'workflow', package: '@kb-labs/adapter-workflow',
      version: '2.0.0', sha256: '5'.repeat(64) }],
      plugins: [{ id: 'mind', package: '@kb-labs/mind', version: '2.0.0', sha256: '6'.repeat(64) }],
      packages: [
        { name: '@kb-labs/adapter-workflow', version: '2.0.0', sha256: '5'.repeat(64) },
        { name: '@kb-labs/adapter-shared-runtime', version: '1.4.0', sha256: '7'.repeat(64) },
      ] },
    marketplaceSourceUrl: 'https://npm.kblabs.ru',
  });
  assert.equal(evidence.schema, 'kb.journey.release-candidate-artifact-evidence/v1');
  assert.equal(evidence.status, 'PASS');
  assert.equal(evidence.artifacts[`release-candidate-${candidateId}`].uploadedDigest, platformDigest);
  assert.equal(evidence.artifacts[`marketplace-candidate-${candidateId}`].uploadedDigest, marketplaceDigest);
  assert.equal(evidence.artifacts[`marketplace-candidate-${candidateId}`].workflowRunId, runId);
  assert.equal(evidence.platformPackages[0].integrity, 'sha512-exact');
  assert.equal(evidence.marketplaceAdapters[0].id, 'workflow');
  assert.equal(evidence.marketplacePlugins[0].package, '@kb-labs/mind');
  assert.deepEqual(evidence.marketplacePackages, [
    { name: '@kb-labs/adapter-workflow', version: '2.0.0', sha256: '5'.repeat(64) },
    { name: '@kb-labs/adapter-shared-runtime', version: '1.4.0', sha256: '7'.repeat(64) },
  ]);
  assert.equal(evidence.marketplaceSourceUrl, 'https://npm.kblabs.ru');
  assert.equal(Object.hasOwn(evidence, 'case_run'), false, 'hosted artifact proof must not impersonate a Journey claim');
});

test('S-375.1 hosted verifier precedes evidence upload and candidate delivery', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const workflow = readFileSync(resolve(repoRoot, '.github/workflows/release-build-candidate.yml'), 'utf8');
  const verify = workflow.indexOf('name: Verify same-run candidate artifact API digests and contents');
  const evidenceUpload = workflow.indexOf('name: Upload S-375.1 hosted verification evidence');
  const canary = workflow.indexOf('name: Deliver canary');
  assert.ok(verify >= 0 && evidenceUpload > verify && canary > evidenceUpload,
    'post-upload integrity verification must gate evidence retention and canary delivery');
  assert.match(workflow.slice(verify, evidenceUpload), /--evidence-path/);
  assert.match(workflow.slice(evidenceUpload, canary), /if-no-files-found: error/);
});

test('S-375.1 writes valid JSON when --evidence-path is passed', () => {
  const dir = mkdtempSync(join(tmpdir(), 's375-1-evidence-'));
  try {
    const outPath = join(dir, 'evidence.json');
    const payload = { schema: 'kb.journey.release-candidate-artifact-evidence/v1', status: 'PASS', candidateId };
    writeEvidenceFile(outPath, payload);
    assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), payload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S-375.1 plan seal check uses large maxBuffer and handles >2.4 MiB stdout', () => {
  assert.ok(PLAN_CHECK_MAX_BUFFER >= 64 * 1024 * 1024);
  const payloadBytes = 2_500_000;
  let capturedArgs;
  let capturedOptions;
  const result = runPlanSealCheck({
    workspaceRoot: process.cwd(),
    indexPath: '/tmp/release-index.json',
    channel: 'canary',
    platformRoot: '/tmp/platform',
    gatewayUrl: 'http://127.0.0.1:43210',
    xdgDataHome: '/tmp/xdg',
    command: process.execPath,
    args: ['-e', `process.stdout.write('x'.repeat(${payloadBytes}))`],
    spawn: (cmd, args, opts) => {
      capturedArgs = [cmd, args];
      capturedOptions = opts;
      return { status: 0, stdout: 'x'.repeat(payloadBytes), stderr: '' };
    },
  });
  assert.equal(result.stdout.length, payloadBytes);
  assert.equal(capturedOptions.maxBuffer, PLAN_CHECK_MAX_BUFFER);
  assert.equal(capturedOptions.env.XDG_DATA_HOME, '/tmp/xdg');
  assert.equal(capturedArgs[0], process.execPath);

  const realResult = runPlanSealCheck({
    workspaceRoot: process.cwd(),
    indexPath: '/tmp/release-index.json',
    channel: 'canary',
    platformRoot: '/tmp/platform',
    gatewayUrl: 'http://127.0.0.1:43210',
    xdgDataHome: '/tmp/xdg',
    command: process.execPath,
    args: ['-e', `process.stdout.write('y'.repeat(${payloadBytes}))`],
  });
  assert.equal(realResult.stdout.length, payloadBytes);
});

test('S-375.1 plan seal check passes --platform-channel and surfaces ENOBUFS even with stdout', () => {
  let captured;
  assert.throws(() => runPlanSealCheck({
    workspaceRoot: process.cwd(),
    indexPath: '/tmp/release-index.json',
    channel: 'canary',
    platformRoot: '/tmp/platform',
    gatewayUrl: 'http://127.0.0.1:43210',
    xdgDataHome: '/tmp/xdg',
    spawn: (cmd, args, opts) => {
      captured = { cmd, args, opts };
      return {
        status: null,
        signal: 'SIGTERM',
        stdout: '{"partial":"output"}'.repeat(200),
        stderr: '',
        error: Object.assign(new Error('spawnSync go ENOBUFS'), { code: 'ENOBUFS' }),
      };
    },
  }), err => {
    assert.match(err.message, /ENOBUFS/);
    assert.match(err.message, /status=null/);
    assert.match(err.message, /signal=SIGTERM/);
    return true;
  });
  assert.equal(captured.cmd, 'go');
  assert.ok(captured.args.includes('--platform-channel'));
  assert.equal(captured.args[captured.args.indexOf('--platform-channel') + 1], 'canary');
  assert.equal(captured.opts.env.XDG_DATA_HOME, '/tmp/xdg');
  assert.equal(captured.opts.maxBuffer, PLAN_CHECK_MAX_BUFFER);

  const jsonErrorMessage = formatPlanCheckFailure({
    status: 1,
    stdout: JSON.stringify({ ok: false, error: 'seal digest mismatch' }),
    stderr: '',
  });
  assert.match(jsonErrorMessage, /status=1/);
  assert.match(jsonErrorMessage, /error=seal digest mismatch/);

  const codeOnlyMessage = formatPlanCheckFailure({
    status: null,
    stdout: 'non-empty stdout',
    stderr: '',
    error: Object.assign(new Error('buffer exceeded'), { code: 'ENOBUFS' }),
  });
  assert.match(codeOnlyMessage, /ENOBUFS: buffer exceeded/);
});

test('S-375.1 resolves canary and stable registry contexts and rejects channel mismatches', () => {
  const dualConfig = {
    marketplaceSources: [
      { kind: 'registry', url: 'https://api.kblabs.ru/api/v1/registry' },
      { kind: 'npm', url: 'https://registry.npmjs.org' },
    ],
  };
  assert.equal(resolveCandidateChannel({ channel: 'canary', provenanceChannel: 'canary', version: '2.125.0-canary.87052cb20' }), 'canary');
  assert.equal(resolveCandidateChannel({ channel: 'stable', provenanceChannel: 'stable', version: '2.125.0' }), 'stable');
  assert.equal(resolveCandidateChannel({ version: '2.125.0-rc.1' }), 'stable');
  assert.equal(resolveCandidateChannel({ version: '2.125.0-canary.87052cb20' }), 'canary');
  assert.throws(() => resolveCandidateChannel({ channel: 'stable', version: '2.125.0-canary.87052cb20' }), /does not match version/);
  assert.throws(() => resolveCandidateChannel({ provenanceChannel: 'canary', version: '2.125.0' }), /does not match version/);
  assert.throws(() => resolveCandidateChannel({ channel: 'canary', provenanceChannel: 'stable', version: '2.125.0-canary.87052cb20' }), /does not match version/);
  assert.throws(() => resolveCandidateChannel({ channel: 'beta', version: '2.125.0' }), /unsupported candidate channel/);
  for (const invalid of [undefined, '', 'garbage', '2.125.0-canary.', '2.125.0+build-canary.123', '2.125.0-beta.1', '2.125.0-canary.01', '2.125.0-canary.001.2', '2.125.0-canary.abc.00']) {
    assert.throws(() => resolveCandidateChannel({ version: invalid }), /unsupported candidate version/);
  }

  assert.deepEqual(resolveCandidateRegistryContext(dualConfig, 'canary'), {
    expectedNpmRegistry: 'https://npm.kblabs.ru',
    marketplaceSources: [
      { kind: 'registry', url: 'https://api.kblabs.ru/api/v1/registry' },
      { kind: 'npm', url: 'https://npm.kblabs.ru' },
    ],
  });
  assert.deepEqual(resolveCandidateRegistryContext(dualConfig, 'canary', 'npm-only'), {
    expectedNpmRegistry: 'https://npm.kblabs.ru',
    marketplaceSources: [{ kind: 'npm', url: 'https://npm.kblabs.ru' }],
  });
  assert.deepEqual(resolveCandidateRegistryContext(dualConfig, 'stable'), {
    expectedNpmRegistry: 'https://registry.npmjs.org',
    marketplaceSources: dualConfig.marketplaceSources,
  });
  assert.throws(() => resolveCandidateRegistryContext(dualConfig, 'canary', 'preserve'), /cannot be combined/);
  assert.throws(() => resolveCandidateRegistryContext(dualConfig, 'beta'), /unsupported candidate channel/);
});

test('S-375.1 waits for uploaded same-run artifacts in GitHub API before downloading', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const workflow = readFileSync(resolve(repoRoot, '.github/workflows/release-build-candidate.yml'), 'utf8');
  const uploadIdx = workflow.indexOf('name: Upload immutable candidate bundle');
  const waitIdx = workflow.indexOf('name: Wait for uploaded same-run artifacts to appear in GitHub API');
  const downloadIdx = workflow.indexOf('name: Download the uploaded same-run candidate artifacts for S-375.1 evidence');
  const verifyIdx = workflow.indexOf('name: Verify same-run candidate artifact API digests and contents');
  assert.ok(uploadIdx >= 0 && waitIdx > uploadIdx && downloadIdx > waitIdx && verifyIdx > downloadIdx);
  assert.match(workflow.slice(waitIdx, downloadIdx), /RELEASE_PREFLIGHT_COVERAGE:\s*hosted-only/);
  assert.match(workflow.slice(waitIdx, downloadIdx), /gh api --paginate/);
  assert.match(workflow.slice(verifyIdx), /--channel "\$CHANNEL"/);
});

test('S-375.1 ships plugins/release dist and sets up pnpm, Node 24, root deps, and Go 1.26.12 before candidate verification', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const workflow = readFileSync(resolve(repoRoot, '.github/workflows/release-build-candidate.yml'), 'utf8');
  const uploadIdx = workflow.indexOf('name: Upload built release verifier dist');
  const downloadIdx = workflow.indexOf('name: Download built release verifier dist for S-375.1 verification');
  const pnpmIdx = workflow.indexOf('name: Setup pnpm for S-375.1 verification');
  const nodeIdx = workflow.indexOf('name: Setup Node 24 for S-375.1 verification');
  const installIdx = workflow.indexOf('name: Install root verifier dependencies for S-375.1 verification');
  const goIdx = workflow.indexOf('name: Setup Go for S-375.1 launcher seal check');
  const verifyIdx = workflow.indexOf('name: Verify same-run candidate artifact API digests and contents');

  assert.ok(uploadIdx >= 0 && downloadIdx > uploadIdx && pnpmIdx > downloadIdx && nodeIdx > pnpmIdx && installIdx > nodeIdx && goIdx > installIdx && verifyIdx > goIdx);
  assert.match(workflow.slice(uploadIdx, workflow.indexOf('candidate-acceptance:', uploadIdx)), /name:\s*release-verifier-dist-\$\{\{\s*inputs\.candidate_id\s*\}\}/);
  assert.match(workflow.slice(uploadIdx, workflow.indexOf('candidate-acceptance:', uploadIdx)), /path:\s*plugins\/release\/dist/);
  assert.match(workflow.slice(downloadIdx, pnpmIdx), /RELEASE_PREFLIGHT_COVERAGE:\s*hosted-only/);
  assert.match(workflow.slice(downloadIdx, pnpmIdx), /name:\s*release-verifier-dist-\$\{\{\s*inputs\.candidate_id\s*\}\}/);
  assert.match(workflow.slice(downloadIdx, pnpmIdx), /path:\s*plugins\/release\/dist/);
  assert.match(workflow.slice(pnpmIdx, nodeIdx), /RELEASE_PREFLIGHT_COVERAGE:\s*hosted-only/);
  assert.match(workflow.slice(pnpmIdx, nodeIdx), /uses:\s*pnpm\/action-setup@/);
  assert.match(workflow.slice(nodeIdx, installIdx), /RELEASE_PREFLIGHT_COVERAGE:\s*hosted-only/);
  assert.match(workflow.slice(nodeIdx, installIdx), /node-version:\s*24/);
  assert.match(workflow.slice(installIdx, goIdx), /RELEASE_PREFLIGHT_COVERAGE:\s*hosted-only/);
  assert.match(workflow.slice(installIdx, goIdx), /--frozen-lockfile --ignore-scripts --filter "\{\.\}"/);
  assert.match(workflow.slice(goIdx, verifyIdx), /RELEASE_PREFLIGHT_COVERAGE:\s*hosted-only/);
  assert.match(workflow.slice(goIdx, verifyIdx), /go-version:\s*'1\.26\.12'/);
});

test('S-375.1 validateMarketplaceArtifact accepts canary source on canary and fails closed across channels', () => {
  const EXPECTED_PLUGINS = [
    '@kb-labs/mind', '@kb-labs/agents', '@kb-labs/commit',
    '@kb-labs/release', '@kb-labs/ops', '@kb-labs/analytics', '@kb-labs/workflow-studio',
    '@kb-labs/quality',
  ];
  const createdRoots = [];
  const makeFixture = (sourceURL, targetVersion) => {
    const root = mkdtempSync(join(tmpdir(), 's375-1-channel-'));
    createdRoots.push(root);
    const marketplaceDir = join(root, 'marketplace');
    const bundleDir = join(root, 'bundle');
    const npmDir = join(bundleDir, 'npm');
    const pkgRoot = join(root, 'pkg');
    mkdirSync(marketplaceDir, { recursive: true });
    mkdirSync(npmDir, { recursive: true });

    const pack = (name, manifestObj) => {
      const dir = join(pkgRoot, name.replaceAll('/', '__'), 'package');
      mkdirSync(join(dir, 'dist'), { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: targetVersion }));
      writeFileSync(join(dir, 'dist', 'manifest.json'), JSON.stringify(manifestObj));
      const tarball = `${name.split('/').at(-1)}-${targetVersion}.tgz`;
      execFileSync('tar', ['-czf', join(marketplaceDir, tarball), '-C', join(pkgRoot, name.replaceAll('/', '__')), 'package']);
      const bytes = readFileSync(join(marketplaceDir, tarball));
      return { name, version: targetVersion, tarball, sha256: createHash('sha256').update(bytes).digest('hex') };
    };

    const adapter = pack('@kb-labs/adapters-fs', {
      schema: 'kb.adapter/1',
      id: 'fs-storage',
      implements: ['IStorage'],
      defaultFor: { storage: [] },
    });
    const plugins = EXPECTED_PLUGINS.map(name => pack(name, {
      schema: 'kb.plugin/3',
      id: name.split('/').at(-1),
    }));
    writeFileSync(join(marketplaceDir, 'manifest.json'), JSON.stringify([adapter, ...plugins]));
    writeFileSync(join(npmDir, 'manifest.json'), JSON.stringify([]));
    writeFileSync(join(bundleDir, 'release-index.json'), JSON.stringify({
      platforms: [{
        id: 'platform',
        adapterRefs: [{ id: 'fs-storage', package: '@kb-labs/adapters-fs', version: targetVersion, sha256: adapter.sha256 }],
      }],
    }));
    const config = {
      adapters: { storage: '@kb-labs/adapters-fs' },
      marketplacePackages: ['@kb-labs/adapters-fs'],
      marketplacePlugins: EXPECTED_PLUGINS,
      marketplaceSources: [
        { kind: 'registry', url: 'https://api.kblabs.ru/api/v1/registry' },
        { kind: 'npm', url: 'https://registry.npmjs.org' },
      ],
    };
    createMarketplaceReleaseManifest({
      artifactsDir: marketplaceDir,
      config: { ...config, marketplaceSources: [{ kind: 'npm', url: sourceURL }] },
      candidate: { id: candidateId, commitSha, runId, platformVersion: targetVersion },
      outputPath: join(marketplaceDir, 'marketplace-release-manifest.json'),
    });
    return { root, marketplaceDir, bundleDir, config };
  };

  const canaryVersion = '2.125.0-canary.87052cb20';
  const stableVersion = '2.125.0';
  try {
    const canaryOk = makeFixture('https://npm.kblabs.ru', canaryVersion);
    const canaryWrong = makeFixture('https://registry.npmjs.org', canaryVersion);
    const stableOk = makeFixture('https://registry.npmjs.org', stableVersion);
    const stableWrong = makeFixture('https://npm.kblabs.ru', stableVersion);
    const canaryResult = validateMarketplaceArtifact(
      canaryOk.marketplaceDir, canaryOk.bundleDir,
      { candidateId, commitSha, runId, version: canaryVersion, channel: 'canary' },
      canaryOk.config, new Set(), { candidateId, commit: commitSha, flow: 'platform', version: canaryVersion, workflowRunId: runId, channel: 'canary' },
      { readMarketplaceReleaseManifest },
    );
    assert.equal(canaryResult.marketplaceDefaults[0].source.url, 'https://npm.kblabs.ru');

    assert.throws(() => validateMarketplaceArtifact(
      canaryWrong.marketplaceDir, canaryWrong.bundleDir,
      { candidateId, commitSha, runId, version: canaryVersion, channel: 'canary' },
      canaryWrong.config, new Set(), { candidateId, commit: commitSha, flow: 'platform', version: canaryVersion, workflowRunId: runId, channel: 'canary' },
      { readMarketplaceReleaseManifest },
    ), /source is not declared in platform marketplace\.sources/);

    const stableResult = validateMarketplaceArtifact(
      stableOk.marketplaceDir, stableOk.bundleDir,
      { candidateId, commitSha, runId, version: stableVersion, channel: 'stable' },
      stableOk.config, new Set(), { candidateId, commit: commitSha, flow: 'platform', version: stableVersion, workflowRunId: runId, channel: 'stable' },
      { readMarketplaceReleaseManifest },
    );
    assert.equal(stableResult.marketplaceDefaults[0].source.url, 'https://registry.npmjs.org');

    assert.throws(() => validateMarketplaceArtifact(
      stableWrong.marketplaceDir, stableWrong.bundleDir,
      { candidateId, commitSha, runId, version: stableVersion, channel: 'stable' },
      stableWrong.config, new Set(), { candidateId, commit: commitSha, flow: 'platform', version: stableVersion, workflowRunId: runId, channel: 'stable' },
      { readMarketplaceReleaseManifest },
    ), /source is not declared in platform marketplace\.sources/);
  } finally {
    for (const dir of createdRoots) rmSync(dir, { recursive: true, force: true });
  }
});

test('S-375.1 validatePlatformBundle checks runtime tarball URLs against the candidate channel registry', () => {
  const roots = [];
  const makeBundleFixture = ({ targetVersion, channel, tarballRegistry }) => {
    const root = mkdtempSync(join(tmpdir(), 's375-1-platform-'));
    roots.push(root);
    const pkgDir = join(root, 'pkg', 'package');
    const srcDir = join(root, 'src-artifacts');
    const bundleDir = join(root, 'bundle');
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    const pkgNames = ['@kb-labs/core-runtime', '@kb-labs/sdk', '@kb-labs/host-app'];
    const manifestRows = [];
    const runtimeArtifacts = [];
    for (const pkgName of pkgNames) {
      const safeDir = pkgName.replaceAll('/', '__');
      const pkgDir = join(root, 'pkg', safeDir, 'package');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, version: targetVersion }));
      const tarball = `${pkgName.split('/').at(-1)}-${targetVersion}.tgz`;
      execFileSync('tar', ['-czf', join(srcDir, tarball), '-C', join(root, 'pkg', safeDir), 'package']);
      const bytes = readFileSync(join(srcDir, tarball));
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
      manifestRows.push({ name: pkgName, version: targetVersion, tarball, sha256 });
      runtimeArtifacts.push({
        package: pkgName,
        version: targetVersion,
        sha256,
        integrity,
        tarball: `${tarballRegistry}/${pkgName}/-/${tarball}`,
      });
    }
    writeFileSync(join(srcDir, 'manifest.json'), JSON.stringify(manifestRows));
    const planPath = join(root, 'plan.json');
    writeFileSync(planPath, JSON.stringify({ flow: 'platform', packages: pkgNames.map(name => ({ name })) }));
    const indexPath = join(root, 'release-index.json');
    writeFileSync(indexPath, JSON.stringify({
      platforms: [{
        id: 'platform',
        version: targetVersion,
        runtimeArtifacts,
        adapterRefs: [],
      }],
      marketplaceDefaults: [],
    }));
    const marketplaceDir = join(root, 'marketplace');
    mkdirSync(marketplaceDir, { recursive: true });
    writeFileSync(join(marketplaceDir, 'manifest.json'), JSON.stringify([]));
    writeFileSync(join(marketplaceDir, 'marketplace-release-manifest.json'), JSON.stringify({}));
    createCandidateBundle({
      candidateId,
      commit: commitSha,
      flow: 'platform',
      version: targetVersion,
      channel,
      gate: channel === 'canary'
        ? { policy: 'none', result: 'skipped' }
        : { policy: 'release-cases', result: 'passed', runId },
      workflowRunId: runId,
      artifactsDir: srcDir,
      releaseIndexPath: indexPath,
      outputDir: bundleDir,
      marketplaceArtifactsDir: marketplaceDir,
    });
    const config = {
      platformMembers: pkgNames,
      platformServices: {},
      marketplacePackages: [],
      marketplacePlugins: [],
      marketplaceSources: [
        { kind: 'registry', url: 'https://api.kblabs.ru/api/v1/registry' },
        { kind: 'npm', url: 'https://registry.npmjs.org' },
      ],
    };
    return { bundleDir, planPath, config };
  };

  try {
    const canaryVersion = '2.125.0-canary.87052cb20';
    const stableVersion = '2.125.0';
    const canaryOk = makeBundleFixture({ targetVersion: canaryVersion, channel: 'canary', tarballRegistry: 'https://npm.kblabs.ru' });
    const canaryWrong = makeBundleFixture({ targetVersion: canaryVersion, channel: 'canary', tarballRegistry: 'https://registry.npmjs.org' });
    const stableOk = makeBundleFixture({ targetVersion: stableVersion, channel: 'stable', tarballRegistry: 'https://registry.npmjs.org' });
    const stableWrong = makeBundleFixture({ targetVersion: stableVersion, channel: 'stable', tarballRegistry: 'https://npm.kblabs.ru' });

    const cResult = validatePlatformBundle(canaryOk.bundleDir, canaryOk.planPath, { candidateId, commitSha, runId, version: canaryVersion, channel: 'canary' }, canaryOk.config, { verifyCandidateBundle });
    assert.equal(cResult.channel, 'canary');
    assert.throws(() => validatePlatformBundle(canaryWrong.bundleDir, canaryWrong.planPath, { candidateId, commitSha, runId, version: canaryVersion, channel: 'canary' }, canaryWrong.config, { verifyCandidateBundle }), /tarball URL differs/);

    const sResult = validatePlatformBundle(stableOk.bundleDir, stableOk.planPath, { candidateId, commitSha, runId, version: stableVersion, channel: 'stable' }, stableOk.config, { verifyCandidateBundle });
    assert.equal(sResult.channel, 'stable');
    assert.throws(() => validatePlatformBundle(stableWrong.bundleDir, stableWrong.planPath, { candidateId, commitSha, runId, version: stableVersion, channel: 'stable' }, stableWrong.config, { verifyCandidateBundle }), /tarball URL differs/);
  } finally {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  }
});

test('S-375.1 --mode config-parity verifies repo platform-release.jsonc without plugins/release/dist', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const scriptPath = join(repoRoot, 'tools/release/verify_release_candidate_artifacts.mjs');
  const output = execFileSync(process.execPath, [scriptPath, '--mode', 'config-parity'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(output.trim());
  assert.equal(parsed.status, 'PASS');
  assert.equal(parsed.mode, 'config-parity');
  assert.equal(parsed.plugins.length, 8);
  assert.ok(parsed.adapters.includes('@kb-labs/adapters-fs'));
});

test('S-375.1 --mode config-parity fails closed when an approved plugin or adapter root is missing', () => {
  const validConfig = {
    adapters: { storage: '@kb-labs/adapters-fs', kvStore: '@kb-labs/adapters-sqlite/kv' },
    marketplacePackages: ['@kb-labs/adapters-fs', '@kb-labs/adapters-sqlite'],
    marketplacePlugins: [
      '@kb-labs/mind', '@kb-labs/agents', '@kb-labs/commit',
      '@kb-labs/release', '@kb-labs/ops', '@kb-labs/analytics', '@kb-labs/workflow-studio',
      '@kb-labs/quality',
    ],
  };
  assert.equal(verifyConfigParity(validConfig).status, 'PASS');
  assert.throws(
    () => verifyConfigParity({
      ...validConfig,
      marketplacePlugins: validConfig.marketplacePlugins.filter(name => name !== '@kb-labs/quality'),
    }),
    /missing=\[@kb-labs\/quality\]/,
  );
  assert.throws(
    () => verifyConfigParity({
      ...validConfig,
      marketplacePackages: ['@kb-labs/adapters-fs'],
    }),
    /missing from marketplace\.packages: @kb-labs\/adapters-sqlite/,
  );
  const root = mkdtempSync(join(tmpdir(), 's375-1-config-parity-'));
  try {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const scriptPath = join(repoRoot, 'tools/release/verify_release_candidate_artifacts.mjs');
    const badConfigPath = join(root, 'platform-release.jsonc');
    writeFileSync(badConfigPath, JSON.stringify({
      platform: { adapters: validConfig.adapters },
      marketplace: {
        packages: validConfig.marketplacePackages,
        plugins: validConfig.marketplacePlugins.filter(name => name !== '@kb-labs/mind'),
      },
      profiles: [{
        id: 'default',
        products: { release: { flows: { platform: { platformMembers: ['@kb-labs/cli-bin'] } } } },
      }],
    }));
    assert.throws(
      () => execFileSync(process.execPath, [scriptPath, '--mode', 'config-parity', '--release-config', badConfigPath], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: 'pipe',
      }),
      error => /missing=\[@kb-labs\/mind\]/.test(error.stderr ?? ''),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
