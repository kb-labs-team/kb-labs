import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLAN_CHECK_MAX_BUFFER,
  formatPlanCheckFailure,
  runPlanSealCheck,
  verifyArtifactAPIRecords,
  buildS3531Evidence,
  verifyCandidateRunIdentity,
  verifyPlanPackageSet,
  writeEvidenceFile,
} from './verify_release_candidate_artifacts.mjs';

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
