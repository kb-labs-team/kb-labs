import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const readText = (relPath) => readFileSync(join(root, relPath), 'utf8');
const loadYaml = (relPath) => load(readText(relPath));

const YQ_VERSION = 'v4.45.1';
const YQ_SHA256 = '654d2943ca1d3be2024089eb4f270f4070f491a0610481d128509b2834870049';
const KB_DEPLOY_VERSION = 'v2.124.0-binaries';
const KB_DEPLOY_SHA256 = '99a59be360f754378ef5c14ff65d5f1f6f6768daed7621f71f407b8fdf54c3bd';
const SETUP_HELM_SHA = 'b9e51907a09c216f16ebe8536097933489208112';

// case: S-386.4
test('preview.yml isolates untrusted PR builds from SSH deploy with least-privilege permissions and pinned yq', () => {
  const wf = loadYaml('.github/workflows/preview.yml');
  assert.deepEqual(wf.permissions, { contents: 'read' });

  const affected = wf.jobs.affected;
  assert.ok(affected, 'affected job must exist');
  assert.equal(affected.name, 'Preview / Detect affected services');
  assert.deepEqual(affected.permissions, { contents: 'read' });
  assert.equal(affected['timeout-minutes'], 10);
  assert.ok(affected.outputs['image-tag'], 'affected job must emit image-tag');
  const detectStep = affected.steps.find((s) => s.id === 'detect');
  assert.match(detectStep.run, /BASE_SHA.*\[0-9a-fA-F\]\{40\}/);
  assert.match(detectStep.run, /HEAD_SHA.*\[0-9a-fA-F\]\{40\}/);
  assert.match(detectStep.run, /git rev-parse --short "\$HEAD_SHA"/);
  assert.match(detectStep.run, /IMAGE_TAG.*\[0-9a-f\]\{7,12\}/);

  const build = wf.jobs.build;
  assert.ok(build, 'build job must exist');
  assert.equal(build.name, 'Preview / Build preview images');
  assert.equal(build.needs, 'affected');
  assert.equal(build['timeout-minutes'], 30);
  assert.deepEqual(build.permissions, { contents: 'read', packages: 'write' });
  assert.equal(build.environment, undefined, 'build job must NOT use environment: preview');

  const buildSerialized = JSON.stringify(build);
  const buildScripts = build.steps.map((s) => s.run ?? '').join('\n');
  assert.doesNotMatch(buildSerialized, /PREVIEW_SSH_/, 'build job must NOT reference PREVIEW_SSH_* secrets');
  assert.doesNotMatch(buildSerialized, /preview\.key/, 'build job must NOT handle SSH keys');
  assert.match(buildScripts, new RegExp(YQ_VERSION), 'build job must pin yq version');
  assert.match(buildScripts, new RegExp(YQ_SHA256), 'build job must pin yq SHA-256');
  const yqVerifyIdx = buildScripts.indexOf('sha256sum -c -');
  const yqInstallIdx = buildScripts.indexOf('install -m 0755 "$tmp_yq" /usr/local/bin/yq');
  assert.ok(yqVerifyIdx >= 0 && yqInstallIdx > yqVerifyIdx, 'build job must verify yq sha256sum BEFORE install -m 0755');
  assert.match(buildScripts, /git show "\$\{BASE_SHA\}:infra\/preview\/deploy\.yaml\.tmpl"/, 'build job must read deploy.yaml.tmpl from BASE_SHA');
  assert.match(buildScripts, /go build -o kb-devkit \./, 'build job must build kb-devkit from tools/kb-devkit main package');
  assert.doesNotMatch(buildSerialized, /releases\/latest/, 'build job must not pull mutable latest releases');
  assert.match(buildScripts, /--password-stdin/, 'build job must log into ghcr.io via stdin');

  const buildCheckout = build.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(buildCheckout.with['persist-credentials'], false);
  assert.equal(buildCheckout.with['fetch-depth'], 0);

  const deploy = wf.jobs.deploy;
  assert.ok(deploy, 'deploy job must exist');
  assert.equal(deploy.name, 'Preview / Deploy preview');
  assert.deepEqual(deploy.needs, ['affected', 'build']);
  assert.equal(deploy.environment, 'preview');
  assert.equal(deploy['timeout-minutes'], 15);
  assert.deepEqual(deploy.permissions, {
    contents: 'read',
    'pull-requests': 'write',
    packages: 'read',
  });

  const deployCheckout = deploy.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(deployCheckout.with.ref, '${{ github.event.pull_request.base.sha }}', 'deploy job must checkout ONLY base SHA');
  assert.equal(deployCheckout.with['persist-credentials'], false);

  const deploySerialized = JSON.stringify(deploy);
  const deployScripts = deploy.steps.map((s) => s.run ?? '').join('\n');
  assert.doesNotMatch(deploySerialized, /docker build/, 'deploy job must not build untrusted PR images');
  assert.doesNotMatch(deploySerialized, /kb-devkit bundle/, 'deploy job must not bundle PR packages');
  assert.doesNotMatch(deploySerialized, /releases\/latest/, 'deploy job must not download mutable latest tools');
  assert.doesNotMatch(deploySerialized, /kb-deploy apply/, 'deploy job must not execute kb-deploy against PR files');
  assert.match(deployScripts, /git rev-parse HEAD.*==.*"\$BASE_SHA"/, 'deploy job must assert checked-out HEAD matches BASE_SHA');
  assert.match(deployScripts, /docker compose .* up -d --no-deps -- "\$SVC"/, 'deploy job must pass --no-deps to docker compose up');
  assert.match(deployScripts, /--password-stdin/, 'deploy job must login to ghcr.io via stdin on remote');
  assert.match(deployScripts, /StrictHostKeyChecking=yes/, 'deploy job must enforce pinned host keys');
  assert.ok(deploy.steps.some((s) => s.if === 'always()' && /rm -f ~\/\.ssh\/preview\.key/.test(s.run ?? '')));
});

// case: S-386.4
test('kb-deploy-apply.yml enforces minimal permissions, pins default version, and verifies SHA-256 before install', () => {
  const wf = loadYaml('.github/workflows/kb-deploy-apply.yml');
  assert.deepEqual(wf.permissions, { contents: 'read' });

  const inputs = wf.on.workflow_call.inputs;
  assert.equal(inputs['kb-deploy-version'].default, KB_DEPLOY_VERSION);
  assert.notEqual(inputs['kb-deploy-version'].default, 'latest');
  assert.equal(inputs['kb-deploy-sha256'].type, 'string');
  assert.equal(inputs['kb-deploy-sha256'].default, '');

  assert.deepEqual(wf.jobs.plan.permissions, { contents: 'read' });
  const planCheckout = wf.jobs.plan.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(planCheckout.with['persist-credentials'], false);

  assert.deepEqual(wf.jobs.apply.permissions, { contents: 'write' });

  for (const jobId of ['plan', 'apply']) {
    const installStep = wf.jobs[jobId].steps.find((s) => s.name === 'Install kb-deploy');
    assert.ok(installStep, `${jobId} must have Install kb-deploy step`);
    assert.equal(installStep.env.SHA256_INPUT, '${{ inputs.kb-deploy-sha256 }}');
    assert.match(installStep.run, /VERSION.*!=.*"latest"/, `${jobId} must reject mutable latest`);
    assert.match(installStep.run, new RegExp(KB_DEPLOY_VERSION), `${jobId} must pin ${KB_DEPLOY_VERSION}`);
    assert.match(installStep.run, new RegExp(KB_DEPLOY_SHA256), `${jobId} must pin SHA-256 for ${KB_DEPLOY_VERSION}`);
    assert.match(installStep.run, /checksums\.txt/, `${jobId} must support release checksums.txt fallback`);
    assert.match(installStep.run, /\$2 == asset/, `${jobId} must match exact asset field in checksums.txt`);
    assert.match(installStep.run, /sub\(\/\\r\$\/, ""\)/, `${jobId} must strip CR from checksums.txt`);
    assert.match(installStep.run, /count == 1/, `${jobId} must fail if checksums.txt has duplicate matches`);
    assert.match(installStep.run, /\^\[a-f0-9\]\{64\}\$/, `${jobId} must validate 64 lowercase hex SHA-256`);
    const verifyIdx = installStep.run.indexOf('sha256sum -c -');
    const installIdx = installStep.run.indexOf('install -m 0755');
    assert.ok(verifyIdx >= 0 && installIdx > verifyIdx, `${jobId} must verify sha256sum BEFORE install -m 0755`);
    assert.match(installStep.run, /kb-deploy --version/, `${jobId} must run kb-deploy --version after install`);
    assert.doesNotMatch(installStep.run, /releases\/latest/, `${jobId} must not query releases/latest`);

    const runStep = wf.jobs[jobId].steps.find((s) => s.name?.toLowerCase() === jobId);
    assert.match(runStep.run, /"\$MANIFEST" != -\* && "\$MANIFEST" != \/\*/, `${jobId} must reject leading - and / in MANIFEST`);
  }
  const commitStep = wf.jobs.apply.steps.find((s) => s.name === 'Commit lock file (artifact mode)');
  assert.match(commitStep.run, /dirname -- "\$MANIFEST"/, 'apply must pass -- to dirname');
  assert.match(commitStep.run, /git add -- "\$LOCK"/, 'apply must pass -- to git add');
});

// case: S-386.4
test('preview-teardown.yml, security.yml, ci.yml, and infra/preview/deploy.yaml.tmpl satisfy supply-chain hardening', () => {
  const teardown = loadYaml('.github/workflows/preview-teardown.yml');
  assert.deepEqual(teardown.permissions, { contents: 'read', 'pull-requests': 'write' });
  const writeKeyStep = teardown.jobs.teardown.steps.find((s) => s.name === 'Write SSH key');
  const umaskIdx = writeKeyStep.run.indexOf('umask 077');
  const keyWriteIdx = writeKeyStep.run.indexOf('> ~/.ssh/preview.key');
  assert.ok(umaskIdx >= 0 && keyWriteIdx > umaskIdx, 'preview-teardown.yml must set umask 077 before writing preview.key');

  const security = loadYaml('.github/workflows/security.yml');
  assert.deepEqual(security.jobs['audit-npm'].permissions, { contents: 'read' });

  const ciRaw = readText('.github/workflows/ci.yml');
  assert.match(
    ciRaw,
    new RegExp(`uses:\\s+azure/setup-helm@${SETUP_HELM_SHA}\\s+#\\s*v4\\.3\\.0`),
    'ci.yml must pin azure/setup-helm to immutable commit SHA',
  );
  assert.doesNotMatch(ciRaw, /uses:\s+azure\/setup-helm@v\d/, 'ci.yml must not reference mutable azure/setup-helm tag');

  const deployTmpl = loadYaml('infra/preview/deploy.yaml.tmpl');
  assert.ok(deployTmpl.targets['kb-gateway'].watch.includes('services/gateway/**'));
  assert.ok(!deployTmpl.targets['kb-gateway'].watch.includes('plugins/gateway/**'));
  assert.equal(deployTmpl.targets['kb-gateway'].dockerfile, 'services/gateway/app/Dockerfile');
});
