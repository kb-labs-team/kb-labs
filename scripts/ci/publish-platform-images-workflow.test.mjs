import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';
import { IMAGE_NAMES } from '../../tools/release/generate-platform-image-manifest.mjs';

const workflow = yaml.load(
  readFileSync(new URL('../../.github/workflows/publish-platform-images.yml', import.meta.url), 'utf8'),
);

test('publish-platform-images workflow supports release, workflow_dispatch, and workflow_call triggers', () => {
  assert.ok(Object.hasOwn(workflow.on, 'release'));
  assert.deepEqual(workflow.on.release.types, ['published']);
  assert.ok(Object.hasOwn(workflow.on, 'workflow_dispatch'));
  assert.ok(Object.hasOwn(workflow.on, 'workflow_call'));
  assert.equal(workflow.on.workflow_dispatch.inputs.channel.default, 'canary');
  assert.equal(workflow.on.workflow_call.inputs.channel.default, 'canary');
  assert.equal(workflow.on.workflow_dispatch.inputs.push_images.default, true);
  assert.equal(workflow.on.workflow_call.inputs.push_images.default, true);
  assert.ok(Object.hasOwn(workflow.on.workflow_call.outputs, 'manifest_artifact'));
  assert.ok(Object.hasOwn(workflow.on.workflow_call.outputs, 'manifest_sha256'));
});

test('image matrix matches IMAGE_NAMES from generate-platform-image-manifest.mjs', () => {
  const matrixImages = workflow.jobs.images.strategy.matrix.include.map((entry) => entry.image);
  assert.deepEqual(matrixImages, [...IMAGE_NAMES]);
});

test('latest tag is only emitted on stable channel when tag_latest is explicitly true', () => {
  const tagStep = workflow.jobs.images.steps.find((step) => step.id === 'tags');
  assert.ok(tagStep, 'expected Resolve image tags step');
  assert.match(tagStep.run, /\[ "\$IS_STABLE" = "true" \] && \[ "\$TAG_LATEST" = "true" \]/);
  assert.match(tagStep.run, /:latest/);
  const buildStep = workflow.jobs.images.steps.find((step) => step.id === 'build');
  assert.ok(buildStep, 'expected Build and push image step');
  assert.equal(buildStep.with.tags, '${{ steps.tags.outputs.tags }}');
  assert.doesNotMatch(String(buildStep.with.tags), /:latest/);
});

test('images record digest artifacts and manifest job emits, uploads, and attests platform-images.json', () => {
  const recordStep = workflow.jobs.images.steps.find((step) => step.name === 'Record image digest');
  assert.ok(recordStep);
  assert.match(recordStep.if, /push_images == 'true'/);
  assert.match(recordStep.run, /sha256:/);

  const uploadDigestStep = workflow.jobs.images.steps.find((step) => step.name === 'Upload image digest');
  assert.ok(uploadDigestStep);
  assert.equal(uploadDigestStep.with.name, 'platform-image-digest-${{ matrix.image }}');

  const manifestJob = workflow.jobs.manifest;
  assert.ok(manifestJob);
  assert.deepEqual(manifestJob.needs, ['prepare', 'images']);
  assert.deepEqual(manifestJob.permissions, {
    contents: 'write',
    packages: 'read',
    'id-token': 'write',
    attestations: 'write',
  });
  assert.match(manifestJob.if, /has_candidate_metadata == 'true'/);
  assert.match(manifestJob.if, /push_images == 'true'/);

  const generateStep = manifestJob.steps.find((step) => step.id === 'generate');
  assert.ok(generateStep);
  assert.match(generateStep.run, /tools\/release\/generate-platform-image-manifest\.mjs/);
  assert.match(generateStep.run, /--out platform-images\.json/);
  assert.match(generateStep.run, /--sha256-out platform-images\.sha256/);

  const uploadManifestStep = manifestJob.steps.find((step) => step.name === 'Upload platform images manifest');
  assert.ok(uploadManifestStep);
  assert.equal(uploadManifestStep.with.name, 'platform-images-manifest');
  assert.match(uploadManifestStep.with.path, /platform-images\.json/);
  assert.match(uploadManifestStep.with.path, /platform-images\.sha256/);

  const attestStep = manifestJob.steps.find((step) => step.uses?.startsWith('actions/attest-build-provenance@'));
  assert.ok(attestStep);
  assert.match(attestStep.uses, /^actions\/attest-build-provenance@[0-9a-f]{40}$/);
  assert.equal(attestStep.with['subject-path'], 'platform-images.json');

  const releaseUploadStep = manifestJob.steps.find((step) => step.name === 'Upload image manifest to GitHub Release');
  assert.ok(releaseUploadStep);
  assert.equal(releaseUploadStep.if, "github.event_name == 'release'");
  assert.match(releaseUploadStep.run, /platform-images\.json platform-images\.sha256/);
});

test('all checkouts disable persist-credentials, all actions are SHA-pinned, and no run script interpolates expressions', () => {
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses) {
        assert.match(step.uses, /@[0-9a-f]{40}$/, `unpinned action in ${jobName}: ${step.uses}`);
      }
      if (step.uses?.startsWith('actions/checkout@')) {
        assert.equal(step.with?.['persist-credentials'], false, `missing persist-credentials: false in ${jobName}`);
      }
      if (step.run) {
        assert.doesNotMatch(step.run, /\$\{\{/, `unsafe expression interpolation in run script of ${jobName}: ${step.name}`);
      }
    }
  }
});
