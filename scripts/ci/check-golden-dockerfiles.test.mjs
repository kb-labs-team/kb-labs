import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateDockerfile } from './check-golden-dockerfiles.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const script = path.join(root, 'scripts/ci/check-golden-dockerfiles.mjs');

function runCli(args = []) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('KB_DEVKIT_')),
  );
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
}

test('S-386.3: repository golden Dockerfiles pass validation CLI', () => {
  const result = runCli();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.issues, []);
});

test('S-386.3: golden-images.json declares both golden images and sandbox runtime contract', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'infra/docker/golden-images.json'), 'utf8'));
  assert.ok(manifest.bannedTags.includes('latest'));
  assert.equal(manifest.digestPinningPolicy.promotionInInfra, 'sha256-digest-required');

  const runtimeBase = manifest.images.find((img) => img.name === 'kb-runtime-base');
  const sandboxRunner = manifest.images.find((img) => img.name === 'kb-sandbox-runner');
  assert.ok(runtimeBase);
  assert.ok(sandboxRunner);
  assert.equal(runtimeBase.nonRoot, true);
  assert.equal(sandboxRunner.uid, 10001);
  assert.ok(sandboxRunner.requiredRuntimeFlags.includes('--read-only'));
  assert.ok(sandboxRunner.requiredRuntimeFlags.includes('--cap-drop=ALL'));
  assert.ok(sandboxRunner.requiredRuntimeFlags.includes('--security-opt=no-new-privileges:true'));
  assert.ok(sandboxRunner.requiredRuntimeFlags.includes('--pids-limit=128'));
});

test('S-386.3: rejects :latest and unversioned FROM references', () => {
  const latestIssues = validateDockerfile({
    imageSpec: { name: 'kb-runtime-base', dockerfile: 'Dockerfile' },
    content: 'FROM node:latest\nUSER node\n',
  });
  assert.ok(latestIssues.some((issue) => issue.message.includes('banned tag ":latest"')));

  const unversionedIssues = validateDockerfile({
    imageSpec: { name: 'kb-runtime-base', dockerfile: 'Dockerfile' },
    content: 'FROM node\nUSER node\n',
  });
  assert.ok(unversionedIssues.some((issue) => issue.message.includes('unversioned')));
});

test('S-386.3: accepts digest-pinned FROM and multi-stage alias references', () => {
  const digest = 'a'.repeat(64);
  const issues = validateDockerfile({
    imageSpec: { name: 'kb-runtime-base', dockerfile: 'Dockerfile' },
    content: [
      `FROM node:24.18.1-bookworm-slim@sha256:${digest} AS base`,
      'FROM base AS runner',
      'USER node',
    ].join('\n'),
  });
  assert.deepEqual(issues, []);
});

test('S-386.3: rejects missing USER, USER root, and USER 0:0', () => {
  const missingUser = validateDockerfile({
    imageSpec: { name: 'kb-runtime-base', dockerfile: 'Dockerfile' },
    content: 'FROM node:24.18.1-bookworm-slim\n',
  });
  assert.ok(missingUser.some((issue) => issue.message.includes('missing an explicit non-root USER')));

  const rootUser = validateDockerfile({
    imageSpec: { name: 'kb-runtime-base', dockerfile: 'Dockerfile' },
    content: 'FROM node:24.18.1-bookworm-slim\nUSER root\n',
  });
  assert.ok(rootUser.some((issue) => issue.message.includes('privileged user')));

  const uidZero = validateDockerfile({
    imageSpec: { name: 'kb-runtime-base', dockerfile: 'Dockerfile' },
    content: 'FROM node:24.18.1-bookworm-slim\nUSER 0:0\n',
  });
  assert.ok(uidZero.some((issue) => issue.message.includes('privileged user')));
});

test('S-386.3: rejects chmod 777 and chmod 666', () => {
  const chmod777 = validateDockerfile({
    imageSpec: { name: 'kb-runtime-base', dockerfile: 'Dockerfile' },
    content: 'FROM node:24.18.1-bookworm-slim\nRUN chmod 777 /app\nUSER node\n',
  });
  assert.ok(chmod777.some((issue) => issue.message.includes('777/666')));

  const chmod666 = validateDockerfile({
    imageSpec: { name: 'kb-runtime-base', dockerfile: 'Dockerfile' },
    content: 'FROM node:24.18.1-bookworm-slim\nRUN chmod -R 666 /app/config\nUSER node\n',
  });
  assert.ok(chmod666.some((issue) => issue.message.includes('777/666')));
});

test('S-386.3: enforces npm/npx/corepack/yarn/yarnpkg removal, baseImage, user, and UID >= 10000', () => {
  const issues = validateDockerfile({
    imageSpec: {
      name: 'kb-sandbox-runner',
      dockerfile: 'Dockerfile',
      baseImage: 'node:24.18.1-bookworm-slim',
      user: '10001:10001',
      minUid: 10000,
      forbiddenBinaries: ['npm', 'npx', 'corepack', 'yarn', 'yarnpkg'],
    },
    content: 'FROM node:22-bookworm-slim\nUSER 1000:1000\n',
  });
  assert.ok(issues.some((issue) => issue.message.includes('baseImage')));
  assert.ok(issues.some((issue) => issue.message.includes('does not match golden manifest user')));
  assert.ok(issues.some((issue) => issue.message.includes('UID >= 10000')));
  assert.ok(issues.some((issue) => issue.message.includes('"npm"')));
  assert.ok(issues.some((issue) => issue.message.includes('"npx"')));
  assert.ok(issues.some((issue) => issue.message.includes('"corepack"')));
  assert.ok(issues.some((issue) => issue.message.includes('"yarn"')));
  assert.ok(issues.some((issue) => issue.message.includes('"yarnpkg"')));
});

test('S-386.3: CLI exits non-zero with JSON issues when fixture fails validation', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'kb-golden-docker-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  mkdirSync(path.join(tmpDir, 'infra/docker'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'Dockerfile.bad'), 'FROM node:latest\nRUN chmod 777 /app\nUSER root\n');
  const manifestPath = path.join(tmpDir, 'golden.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      bannedTags: ['latest'],
      images: [{ name: 'bad-image', dockerfile: 'Dockerfile.bad' }],
    }),
  );

  const result = runCli(['--root', tmpDir, '--manifest', manifestPath]);
  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.issues.length >= 3);
});
