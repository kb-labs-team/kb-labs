import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IMAGE_NAMES } from './generate-platform-image-manifest.mjs';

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
  const nextStepIdx = afterStep.search(/\n      - (?:name|uses):/);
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
  assert.equal(tagLatestMatches[0][1], 'true');
  assert.equal(tagLatestMatches[1][1], 'true');

  assert.match(publishImagesRaw, /preview_manifest_artifact:/);
  assert.match(publishImagesRaw, /preview_manifest_sha256:/);

  const previewJob = extractYamlBlock(publishImagesRaw, '\n  preview_manifest:\n', '\n  compose:\n');
  assert.match(previewJob, /needs:\s*\[prepare,\s*images\]/);
  assert.match(previewJob, /push_images == 'false'/);
  assert.match(previewJob, /preview_manifest_artifact:\s*platform-images-preview-manifest/);
  assert.match(previewJob, /platform-images-preview\.json/);
  assert.match(previewJob, /platform-images-preview\.sha256/);

  const tagStep = extractIndentedRunScript(publishImagesRaw, 'Resolve image tags');
  assert.match(tagStep, /\[ "\$EVENT_NAME" = "release" \] \|\| \[ "\$IS_STABLE" = "true" \]/);
  assert.match(tagStep, /\[ "\$TAG_LATEST" = "true" \]/);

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

  // Producer jobs: marketplace, images, native_macos
  const mpJob = extractYamlBlock(releaseTrainRaw, '\n  marketplace:\n', '\n  images:\n');
  assert.match(mpJob, /uses:\s*\.\/\.github\/workflows\/release-marketplace-package\.yml/);
  assert.match(mpJob, /fromJSON\(needs\.plan\.outputs\.marketplace_count\) > 0/);
  assert.match(mpJob, /dry_run:\s*\$\{\{ inputs\.dry_run \}\}/);

  const imagesJob = extractYamlBlock(releaseTrainRaw, '\n  images:\n', '\n  native_macos:\n');
  assert.match(imagesJob, /uses:\s*\.\/\.github\/workflows\/publish-platform-images\.yml/);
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
  const planJob = extractYamlBlock(releaseTrainRaw, '\n  plan:\n', '\n  marketplace:\n');
  assert.match(planJob, /release-train-manifest\.mjs/);
  assert.match(planJob, /## Breaking Changes/);
  assert.match(planJob, /## Compatibility Matrix/);
  assert.match(planJob, /name:\s*release-train-plan/);

  const aggJob = extractYamlBlock(releaseTrainRaw, '\n  aggregate:\n', null);
  assert.match(aggJob, /needs:\s*\[plan,\s*marketplace,\s*images,\s*native_macos\]/);
  assert.match(aggJob, /always\(\) && needs\.plan\.result == 'success'/);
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
  const smokeIdx = imagesJob.indexOf('tools/release/smoke-test-platform-image.sh');
  const pushIdx = imagesJob.indexOf('- name: Build and push image');
  assert.notEqual(smokeIdx, -1, 'images job must run smoke-test-platform-image.sh');
  assert.notEqual(pushIdx, -1, 'images job must have Build and push image step');
  assert.ok(smokeIdx < pushIdx, 'smoke test must run before Build and push image');

  const smokeScriptRaw = readFileSync(new URL('./smoke-test-platform-image.sh', import.meta.url), 'utf8');
  assert.match(smokeScriptRaw, /docker run -d --network none/);
  assert.match(smokeScriptRaw, /docker rm -f "\$cid"/);
  assert.doesNotMatch(smokeScriptRaw, /timeout\s+\S+\s+docker run/);
  assert.match(smokeScriptRaw, /kb-rest-api\|kb-mcp\|kb-workflow\)/);
  assert.match(
    smokeScriptRaw,
    /Platform startup failed' && ! printf '%s\\n' "\$output" \| grep -Eq 'KB_PROJECT_UNKNOWN'/,
  );
  assert.match(smokeScriptRaw, /KB_PROJECT_UNKNOWN\|Platform startup failed/);
  assert.match(smokeScriptRaw, /if \[ "\$status" != "running" \]; then/);
});
