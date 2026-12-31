import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { load as loadYaml } from 'js-yaml';
import semver from 'semver';
import { rewriteCanaryPlanVersions } from './release-preflight-version.mjs';
import {
  discoverDefaultForAdapters,
  readConfiguredWorkspaceAdapters,
  resolveWorkspaceCliRoots,
} from './resolve-workspace-cli-roots.mjs';
import { readPlatformReleaseConfig } from '../tools/kb-create/scripts/platform-release-config.mjs';
import { releaseFlowBuildDevDeps, releaseFlowRoots } from '../tools/kb-create/scripts/release-flow-roots.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const scriptPath = fileURLToPath(new URL('./release-build-preflight.sh', import.meta.url));
const candidateWorkflowPath = fileURLToPath(new URL('../.github/workflows/release-build-candidate.yml', import.meta.url));
const candidateActionPath = fileURLToPath(new URL('../.github/actions/release-build-preflight/action.yml', import.meta.url));

test('release preflight dynamically resolves workspace and defaultFor adapter roots before release plan', () => {
  const source = readFileSync(scriptPath, 'utf8');
  assert.match(
    source,
    /^packages="\$\(node scripts\/resolve-workspace-cli-roots\.mjs @kb-labs\/cli-bin @kb-labs\/release\)"$/m,
    'release-build-preflight.sh must delegate root resolution to scripts/resolve-workspace-cli-roots.mjs',
  );
  assert.match(source, /^test -n "\$packages"$/m, 'release-build-preflight.sh must fail closed on empty resolved roots');
  assert.doesNotMatch(
    source,
    /@kb-labs\/adapters-/,
    'release-build-preflight.sh must not hardcode @kb-labs/adapters-* package names',
  );

  const resolved = new Set(resolveWorkspaceCliRoots({
    repoRoot,
    seedPackages: ['@kb-labs/cli-bin', '@kb-labs/release'],
  }));
  const expected = new Set([
    ...readConfiguredWorkspaceAdapters(repoRoot),
    ...discoverDefaultForAdapters(repoRoot).keys(),
  ]);
  const missing = [...expected].filter(pkg => !resolved.has(pkg)).sort();
  assert.deepEqual(
    missing,
    [],
    `resolveWorkspaceCliRoots is missing workspace/defaultFor adapter(s): ${missing.join(', ')}`,
  );
});

test('preflight canary versions keep an all-numeric leading-zero SHA prefix SemVer-valid', () => {
  const plan = {
    packages: [{ name: '@kb-labs/cli', nextVersion: '2.121.0-canary.4' }],
  };

  rewriteCanaryPlanVersions(plan, '0123456789abcdef0123456789abcdef01234567', 'preflight');

  assert.equal(plan.packages[0].nextVersion, '2.121.0-preflight.sha012345678');
  assert.equal(semver.valid(plan.packages[0].nextVersion), plan.packages[0].nextVersion);
});

test('candidate canary versions keep an all-numeric leading-zero SHA prefix SemVer-valid', () => {
  const plan = {
    packages: [{ name: '@kb-labs/cli', nextVersion: '2.121.0-canary.4' }],
  };

  rewriteCanaryPlanVersions(plan, '0123456789abcdef0123456789abcdef01234567', 'candidate');

  assert.equal(plan.packages[0].nextVersion, '2.121.0-canary.sha012345678');
  assert.equal(semver.valid(plan.packages[0].nextVersion), plan.packages[0].nextVersion);
});

test('candidate job expands the shared build once and leaves only hosted-only steps afterward', () => {
  const workflow = loadYaml(readFileSync(candidateWorkflowPath, 'utf8'));
  const prepareSteps = workflow.jobs['prepare-candidate'].steps;
  const steps = workflow.jobs.build.steps;
  const unitGate = workflow.jobs['unit-test-gate'];
  assert.equal(unitGate.uses, './.github/workflows/remote-verify.yml');
  assert.deepEqual(unitGate.with, {
    profile: 'candidate',
    target_sha: '${{ inputs.commit_sha }}',
    job_prefix: 'Workspace unit verification / ',
  });
  const remoteVerify = loadYaml(readFileSync(fileURLToPath(new URL('../.github/workflows/remote-verify.yml', import.meta.url)), 'utf8'));
  assert.equal(remoteVerify.on.workflow_call.inputs.target_sha.required, true);
  assert.equal(remoteVerify.jobs.verdict.steps.find(step => step.name === 'Aggregate commit-bound verdict').env.VERIFICATION_SHA, '${{ inputs.target_sha || github.sha }}');
  assert.ok(remoteVerify.jobs.prepare.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref.includes('inputs.target_sha'), 'reusable verifier must check out the requested SHA');
  assert.ok(workflow.jobs['candidate-acceptance'].needs.includes('unit-test-gate'), 'candidate acceptance barrier must wait for workspace unit verification');
  assert.ok(workflow.jobs['candidate-acceptance'].needs.includes('platform-e2e-gate'), 'candidate acceptance barrier must wait for platform E2E');
  assert.ok(workflow.jobs['candidate-acceptance'].needs.includes('prepare-candidate'), 'candidate acceptance barrier must wait for unsigned candidate prepare');
  assert.ok(workflow.jobs.build.needs.includes('candidate-acceptance'), 'signing build must wait for candidate-acceptance barrier');
  assert.ok(!workflow.jobs['marketplace-candidate-stage'], 'Marketplace packages must be staged inside prepare-candidate after its version rewrite');
  assert.match(workflow.jobs.build.if, /needs\.candidate-acceptance\.result == 'success'/, 'candidate-acceptance must succeed before signing');
  const buildActionIndexes = prepareSteps.flatMap((step, index) => step.uses === './.github/actions/release-build-preflight' ? [index] : []);
  assert.equal(buildActionIndexes.length, 1, 'prepare-candidate job must invoke the shared release-build action exactly once');

  const action = loadYaml(readFileSync(candidateActionPath, 'utf8'));
  const preflightEntrypoints = action.runs.steps.filter(step => step.run === 'bash scripts/release-build-preflight.sh "$FLOW" "$CHANNEL" "$COMMIT_SHA" "$MODE" "$EXPECTED_VERSION"');
  assert.equal(preflightEntrypoints.length, 1, 'shared action must execute the release preflight exactly once');
  const candidateBuild = prepareSteps[buildActionIndexes[0]];
  assert.equal(candidateBuild.with['candidate-id'], '${{ inputs.candidate_id }}');
  assert.equal(candidateBuild.with['run-id'], '${{ github.run_id }}');
  assert.equal(candidateBuild.with['gate-policy'], '${{ needs.resolve-gate-policy.outputs.policy }}');
  assert.equal(candidateBuild.with['gate-result'], 'skipped');
  assert.equal(candidateBuild.with['gate-run-id'], '');
  const marketplaceUpload = steps.find(step => step.name === 'Upload same-run Marketplace candidate artifact');
  const platformUpload = steps.find(step => step.name === 'Upload immutable candidate bundle');
  assert.equal(platformUpload.with.name, 'release-candidate-${{ inputs.candidate_id }}');
  assert.equal(platformUpload.with.path, '.kb/release/bundle');
  assert.equal(marketplaceUpload.with.name, 'marketplace-candidate-${{ inputs.candidate_id }}');
  assert.equal(marketplaceUpload.with.path, '.kb/release/marketplace-artifacts');
  const platformDownload = steps.find(step => step.name === 'Download the uploaded same-run candidate artifacts for S-375.1 evidence');
  const marketplaceDownload = steps.find(step => step.name === 'Download the uploaded same-run Marketplace artifact for S-375.1 evidence');
  const artifactVerification = steps.find(step => step.name === 'Verify same-run candidate artifact API digests and contents');
  const platformUploadIndex = steps.findIndex(step => step.name === platformUpload.name);
  const marketplaceUploadIndex = steps.findIndex(step => step.name === marketplaceUpload.name);
  const platformDownloadIndex = steps.findIndex(step => step.name === platformDownload.name);
  const marketplaceDownloadIndex = steps.findIndex(step => step.name === marketplaceDownload.name);
  const artifactVerificationIndex = steps.findIndex(step => step.name === artifactVerification.name);
  assert.ok(marketplaceUploadIndex < platformUploadIndex, 'both candidate artifacts upload before downloads begin');
  assert.ok(platformUploadIndex < platformDownloadIndex && platformUploadIndex < marketplaceDownloadIndex,
    'platform artifact upload precedes both same-run downloads');
  assert.ok(marketplaceUploadIndex < platformDownloadIndex && marketplaceUploadIndex < marketplaceDownloadIndex,
    'Marketplace artifact upload precedes both same-run downloads');
  assert.ok(platformDownloadIndex < artifactVerificationIndex && marketplaceDownloadIndex < artifactVerificationIndex,
    'both same-run artifacts download before content verification');
  const deliverJob = workflow.jobs['deliver-canary'];
  assert.ok(deliverJob, 'deliver-canary job must run after build verification and live journeys');
  assert.ok(deliverJob.needs.includes('build') && deliverJob.needs.includes('live-journey-gate'),
    'candidate artifact verification in build and live-journey-gate must succeed before canary delivery can run');
  assert.match(deliverJob.if, /needs\.build\.result == 'success'/);
  assert.match(deliverJob.if, /needs\.live-journey-gate\.result == 'success'/);
  assert.equal(deliverJob.uses, './.github/workflows/release-deliver-canary.yml');
  assert.equal(platformDownload.with.name, platformUpload.with.name);
  assert.equal(marketplaceDownload.with.name, marketplaceUpload.with.name);
  assert.notEqual(platformDownload['continue-on-error'], true, 'a missing same-run artifact must fail the candidate job');
  assert.notEqual(marketplaceDownload['continue-on-error'], true, 'a missing same-run artifact must fail the candidate job');
  assert.notEqual(artifactVerification['continue-on-error'], true, 'a failed integrity check must fail the candidate job');
  assert.equal(artifactVerification.env.RUN_ID, '${{ github.run_id }}');
  assert.equal(artifactVerification.env.CANDIDATE_ID, '${{ inputs.candidate_id }}');
  assert.equal(artifactVerification.env.COMMIT_SHA, '${{ inputs.commit_sha }}');
  assert.equal(artifactVerification.env.PLATFORM_ARTIFACT_ID, '${{ steps.upload-candidate.outputs.artifact-id }}');
  assert.equal(artifactVerification.env.MARKETPLACE_ARTIFACT_ID, '${{ steps.upload-marketplace-candidate.outputs.artifact-id }}');
  assert.equal(artifactVerification.env.PLATFORM_ARTIFACT_DIGEST, '${{ steps.upload-candidate.outputs.artifact-digest }}');
  assert.equal(artifactVerification.env.MARKETPLACE_ARTIFACT_DIGEST, '${{ steps.upload-marketplace-candidate.outputs.artifact-digest }}');
  assert.match(artifactVerification.run, /verify_release_candidate_artifacts\.mjs/);
  assert.equal(workflow.permissions.actions, 'read');
  assert.deepEqual(
    Object.fromEntries(['CANDIDATE_ID', 'RUN_ID', 'GATE_POLICY', 'GATE_RESULT', 'GATE_RUN_ID'].map(name => [name, preflightEntrypoints[0].env[name]])),
    {
      CANDIDATE_ID: "${{ inputs['candidate-id'] }}",
      RUN_ID: "${{ inputs['run-id'] }}",
      GATE_POLICY: "${{ inputs['gate-policy'] }}",
      GATE_RESULT: "${{ inputs['gate-result'] }}",
      GATE_RUN_ID: "${{ inputs['gate-run-id'] }}",
    },
  );

  const downloadUnsignedIdx = steps.findIndex(step => step.name === 'Download unsigned candidate staging artifact');
  assert.ok(downloadUnsignedIdx >= 0, 'signing build job must download unsigned candidate staging artifact');
  const postActionSteps = steps.slice(downloadUnsignedIdx + 1).filter(step => step.name !== 'Download prebuilt workspace dist for OCI sidecar (when available)');
  for (const step of postActionSteps) {
    const classification = step.env?.RELEASE_PREFLIGHT_COVERAGE;
    assert.ok(classification, `${step.name} must declare RELEASE_PREFLIGHT_COVERAGE`);
    assert.equal(classification, 'hosted-only', `${step.name} has an unknown coverage classification`);
    assert.ok(step.env?.RELEASE_PREFLIGHT_HOSTED_ONLY_REASON?.trim(), `${step.name} must explain its hosted-only requirement`);
  }
});

// S-375.1: stage shared runtime archives from the platform candidate.
test('candidate preflight stages Marketplace bytes after the exact platform candidate has been packed', () => {
  const source = readFileSync(scriptPath, 'utf8');
  const versionRewrite = source.indexOf('release version update');
  const marketplaceStamp = source.indexOf('stampCanaryMarketplacePackageVersions');
  const marketplaceBuild = source.indexOf('release-flow-roots.mjs marketplace');
  const platformStage = source.indexOf('release artifact create');
  const marketplaceStage = source.indexOf('stage-marketplace-candidate.mjs');
  assert.ok(
    versionRewrite >= 0 &&
    marketplaceStamp > versionRewrite &&
    marketplaceBuild > marketplaceStamp &&
    platformStage > marketplaceBuild &&
    marketplaceStage > platformStage,
  );
  assert.match(source.slice(marketplaceStage), /--platform-artifacts-dir \.kb\/release\/artifacts/);
  assert.match(source.slice(marketplaceStage), /--platform-version/);
});

test('release-candidate-post-build passes canary delivery registry to prepare-release-index', () => {
  const postBuild = readFileSync(new URL('./release-candidate-post-build.sh', import.meta.url), 'utf8');
  assert.match(postBuild, /if \[\[ "\$FLOW" == platform && "\$CHANNEL" == canary \]\]; then/);
  assert.match(postBuild, /platformFlowPolicies\.platform\.deliveryTargets\.canary\.registry/);
  assert.match(postBuild, /--registry "\$canary_registry" --marketplace-source-url "\$canary_registry" --marketplace-source-mode override-npm/);
  assert.match(postBuild, /"\$\{registry_args\[@\]\}"/);
});

test('release-deliver-candidate passes canary marketplace source override for loopback delivery', () => {
  const deliverWorkflow = readFileSync(new URL('../.github/workflows/release-deliver-candidate.yml', import.meta.url), 'utf8');
  assert.match(deliverWorkflow, /if \[\[ "\$CHANNEL" == canary \]\]; then[\s\S]*--allow-loopback-registry[\s\S]*--marketplace-source-url "\$canary_registry" --marketplace-source-mode override-npm/);
});

test('release preflight runs registry transition regressions after building release tooling', () => {
  const source = readFileSync(scriptPath, 'utf8');
  const releaseBuild = source.indexOf('run_step ./tools/kb-devkit/kb-devkit run build --packages');
  const transitionTests = source.indexOf('run_step node --test \\\n  .kb/workflows/scripts/registry-tag-transition.test.mjs');
  const plan = source.indexOf('run_step node ./cli/bin/dist/bin.js release plan');
  assert.ok(releaseBuild >= 0 && transitionTests > releaseBuild && plan > transitionTests,
    'promotion policy regressions run after release tooling is built and before candidate planning');
  assert.match(source.slice(transitionTests, plan), /promote-release-channel\.test\.mjs/);
  assert.match(source.slice(transitionTests, plan), /tools\/kb-create\/scripts\/platform-release-config\.test\.mjs/);
});

test('platform release config keeps include closure aligned and disjoint from Marketplace roots', () => {
  const developerConfigPath = path.join(repoRoot, '.kb', 'kb.config.jsonc');
  const productionConfigPath = path.join(repoRoot, 'tools', 'kb-create', 'config', 'platform-release.jsonc');
  const developerConfig = readPlatformReleaseConfig(developerConfigPath);
  const productionConfig = readPlatformReleaseConfig(productionConfigPath);

  for (const excluded of ['adapters/*', 'plugins/*', 'plugins/fixtures/*']) {
    assert.ok(
      developerConfig.releasePackages.exclude.includes(excluded),
      `.kb/kb.config.jsonc platform release exclude must contain ${excluded}`,
    );
  }

  const expectedInclude = releaseFlowRoots({ configPath: productionConfigPath, flow: 'platform' });
  assert.deepEqual(
    developerConfig.releasePackages.include,
    expectedInclude,
    '.kb/kb.config.jsonc platform release include must match generated platform closure',
  );

  const marketplaceRoots = new Set([
    ...productionConfig.marketplacePackages,
    ...productionConfig.marketplacePlugins,
  ]);
  const overlap = developerConfig.releasePackages.include.filter(pkg => marketplaceRoots.has(pkg));
  assert.deepEqual(
    overlap,
    [],
    `platform release include overlaps Marketplace roots: ${overlap.join(', ')}`,
  );
});

test('release preflight prebuilds workspace build-time devDependencies before release build run', () => {
  const source = readFileSync(scriptPath, 'utf8');
  const devDepsResolution = source.indexOf('--build-dev-deps');
  const releaseBuildRun = source.indexOf('release build run --flow "$flow" --json');
  assert.ok(
    devDepsResolution >= 0 && releaseBuildRun > devDepsResolution,
    'scripts/release-build-preflight.sh must prebuild --build-dev-deps before release build run',
  );

  const productionConfigPath = path.join(repoRoot, 'tools', 'kb-create', 'config', 'platform-release.jsonc');
  const shipped = new Set(releaseFlowRoots({ configPath: productionConfigPath, flow: 'platform' }));
  const buildDevDeps = releaseFlowBuildDevDeps({ configPath: productionConfigPath, flow: 'platform' });
  assert.ok(buildDevDeps.includes('@kb-labs/studio-federation'));
  assert.ok(buildDevDeps.includes('@kb-labs/studio-data-client'));
  assert.deepEqual(
    buildDevDeps.filter(pkg => shipped.has(pkg)),
    [],
    'build-only devDependencies must remain disjoint from the shipped platform closure',
  );
});

test('platform image CI runs the release-index seam test after GoReleaser produces its input', () => {
  const workflowPath = fileURLToPath(new URL('../.github/workflows/reusable-e2e-platform-build.yml', import.meta.url));
  const workflow = loadYaml(readFileSync(workflowPath, 'utf8'));
  const steps = workflow.jobs.build.steps;
  const producerIndex = steps.findIndex(step => step.run === 'bash e2e/platform/prepare-container-binaries.sh');
  const seamIndex = steps.findIndex(step => step.run === 'node --test scripts/release-binary-manifest.preflight.mjs');
  assert.ok(producerIndex >= 0, 'platform image CI must generate GoReleaser artifacts');
  assert.ok(seamIndex > producerIndex, 'the real release-index seam test must run after GoReleaser output exists');
});

test('preflight reports a final CLI command failure with its exact command and status', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'kb-release-preflight-'));
  try {
    const binDir = path.join(root, 'bin');
    const devkitDir = path.join(root, 'tools', 'kb-devkit');
    const scriptsDir = path.join(root, 'scripts');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(devkitDir, { recursive: true });
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(path.join(root, '.kb'), { recursive: true });
    writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({ adapters: {} }));
    writeFileSync(path.join(root, 'scripts-release-build-preflight.sh'), readFileSync(scriptPath));
    writeFileSync(path.join(scriptsDir, 'release-candidate-post-build.sh'), readFileSync(new URL('./release-candidate-post-build.sh', import.meta.url)));
    writeFileSync(path.join(scriptsDir, 'prepare-candidate-binaries.sh'), readFileSync(new URL('./prepare-candidate-binaries.sh', import.meta.url)));

    const node = path.join(binDir, 'node');
    writeFileSync(node, `#!/usr/bin/env bash
if [[ "$*" == *"release build run"* ]]; then
  printf 'forced release stdout tail\\n'
  printf 'forced release stderr tail\\n' >&2
  exit 1
fi
if [[ "$*" == *"release plan"* ]]; then printf '{"ok":true}\\n'; fi
if [[ "$*" == *"resolve-workspace-cli-roots.mjs"* ]]; then printf '@kb-labs/cli-bin,@kb-labs/release\\n'; fi
if [[ "$*" == *"release-flow-roots.mjs marketplace"* ]]; then printf '@kb-labs/test-adapter\\n'; fi
if [[ "$*" == *"stage-marketplace-candidate.mjs"* ]]; then mkdir -p .kb/release/marketplace-artifacts; printf '[]\\n' > .kb/release/marketplace-artifacts/manifest.json; printf '{}\\n' > .kb/release/marketplace-artifacts/marketplace-release-manifest.json; fi
exit 0
`);
    chmodSync(node, 0o755);

    const devkit = path.join(devkitDir, 'kb-devkit');
    writeFileSync(devkit, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(devkit, 0o755);

    const diagnosticsDir = path.join(root, 'diagnostics');
    const result = spawnSync('bash', [path.join(root, 'scripts-release-build-preflight.sh'), 'platform', 'canary', '0123456789abcdef0123456789abcdef01234567', 'preflight'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HOME: root, CI: 'true', KBLABS_RELEASE_DIAGNOSTICS_DIR: diagnosticsDir },
    });

    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, /Release preflight command failed \(exit 1\): node \.\/cli\/bin\/dist\/bin\.js release build run --flow platform --json/);
    assert.match(result.stderr, /forced release stdout tail/);
    assert.match(result.stderr, /forced release stderr tail/);
    const logs = readdirSync(diagnosticsDir).map(name => readFileSync(path.join(diagnosticsDir, name), 'utf8'));
    assert.ok(logs.includes('forced release stdout tail\n'));
    assert.ok(logs.includes('forced release stderr tail\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('preflight stages npm artifacts after the release build', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'kb-release-preflight-'));
  try {
    const binDir = path.join(root, 'bin');
    const devkitDir = path.join(root, 'tools', 'kb-devkit');
    const scriptsDir = path.join(root, 'scripts');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(devkitDir, { recursive: true });
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(path.join(root, '.kb'), { recursive: true });
    writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({ adapters: {} }));
    writeFileSync(path.join(root, 'scripts-release-build-preflight.sh'), readFileSync(scriptPath));
    writeFileSync(path.join(scriptsDir, 'release-candidate-post-build.sh'), readFileSync(new URL('./release-candidate-post-build.sh', import.meta.url)));
    writeFileSync(path.join(scriptsDir, 'prepare-candidate-binaries.sh'), readFileSync(new URL('./prepare-candidate-binaries.sh', import.meta.url)));

    const node = path.join(binDir, 'node');
    const nodeArgsPath = path.join(root, 'node-args.txt');
    const orderPath = path.join(root, 'command-order.txt');
    const bundleMetadataPath = path.join(root, 'bundle-metadata.txt');
    const goreleaserTagPath = path.join(root, 'goreleaser-tag.txt');
    writeFileSync(node, `#!/usr/bin/env bash
args="$*"
printf '%s\\n' "$*" >> '${nodeArgsPath}'
if [[ -n "$RELEASE_PREFLIGHT_ORDER_FILE" ]]; then printf 'node %s\\n' "$*" >> "$RELEASE_PREFLIGHT_ORDER_FILE"; fi
if [[ "$args" == *"release plan"* ]]; then printf '{"ok":true}\\n'; fi
if [[ "$args" == *"resolve-workspace-cli-roots.mjs"* ]]; then printf '@kb-labs/cli-bin,@kb-labs/release\\n'; fi
if [[ "$args" == *"release-flow-roots.mjs marketplace"* ]]; then printf '@kb-labs/test-adapter\\n'; fi
if [[ "$args" == *"platform-flow-policy.mjs"* ]]; then printf 'https://npm.kblabs.ru'; fi
if [[ "$args" == *"stage-marketplace-candidate.mjs"* ]]; then mkdir -p .kb/release/marketplace-artifacts; printf '[]\\n' > .kb/release/marketplace-artifacts/manifest.json; printf '{}\\n' > .kb/release/marketplace-artifacts/marketplace-release-manifest.json; fi
if [[ "$args" == *"release artifact create"* ]]; then mkdir -p .kb/release/artifacts; printf '[]\\n' > .kb/release/artifacts/manifest.json; fi
if [[ "$args" == *"resolve-candidate-gate.mjs"* ]]; then printf 'required=false\\npolicy=none\\ntarget=local\\n' > "$GITHUB_OUTPUT"; fi
if [[ "$args" == *"platform-release-config.mjs"* ]]; then printf '{"platformMembers":[],"platformRequires":[],"adapters":{},"adapterOptions":{}}'; fi
if [[ "$args" == *"d.platformMembers.join"* || "$args" == *"d.platformRequires.join"* ]]; then printf ''; fi
if [[ "$args" == *"JSON.stringify(d.adapters)"* || "$args" == *"JSON.stringify(d.adapterOptions)"* ]]; then printf '{}'; fi
if [[ "$args" == *"prepare-release-index.mjs"* ]]; then mkdir -p "$(dirname "$RELEASE_INDEX_PATH")"; printf '{"platforms":[{"id":"platform","version":"%s"}]}\\n' "$EXPECTED_VERSION" > "$RELEASE_INDEX_PATH"; fi
if [[ "$args" == *"process.env.RELEASE_INDEX_PATH"* ]]; then printf '%s' "$EXPECTED_VERSION"; fi
if [[ "$args" == *"create-candidate-bundle.mjs"* ]]; then printf '%s|%s|%s|%s|%s|%s|%s\\n' "$CANDIDATE_ID" "$COMMIT_SHA" "$VERSION" "$GATE_POLICY" "$GATE_RESULT" "$GATE_RUN_ID" "$RUN_ID" > '${bundleMetadataPath}'; printf 'bundle assembled\\n'; fi
if [[ "$args" == *"bundle/provenance.json"* ]]; then printf 'trusted-test-digest'; fi
if [[ "$args" == *"release artifact publish"* ]]; then printf '{"ok":true}\\n'; fi
if [[ "$1" == -p ]]; then printf '2.0.0-preflight\\n'; fi
exit 0
`);
    chmodSync(node, 0o755);

    const devkit = path.join(devkitDir, 'kb-devkit');
    writeFileSync(devkit, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(devkit, 0o755);

    const go = path.join(binDir, 'go');
    const goArgsPath = path.join(root, 'go-args.txt');
    writeFileSync(go, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${goArgsPath}'\nprintf '[]\\n'\n`);
    chmodSync(go, 0o755);

    writeFileSync(path.join(binDir, 'git'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

    const goreleaser = path.join(binDir, 'goreleaser');
    const goreleaserArgsPath = path.join(root, 'goreleaser-args.txt');
    writeFileSync(goreleaser, `#!/usr/bin/env bash
printf '%s\\n' "$*" > '${goreleaserArgsPath}'
printf '%s\\n' "$GORELEASER_CURRENT_TAG" > '${goreleaserTagPath}'
printf 'goreleaser %s\\n' "$*" >> "$RELEASE_PREFLIGHT_ORDER_FILE"
`);
    chmodSync(goreleaser, 0o755);

    const result = spawnSync('bash', [path.join(root, 'scripts-release-build-preflight.sh'), 'platform', 'canary', '0123456789abcdef0123456789abcdef01234567', 'candidate', '2.0.0-canary.012345678'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        HOME: root,
        CI: 'true',
        GITHUB_REPOSITORY: 'example/kb-labs',
        CANDIDATE_ID: 'candidate-012345678',
        RUN_ID: 'test-run-1',
        GATE_POLICY: 'required',
        GATE_RESULT: 'passed',
        GATE_RUN_ID: 'test-gate-run-1',
        RELEASE_PREFLIGHT_ORDER_FILE: orderPath,
      },
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /Trusted candidate bundle digest: trusted-test-digest/);
    assert.equal(readFileSync(goreleaserArgsPath, 'utf8').trim(), 'release --snapshot --clean --skip=publish');
    assert.equal(readFileSync(goreleaserTagPath, 'utf8').trim(), 'v2.0.0-canary.012345678-binaries');
    const nodeCommands = readFileSync(nodeArgsPath, 'utf8');
    assert.match(nodeCommands, /\.\/cli\/bin\/dist\/bin\.js release artifact create --flow platform --out-dir \.kb\/release\/artifacts --json/);
    const snapshotPosition = nodeCommands.indexOf('tools/kb-create/scripts/prepare-binary-manifest.mjs');
    const seamPosition = nodeCommands.indexOf('--test scripts/release-binary-manifest.preflight.mjs');
    const regressionPosition = nodeCommands.indexOf('--test tools/kb-create/scripts/prepare-binary-manifest.preflight.mjs');
    assert.ok(snapshotPosition >= 0, nodeCommands);
    assert.ok(seamPosition > snapshotPosition, nodeCommands);
    assert.ok(regressionPosition > snapshotPosition, nodeCommands);
    assert.ok(regressionPosition > seamPosition, nodeCommands);
    const releaseDist = process.env.KBLABS_RELEASE_DIST ?? 'dist';
    assert.ok(nodeCommands.includes(`--artifacts ${releaseDist}/artifacts.json --checksums ${releaseDist}/checksums.txt`), nodeCommands);
    assert.match(nodeCommands, /process\.env\.RELEASE_INDEX_PATH/);
    assert.deepEqual(readFileSync(goArgsPath, 'utf8').trim().split(' '), [
      '-C', 'tools/kb-create', 'run', './v2/cmd/kb-create-release-index', 'provenance',
      path.join(realpathSync(root), '.kb/release/artifacts'), '0123456789abcdef0123456789abcdef01234567',
    ]);
    const commandOrder = readFileSync(orderPath, 'utf8');
    const goreleaserPosition = commandOrder.indexOf('goreleaser release --snapshot --clean --skip=publish');
    const manifestPosition = commandOrder.indexOf('node tools/kb-create/scripts/prepare-binary-manifest.mjs');
    const regressionOrderPosition = commandOrder.indexOf('node --test tools/kb-create/scripts/prepare-binary-manifest.preflight.mjs');
    assert.ok(goreleaserPosition >= 0 && manifestPosition > goreleaserPosition, commandOrder);
    assert.ok(regressionOrderPosition > manifestPosition, commandOrder);
    assert.equal(readFileSync(bundleMetadataPath, 'utf8').trim(), 'candidate-012345678|0123456789abcdef0123456789abcdef01234567|2.0.0-canary.012345678|required|passed|test-gate-run-1|test-run-1');
    const platformStage = nodeCommands.indexOf('release artifact create --flow platform');
    const marketplaceStage = nodeCommands.indexOf('tools/kb-create/scripts/stage-marketplace-candidate.mjs');
    assert.ok(platformStage >= 0 && marketplaceStage > platformStage, nodeCommands);
    assert.match(nodeCommands, /stage-marketplace-candidate\.mjs[^\n]*--platform-artifacts-dir \.kb\/release\/artifacts[^\n]*--marketplace-source-url https:\/\/npm\.kblabs\.ru --marketplace-source-mode override-npm/);
    const indexPosition = nodeCommands.indexOf('tools/kb-create/scripts/prepare-release-index.mjs');
    assert.ok(indexPosition > marketplaceStage, nodeCommands);
    assert.match(nodeCommands, /prepare-release-index\.mjs[^\n]*--registry https:\/\/npm\.kblabs\.ru --marketplace-source-url https:\/\/npm\.kblabs\.ru --marketplace-source-mode override-npm/);
    const bundlePosition = nodeCommands.indexOf('plugins/release/scripts/create-candidate-bundle.mjs');
    assert.ok(indexPosition >= 0, nodeCommands);
    assert.ok(bundlePosition > indexPosition, nodeCommands);
    assert.match(nodeCommands, /release artifact publish --flow platform --bundle-dir \.kb\/release\/bundle --expected-digest trusted-test-digest --candidate-id candidate-012345678 --commit 0123456789abcdef0123456789abcdef01234567 --version 2\.0\.0-canary\.012345678 --target local --json --dry-run/);
    assert.equal(nodeCommands.split('release artifact publish --flow platform').length - 1, 1, nodeCommands);
    assert.ok(nodeCommands.indexOf('release artifact publish --flow platform') > bundlePosition, nodeCommands);
    assert.equal(nodeCommands.split('release build run --flow platform --json').length - 1, 1, nodeCommands);
    assert.equal(nodeCommands.split('release artifact create --flow platform --out-dir .kb/release/artifacts --json').length - 1, 1, nodeCommands);
    assert.equal(nodeCommands.split('release version update --flow platform --channel canary --json').length - 1, 1, nodeCommands);
    assert.equal(nodeCommands.split('tools/kb-create/scripts/prepare-binary-manifest.mjs').length - 1, 1, nodeCommands);
    assert.equal(nodeCommands.split('--test tools/kb-create/scripts/prepare-binary-manifest.preflight.mjs').length - 1, 1, nodeCommands);
    assert.equal(nodeCommands.split('tools/kb-create/scripts/prepare-release-index.mjs').length - 1, 1, nodeCommands);
    assert.equal(nodeCommands.split('plugins/release/scripts/create-candidate-bundle.mjs').length - 1, 1, nodeCommands);
    assert.equal(commandOrder.split('goreleaser release --snapshot --clean --skip=publish').length - 1, 1, commandOrder);
    assert.equal(readFileSync(goArgsPath, 'utf8').split('-C tools/kb-create run ./v2/cmd/kb-create-release-index provenance').length - 1, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
