import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { IMAGE_NAMES } from './generate-platform-image-manifest.mjs';
import { createCandidateBundle } from '../../plugins/release/dist/shared/candidate-bundle.js';
import { signAndSealCandidateBundle } from './sign-and-seal-candidate-index.mjs';

const publishImagesPath = new URL('../../.github/workflows/publish-platform-images.yml', import.meta.url);
const releaseTrainPath = new URL('../../.github/workflows/release-train.yml', import.meta.url);
const composeSourcePath = new URL('../../infra/docker-compose.backend.yml', import.meta.url);

const publishImagesRaw = readFileSync(publishImagesPath, 'utf8');
const releaseTrainRaw = readFileSync(releaseTrainPath, 'utf8');

const EXPECTED_COMPOSE_SERVICES = [
  'kb-state-daemon',
  'kb-marketplace-registry',
  'kb-marketplace',
  'kb-gateway',
  'kb-rest-api',
  'kb-workflow',
  'kb-mcp',
  'kb-studio',
];

function extractYamlBlock(source, marker, nextMarker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing YAML block starting at: ${marker}`);
  const rest = source.slice(start + marker.length);
  if (!nextMarker) return rest;
  const end = rest.indexOf(nextMarker);
  return end === -1 ? rest : rest.slice(0, end);
}

function extractIndentedRunScript(source, stepName) {
  const marker = `- name: ${stepName}\n`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing step: ${stepName}`);
  const afterStep = source.slice(start + marker.length);
  const nextStepIdx = afterStep.search(/\n(?:      - (?:name|uses):|  [a-zA-Z0-9_-]+:)/);
  const stepBlock = nextStepIdx === -1 ? afterStep : afterStep.slice(0, nextStepIdx);
  const runMatch = /\n(        run: \|\n([\s\S]*))/.exec(stepBlock);
  assert.ok(runMatch, `step "${stepName}" must have a block run: | script`);
  const indent = '          ';
  return runMatch[2]
    .split('\n')
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join('\n');
}

function assertWorkflowSecurityAndPinning(label, raw) {
  assert.doesNotMatch(raw, /YANDEX|YC_|yandexcloud/i, `${label} must not reference Yandex Cloud`);

  // Every remote action `uses:` must be pinned to a 40-char commit SHA (local ./.github/workflows/ calls allowed).
  const usesRefs = [...raw.matchAll(/uses:\s+([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesRefs.length >= 3, `${label} must declare pinned actions or reusable workflows`);
  for (const ref of usesRefs) {
    if (ref.startsWith('./.github/workflows/')) continue;
    assert.match(ref, /^[^@]+@[a-f0-9]{40}$/, `${label} unpinned action: ${ref}`);
  }

  // Every actions/checkout step must set persist-credentials: false.
  const checkoutBlocks = raw.split('actions/checkout@').slice(1);
  for (const block of checkoutBlocks) {
    const stepTail = block.split(/\n      - /)[0];
    assert.match(stepTail, /persist-credentials:\s*false/, `${label} checkout missing persist-credentials: false`);
  }

  // No run: | block may interpolate GitHub Actions expressions directly.
  const runMatches = raw.matchAll(/        run: \|\n((?:          .*\n|\n)*)/g);
  for (const match of runMatches) {
    assert.doesNotMatch(match[1], /\$\{\{/, `${label} run script must not interpolate \${{ expressions directly`);
  }
}

test('publish-platform-images.yml replaces stale CONSUMER_IMAGE_TAG with real 8-service pin check', () => {
  assert.doesNotMatch(publishImagesRaw, /CONSUMER_IMAGE_TAG/, 'stale CONSUMER_IMAGE_TAG ref must be removed');
  const script = extractIndentedRunScript(publishImagesRaw, 'Render version-pinned compose file');
  assert.match(script, /BASE_IMAGE_TAG/);
  for (const svc of EXPECTED_COMPOSE_SERVICES) {
    assert.ok(script.includes(svc), `compose check must verify service ${svc}`);
  }

  // Execute the real perl rendering + contract check script on a copy of infra/docker-compose.backend.yml.
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-compose-pin-test-'));
  try {
    const version = '1.8.0-canary.42';
    const infraDir = join(tempRoot, 'infra');
    execFileSync('mkdir', ['-p', infraDir]);
    copyFileSync(composeSourcePath, join(infraDir, 'docker-compose.backend.yml'));

    const res = spawnSync('bash', ['-c', script], {
      cwd: tempRoot,
      env: { ...process.env, VERSION: version },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const rendered = readFileSync(join(tempRoot, 'docker-compose.yml'), 'utf8');
    assert.doesNotMatch(rendered, /CONSUMER_IMAGE_TAG/);
    assert.doesNotMatch(rendered, /BASE_IMAGE_TAG/);
    for (const svc of EXPECTED_COMPOSE_SERVICES) {
      const escapedVersion = version.replace(/\./g, '\\.');
      const pattern = new RegExp(
        `image:\\s+\\$\\{KB_IMAGE_REGISTRY:-ghcr\\.io/kb-labs-team\\}/${svc}:${escapedVersion}\\s*$`,
        'm',
      );
      assert.match(rendered, pattern, `expected ${svc} to be pinned to :${version}`);
    }

    // Negative check: unrendered BASE_IMAGE_TAG placeholder must fail the contract check.
    const failScript = script.replace(
      "perl -0pi -e 's/\\$\\{BASE_IMAGE_TAG:\\?[^}]+\\}/$ENV{VERSION}/g' infra/docker-compose.backend.yml\n",
      '',
    );
    copyFileSync(composeSourcePath, join(infraDir, 'docker-compose.backend.yml'));
    const badRes = spawnSync('bash', ['-c', failScript], {
      cwd: tempRoot,
      env: { ...process.env, VERSION: version },
      encoding: 'utf8',
    });
    assert.notEqual(badRes.status, 0, 'unrendered BASE_IMAGE_TAG must fail contract check');
    assert.match(badRes.stderr, /BASE_IMAGE_TAG/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('publish-platform-images.yml exposes preview_manifest job and tag_latest input', () => {
  const tagLatestMatches = [
    ...publishImagesRaw.matchAll(/tag_latest:\n(?:        [^\n]+\n)*?        default: (true|false)/g),
  ];
  assert.equal(tagLatestMatches.length, 2, 'tag_latest must be defined in workflow_dispatch and workflow_call');
  assert.equal(tagLatestMatches[0][1], 'false');
  assert.equal(tagLatestMatches[1][1], 'false');

  assert.match(publishImagesRaw, /preview_manifest_artifact:/);
  assert.match(publishImagesRaw, /preview_manifest_sha256:/);

  const previewJob = extractYamlBlock(publishImagesRaw, '\n  preview_manifest:\n', '\n  compose:\n');
  assert.match(previewJob, /needs:\s*\[prepare,\s*images\]/);
  assert.match(previewJob, /push_images == 'false'/);
  assert.match(previewJob, /preview_manifest_artifact:\s*platform-images-preview-manifest/);
  assert.match(previewJob, /platform-images-preview\.json/);
  assert.match(previewJob, /platform-images-preview\.sha256/);

  const tagStep = extractIndentedRunScript(publishImagesRaw, 'Resolve image tags');
  assert.match(tagStep, /\[ "\$IS_STABLE" = "true" \] && \[ "\$TAG_LATEST" = "true" \]/);
  assert.doesNotMatch(tagStep, /EVENT_NAME.*release/);

  assert.deepEqual([...IMAGE_NAMES].sort(), [...EXPECTED_COMPOSE_SERVICES].sort());
});

test('release-train.yml defines required triggers, inputs, dry_run default, and 3 producer calls', () => {
  assert.match(releaseTrainRaw, /^on:\n  workflow_dispatch:/m);
  assert.match(releaseTrainRaw, /\n  workflow_call:\n/);
  assert.match(releaseTrainRaw, /^permissions:\n  contents: read$/m);

  const dispatchBlock = extractYamlBlock(releaseTrainRaw, '  workflow_dispatch:\n', '  workflow_call:\n');
  const callBlock = extractYamlBlock(releaseTrainRaw, '  workflow_call:\n', '\npermissions:\n');

  const expectedInputs = [
    'version',
    'channel',
    'source_sha',
    'marketplace_packages',
    'breaking_changes',
    'candidate_id',
    'candidate_run_id',
    'bundle_digest',
    'dry_run',
  ];

  for (const [trigger, block] of [
    ['workflow_dispatch', dispatchBlock],
    ['workflow_call', callBlock],
  ]) {
    for (const name of expectedInputs) {
      assert.match(block, new RegExp(`^      ${name}:`, 'm'), `${trigger} missing input ${name}`);
    }
    assert.match(block, /dry_run:\n(?:        [^\n]+\n)*?        default: true/, `${trigger} dry_run must default to true`);
    assert.match(block, /marketplace_packages:\n(?:        [^\n]+\n)*?        default: '\[\]'/, `${trigger} marketplace_packages must default to '[]'`);
    assert.match(block, /breaking_changes:\n(?:        [^\n]+\n)*?        default: '\[\]'/, `${trigger} breaking_changes must default to '[]'`);
  }

  // Producer jobs: verify_scorecard, marketplace, images, native_macos
  const verifyJob = extractYamlBlock(releaseTrainRaw, '\n  verify_scorecard:\n', '\n  marketplace:\n');
  assert.match(verifyJob, /needs:\s*plan/);
  assert.match(verifyJob, /needs\.plan\.outputs\.dry_run == 'false'/);
  assert.match(verifyJob, /scorecard\.passed !== true/);
  assert.match(verifyJob, /verifyCandidateBundle/);
  assert.match(verifyJob, /verifyReleaseIndexSignature/);
  assert.match(verifyJob, /release-index\.json/);

  const mpJob = extractYamlBlock(releaseTrainRaw, '\n  marketplace:\n', '\n  images:\n');
  assert.match(mpJob, /needs:\s*\[plan,\s*verify_scorecard\]/);
  assert.match(mpJob, /uses:\s*\.\/\.github\/workflows\/release-marketplace-package\.yml/);
  assert.match(mpJob, /fromJSON\(needs\.plan\.outputs\.marketplace_count\) > 0/);
  assert.match(mpJob, /needs\.verify_scorecard\.result == 'success'/);
  assert.match(mpJob, /versions:\s*\$\{\{ needs\.plan\.outputs\.marketplace_versions \}\}/);
  assert.match(mpJob, /dry_run:\s*\$\{\{ inputs\.dry_run \}\}/);

  const imagesJob = extractYamlBlock(releaseTrainRaw, '\n  images:\n', '\n  native_macos:\n');
  assert.match(imagesJob, /needs:\s*\[plan,\s*verify_scorecard\]/);
  assert.match(imagesJob, /uses:\s*\.\/\.github\/workflows\/publish-platform-images\.yml/);
  assert.match(imagesJob, /needs\.verify_scorecard\.result == 'success'/);
  assert.match(imagesJob, /push_images:\s*\$\{\{ !inputs\.dry_run \}\}/);
  assert.match(imagesJob, /tag_latest:\s*false/);
  assert.match(imagesJob, /candidate_id:\s*\$\{\{ needs\.plan\.outputs\.candidate_id \}\}/);
  assert.match(imagesJob, /candidate_run_id:\s*\$\{\{ needs\.plan\.outputs\.candidate_run_id \}\}/);
  assert.match(imagesJob, /bundle_digest:\s*\$\{\{ needs\.plan\.outputs\.bundle_digest \}\}/);

  const nativeJob = extractYamlBlock(releaseTrainRaw, '\n  native_macos:\n', '\n  aggregate:\n');
  assert.match(nativeJob, /uses:\s*\.\/\.github\/workflows\/publish-studio-native-macos\.yml/);
  assert.match(nativeJob, /upload_release:\s*false/);
  assert.match(nativeJob, /candidate_id:\s*\$\{\{ needs\.plan\.outputs\.candidate_id \}\}/);
  assert.match(nativeJob, /candidate_run_id:\s*\$\{\{ needs\.plan\.outputs\.candidate_run_id \}\}/);
  assert.match(nativeJob, /bundle_digest:\s*\$\{\{ needs\.plan\.outputs\.bundle_digest \}\}/);

  // Plan & aggregate contracts
  const planJob = extractYamlBlock(releaseTrainRaw, '\n  plan:\n', '\n  verify_scorecard:\n');
  assert.match(planJob, /marketplace_versions:\s*\$\{\{ steps\.validate\.outputs\.marketplace_versions \}\}/);
  assert.match(planJob, /release-train-manifest\.mjs/);
  assert.match(planJob, /## Breaking Changes/);
  assert.match(planJob, /## Compatibility Matrix/);
  assert.match(planJob, /name:\s*release-train-plan/);

  const aggJob = extractYamlBlock(releaseTrainRaw, '\n  aggregate:\n', null);
  assert.match(aggJob, /needs:\s*\[plan,\s*verify_scorecard,\s*marketplace,\s*images,\s*native_macos\]/);
  assert.match(aggJob, /always\(\) && needs\.plan\.result == 'success'/);
  assert.doesNotMatch(aggJob, /unverified-manual/);
  assert.doesNotMatch(aggJob, /releaseIndexSha256:\s*sha256Hex\(planBytes\)/);
  assert.match(aggJob, /assertValidReleaseTrainManifest/);
  assert.match(aggJob, /GITHUB_STEP_SUMMARY/);
  assert.match(aggJob, /name:\s*release-train-\$\{\{ inputs\.version \}\}/);
});

test('release-train.yml and publish-platform-images.yml have zero Yandex Cloud refs, SHA-pinned actions, and safe scripts', () => {
  assertWorkflowSecurityAndPinning('publish-platform-images.yml', publishImagesRaw);
  assertWorkflowSecurityAndPinning('release-train.yml', releaseTrainRaw);
});

test('publish-platform-images.yml preserves .pnpm via tar artifact and smoke-tests before push', () => {
  const prepareJob = extractYamlBlock(publishImagesRaw, '\n  prepare:\n', '\n  images:\n');
  assert.match(prepareJob, /tar -cf \.kb\/platform-deploy-artifacts\.tar -C \.kb deploy/);
  assert.match(prepareJob, /path:\s*\.kb\/platform-deploy-artifacts\.tar/);
  assert.doesNotMatch(prepareJob, /path:\s*\.kb\/deploy\/?/);

  const imagesJob = extractYamlBlock(publishImagesRaw, '\n  images:\n', '\n  manifest:\n');
  assert.match(imagesJob, /tar -xf \.kb\/platform-deploy-artifacts\.tar -C \.kb/);
  const buildIdx = imagesJob.indexOf('- name: Build image once with OCI labels (load for smoke check)');
  const smokeIdx = imagesJob.indexOf('tools/release/smoke-test-platform-image.sh');
  const pushIdx = imagesJob.indexOf('- name: Push smoke-verified image');
  assert.notEqual(buildIdx, -1, 'images job must build each image once with OCI labels');
  assert.notEqual(smokeIdx, -1, 'images job must run smoke-test-platform-image.sh');
  assert.notEqual(pushIdx, -1, 'images job must push the smoke-verified image');
  assert.ok(buildIdx < smokeIdx && smokeIdx < pushIdx, 'single build must precede smoke test, which must precede push');

  const smokeScriptRaw = readFileSync(new URL('./smoke-test-platform-image.sh', import.meta.url), 'utf8');
  assert.match(smokeScriptRaw, /docker run -d --network none/);
  assert.match(smokeScriptRaw, /docker rm -f "\$cid"/);
  assert.doesNotMatch(smokeScriptRaw, /timeout\s+\S+\s+docker run/);
  assert.match(smokeScriptRaw, /expect-workflow-guard/);
  assert.match(smokeScriptRaw, /expect-project-unknown/);
  assert.match(smokeScriptRaw, /expect-gateway-transport-guard/);
  assert.match(smokeScriptRaw, /probe_http_in_container/);
});

test('release-train.yml plan script computes stable marketplace_versions and rejects live runs without candidate identity', () => {
  const script = extractIndentedRunScript(releaseTrainRaw, 'Validate and resolve release train inputs');
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-train-validate-test-'));
  try {
    const outFile = join(tempRoot, 'output.env');
    execFileSync('touch', [outFile]);
    const baseEnv = {
      ...process.env,
      GITHUB_OUTPUT: outFile,
      INPUT_VERSION: '2.123.0',
      INPUT_CHANNEL: 'stable',
      INPUT_SOURCE_SHA: 'a'.repeat(40),
      DEFAULT_SHA: 'a'.repeat(40),
      INPUT_MARKETPLACE_PACKAGES: '["@kb-labs/commit","@kb-labs/adapters-fs"]',
      INPUT_BREAKING_CHANGES: '[]',
      INPUT_CANDIDATE_ID: 'platform-2.123.0-stable',
      INPUT_CANDIDATE_RUN_ID: '12345',
      INPUT_BUNDLE_DIGEST: 'b'.repeat(64),
      INPUT_PREVIOUS_VERSION: '2.122.0',
      INPUT_DRY_RUN: 'false',
    };

    const okRes = spawnSync('bash', ['-c', script], { env: baseEnv, encoding: 'utf8' });
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
    const lines = readFileSync(outFile, 'utf8');
    assert.match(
      lines,
      /^marketplace_versions=\{"@kb-labs\/commit":"2\.123\.0","@kb-labs\/adapters-fs":"2\.123\.0"\}$/m,
    );

    const missingCandidate = spawnSync('bash', ['-c', script], {
      env: { ...baseEnv, INPUT_CANDIDATE_ID: '', INPUT_CANDIDATE_RUN_ID: '', INPUT_BUNDLE_DIGEST: '' },
      encoding: 'utf8',
    });
    assert.notEqual(missingCandidate.status, 0, 'live train without candidate metadata must fail closed');
    assert.match(missingCandidate.stderr, /requires candidate_id, candidate_run_id, and bundle_digest/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('release-train.yml verify_scorecard and aggregate reject missing scorecard, wrong candidate/sha, tampered bundle, and compose fallback on live runs', () => {
  const verifyScript = extractIndentedRunScript(releaseTrainRaw, 'Verify scorecard passed and candidate release index');
  const aggScript = extractIndentedRunScript(releaseTrainRaw, 'Assemble and validate unified release-train-manifest.json');
  const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-train-verify-test-'));
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  try {
    symlinkSync(join(repoRoot, 'plugins'), join(tempRoot, 'plugins'));
    symlinkSync(join(repoRoot, 'tools'), join(tempRoot, 'tools'));
    const outFile = join(tempRoot, 'verify.env');
    writeFileSync(outFile, '');
    const scorecardDir = join(tempRoot, '.kb/release-train-in/scorecard');
    const npmDir = join(tempRoot, 'fixture-npm');
    const marketDir = join(tempRoot, 'fixture-market');
    const binsDir = join(tempRoot, 'fixture-bins');
    mkdirSync(scorecardDir, { recursive: true });
    mkdirSync(npmDir, { recursive: true });
    mkdirSync(marketDir, { recursive: true });
    mkdirSync(binsDir, { recursive: true });

    const pkgBytes = Buffer.from('pkg-bytes');
    writeFileSync(join(npmDir, 'example-2.123.0.tgz'), pkgBytes);
    writeFileSync(join(npmDir, 'manifest.json'), JSON.stringify([
      { name: 'example', version: '2.123.0', tarball: 'example-2.123.0.tgz', sha256: sha(pkgBytes) },
    ]));
    writeFileSync(join(marketDir, 'manifest.json'), '[]');
    writeFileSync(join(marketDir, 'marketplace-release-manifest.json'), '{}');
    writeFileSync(join(binsDir, 'kb-create-linux-amd64'), 'launcher');
    const indexPath = join(tempRoot, 'index.json');
    writeFileSync(indexPath, '{"platforms":[{"id":"platform","version":"2.123.0"}]}\n');
    const binManifestPath = join(tempRoot, 'binary-manifest.json');
    writeFileSync(binManifestPath, JSON.stringify({
      binaries: [{ id: 'kb-create', os: 'linux', arch: 'amd64', filename: 'kb-create-linux-amd64', sha256: sha(Buffer.from('launcher')) }],
    }));

    const candidateDir = join(tempRoot, '.kb/release-train-in/candidate');
    createCandidateBundle({
      candidateId: 'cand-1',
      commit: 'a'.repeat(40),
      flow: 'platform',
      version: '2.123.0',
      channel: 'stable',
      gate: { policy: 'release-cases', result: 'passed', runId: '100' },
      workflowRunId: '100',
      artifactsDir: npmDir,
      releaseIndexPath: indexPath,
      binaryManifestPath: binManifestPath,
      marketplaceArtifactsDir: marketDir,
      binariesDir: binsDir,
      outputDir: candidateDir,
    });
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const signingKey = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    const publicKeyBase64 = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
    const signed = signAndSealCandidateBundle({
      bundleDir: candidateDir,
      signingKey,
      expectedPublicKey: publicKeyBase64,
      channel: 'stable',
    });

    const env = {
      ...process.env,
      GITHUB_OUTPUT: outFile,
      CANDIDATE_ID: 'cand-1',
      CANDIDATE_RUN_ID: '100',
      BUNDLE_DIGEST: signed.bundleDigest,
      SOURCE_SHA: 'a'.repeat(40),
      VERSION: '2.123.0',
      CHANNEL: 'stable',
      KB_CREATE_RELEASE_INDEX_PUBLIC_KEY: publicKeyBase64,
    };

    const missingSc = spawnSync('bash', ['-c', verifyScript], { cwd: tempRoot, env, encoding: 'utf8' });
    assert.notEqual(missingSc.status, 0);
    assert.match(missingSc.stderr, /Missing release-scorecard\.json/);

    writeFileSync(join(scorecardDir, 'release-scorecard.json'), JSON.stringify({
      schema: 'kb.release-scorecard/v2',
      passed: false,
      candidateId: 'release-candidate-cand-1',
      sourceSha: 'a'.repeat(40),
    }));
    const failedSc = spawnSync('bash', ['-c', verifyScript], { cwd: tempRoot, env, encoding: 'utf8' });
    assert.notEqual(failedSc.status, 0);
    assert.match(failedSc.stderr, /did not pass/);

    // Wrong candidateId must fail closed.
    writeFileSync(join(scorecardDir, 'release-scorecard.json'), JSON.stringify({
      schema: 'kb.release-scorecard/v2',
      passed: true,
      candidateId: 'other-cand',
      sourceSha: 'a'.repeat(40),
    }));
    const wrongCand = spawnSync('bash', ['-c', verifyScript], { cwd: tempRoot, env, encoding: 'utf8' });
    assert.notEqual(wrongCand.status, 0);
    assert.match(wrongCand.stderr, /candidateId/);

    // Wrong sourceSha must fail closed.
    writeFileSync(join(scorecardDir, 'release-scorecard.json'), JSON.stringify({
      schema: 'kb.release-scorecard/v2',
      passed: true,
      candidateId: 'release-candidate-cand-1',
      sourceSha: 'f'.repeat(40),
    }));
    const wrongSha = spawnSync('bash', ['-c', verifyScript], { cwd: tempRoot, env, encoding: 'utf8' });
    assert.notEqual(wrongSha.status, 0);
    assert.match(wrongSha.stderr, /sourceSha/);

    // Valid scorecard from the same candidate run where workflow head_sha != source_sha passes.
    writeFileSync(join(scorecardDir, 'release-scorecard.json'), JSON.stringify({
      schema: 'kb.release-scorecard/v2',
      passed: true,
      candidateId: 'release-candidate-cand-1',
      sourceSha: 'c'.repeat(40),
    }));
    const sameRunRes = spawnSync('bash', ['-c', verifyScript], {
      cwd: tempRoot,
      env: { ...env, SCORECARD_RUN_ID: '100', SCORECARD_RUN_HEAD_SHA: 'c'.repeat(40) },
      encoding: 'utf8',
    });
    assert.equal(sameRunRes.status, 0, sameRunRes.stderr || sameRunRes.stdout);
    assert.match(readFileSync(outFile, 'utf8'), new RegExp(`scorecard_source_sha=${'c'.repeat(40)}`));

    // Foreign scorecard run with head_sha != source_sha must fail closed.
    const foreignRunRes = spawnSync('bash', ['-c', verifyScript], {
      cwd: tempRoot,
      env: { ...env, SCORECARD_RUN_ID: '999', SCORECARD_RUN_HEAD_SHA: 'c'.repeat(40) },
      encoding: 'utf8',
    });
    assert.notEqual(foreignRunRes.status, 0);
    assert.match(foreignRunRes.stderr, /sourceSha/);

    // Valid scorecard + signed canonical bundle passes.
    writeFileSync(join(scorecardDir, 'release-scorecard.json'), JSON.stringify({
      schema: 'kb.release-scorecard/v2',
      passed: true,
      candidateId: 'release-candidate-cand-1',
      sourceSha: 'a'.repeat(40),
    }));
    const validRes = spawnSync('bash', ['-c', verifyScript], { cwd: tempRoot, env, encoding: 'utf8' });
    assert.equal(validRes.status, 0, validRes.stderr || validRes.stdout);
    const verifyOut = readFileSync(outFile, 'utf8');
    assert.match(verifyOut, new RegExp(`release_index_sha256=${sha(readFileSync(join(candidateDir, 'release-index.json')))}`));

    // Tampering with release-index.json must fail canonical verifyCandidateBundle even if provenance unchanged.
    writeFileSync(join(candidateDir, 'release-index.json'), '{"platforms":[{"id":"platform","version":"9.9.9"}]}\n');
    const tamperedBundle = spawnSync('bash', ['-c', verifyScript], { cwd: tempRoot, env, encoding: 'utf8' });
    assert.notEqual(tamperedBundle.status, 0);
    assert.match(tamperedBundle.stderr, /Candidate (payload digest|bundle digest)/);

    assert.match(aggScript, /docker-compose\.yml fallback is forbidden/);
    assert.match(aggScript, /release-index\.json digest mismatch/);
    assert.match(aggScript, /Live release train requires release-scorecard\.json/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('release-platform.yml gates GitHub Release notes (platform-v*) on waitAndPromote == true', () => {
  const workflowRaw = readFileSync(new URL('../../.kb/workflows/release-platform.yml', import.meta.url), 'utf8');
  const releaseBlock = extractYamlBlock(workflowRaw, '- name: Publish GitHub Release notes\n', null);
  assert.match(releaseBlock, /if:\s*\$\{\{\s*inputs\.channel == 'stable' && inputs\.waitAndPromote == true\s*\}\}/);
});
