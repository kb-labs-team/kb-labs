import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  verifyArtifactAPIRecords,
  buildS3531Evidence,
  verifyCandidateRunIdentity,
  verifyPlanPackageSet,
  listRunArtifacts,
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

test('S-375.1 normalizes bare 64-hex and sha256:-prefixed upload digests case-insensitively', () => {
  const bareA = '1'.repeat(64);
  const bareBUpper = 'A'.repeat(64);
  const records = artifactRows();
  records[1].digest = `sha256:${'a'.repeat(64)}`;
  const result = verifyArtifactAPIRecords({ records, candidateId, runId,
    platformArtifactId: '21', marketplaceArtifactId: '22',
    platformDigest: bareA, marketplaceDigest: bareBUpper });
  assert.deepEqual(result, {
    [`release-candidate-${candidateId}`]: { id: '21', workflowRunId: runId, digest: digestA },
    [`marketplace-candidate-${candidateId}`]: { id: '22', workflowRunId: runId, digest: `sha256:${'a'.repeat(64)}` },
  });
  const prefixedUpper = verifyArtifactAPIRecords({ records, candidateId, runId,
    platformArtifactId: '21', marketplaceArtifactId: '22',
    platformDigest: digestA.toUpperCase(), marketplaceDigest: `SHA256:${bareBUpper}` });
  assert.deepEqual(prefixedUpper, result);

  for (const badDigest of ['not-a-digest', '1'.repeat(63), `sha512:${bareA}`, '']) {
    assert.throws(() => verifyArtifactAPIRecords({ records: artifactRows(), candidateId, runId,
      platformArtifactId: '21', marketplaceArtifactId: '22',
      platformDigest: badDigest, marketplaceDigest: digestB }), /upload metadata is incomplete/);
  }
  assert.throws(() => verifyArtifactAPIRecords({ records: artifactRows(), candidateId, runId,
    platformArtifactId: '21', marketplaceArtifactId: '22',
    platformDigest: '2'.repeat(64), marketplaceDigest: digestB }), /artifact API identity or digest differs/);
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
  const workflow = readFileSync(resolve('.github/workflows/release-build-candidate.yml'), 'utf8');
  const verify = workflow.indexOf('name: Verify same-run candidate artifact API digests and contents');
  const evidenceUpload = workflow.indexOf('name: Upload S-375.1 hosted verification evidence');
  const canary = workflow.indexOf('name: Deliver canary');
  assert.ok(verify >= 0 && evidenceUpload > verify && canary > evidenceUpload,
    'post-upload integrity verification must gate evidence retention and canary delivery');
  assert.match(workflow.slice(verify, evidenceUpload), /--evidence-path/);
  assert.match(workflow.slice(evidenceUpload, canary), /if-no-files-found: error/);
});

test('S-375.1 CLI writes JSON evidence cleanly when --evidence-path is passed', () => {
  const temp = mkdtempSync(join(tmpdir(), 's375-1-evidence-path-'));
  try {
    const evidencePath = join(temp, 'evidence.json');
    const scriptPath = resolve('e2e/journey/verify_release_candidate_artifacts.mjs');
    const scriptUrl = pathToFileURL(scriptPath).href;
    const harness = [
      "import { readFileSync } from 'node:fs';",
      "import { registerHooks } from 'node:module';",
      `const targetUrl = ${JSON.stringify(scriptUrl)};`,
      'registerHooks({',
      '  load(url, context, nextLoad) {',
      '    if (url === targetUrl) {',
      "      const source = readFileSync(new URL(url), 'utf8')",
      "        .replace('export async function verifyDownloadedArtifacts(options) {',",
      "          'export async function verifyDownloadedArtifacts(options) { return { schema: \"kb.journey.release-candidate-artifact-evidence/v1\", status: \"PASS\", candidateId: options.candidateId }; } async function _unusedVerifyDownloadedArtifacts(options) {');",
      "      return { format: 'module', source, shortCircuit: true };",
      '    }',
      '    return nextLoad(url, context);',
      '  },',
      '});',
      `process.argv = [process.execPath, ${JSON.stringify(scriptPath)},`,
      "  '--candidate-id', 'candidate-353',",
      "  '--commit-sha', 'a'.repeat(40),",
      "  '--run-id', '987654321',",
      "  '--version', '2.0.0',",
      "  '--platform-artifact-id', '21',",
      "  '--marketplace-artifact-id', '22',",
      "  '--platform-digest', 'sha256:' + '1'.repeat(64),",
      "  '--marketplace-digest', 'sha256:' + '2'.repeat(64),",
      "  '--platform-dir', '.',",
      "  '--marketplace-dir', '.',",
      "  '--plan-path', 'plan.json',",
      `  '--evidence-path', ${JSON.stringify(evidencePath)},`,
      '];',
      'await import(targetUrl);',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', harness], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_REPOSITORY: 'kb-labs-team/kb-labs',
        GITHUB_TOKEN: 'test-token',
      },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const written = JSON.parse(readFileSync(evidencePath, 'utf8'));
    assert.deepEqual(written, {
      schema: 'kb.journey.release-candidate-artifact-evidence/v1',
      status: 'PASS',
      candidateId: 'candidate-353',
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('S-375.1 listRunArtifacts sets request timeout signal and fails closed on incomplete listings', async () => {
  const signals = [];
  const full = await listRunArtifacts({
    apiUrl: 'https://api.github.com',
    repository: 'kb-labs-team/kb-labs',
    runId,
    token: 'tok',
    fetchImpl: async (url, init) => {
      signals.push(init?.signal);
      const page = Number(new URL(url).searchParams.get('page'));
      const slice = page === 1
        ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }))
        : [{ id: 101 }];
      return { ok: true, status: 200, json: async () => ({ total_count: 101, artifacts: slice }) };
    },
  });
  assert.equal(full.length, 101);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal instanceof AbortSignal));

  await assert.rejects(() => listRunArtifacts({
    apiUrl: 'https://api.github.com',
    repository: 'kb-labs-team/kb-labs',
    runId,
    token: 'tok',
    fetchImpl: async url => {
      const page = Number(new URL(url).searchParams.get('page'));
      return {
        ok: true,
        status: 200,
        json: async () => ({ total_count: 2, artifacts: page === 1 ? [{ id: 1 }] : [] }),
      };
    },
  }), /incomplete: got 1, expected 2/);

  await assert.rejects(() => listRunArtifacts({
    apiUrl: 'https://api.github.com',
    repository: 'kb-labs-team/kb-labs',
    runId,
    token: 'tok',
    fetchImpl: async url => {
      const page = Number(new URL(url).searchParams.get('page'));
      return page === 1
        ? { ok: true, status: 200, json: async () => ({ total_count: 101, artifacts: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) }) }
        : { ok: true, status: 200, json: async () => ({ total_count: 102, artifacts: [{ id: 101 }] }) };
    },
  }), /total_count changed from 101 to 102/);
});
