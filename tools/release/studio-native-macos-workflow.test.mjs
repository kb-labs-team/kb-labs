import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { arch as osArch, platform as osPlatform, tmpdir } from 'node:os';
import { join } from 'node:path';

const bundleScript = new URL('../../studio/native/scripts/bundle-macos.sh', import.meta.url).pathname;
const workflowPath = new URL('../../.github/workflows/publish-studio-native-macos.yml', import.meta.url);
const tauriConfPath = new URL('../../studio/native/src-tauri/tauri.conf.json', import.meta.url);
const workflow = readFileSync(workflowPath, 'utf8');
const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf8'));

function normalizedArch() {
  const value = osArch();
  if (value === 'aarch64' || value === 'arm64') return 'arm64';
  if (value === 'x86_64' || value === 'x64') return 'x64';
  return value;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function createSyntheticBinary(dir) {
  const binPath = join(dir, 'kb-labs-studio');
  if (osPlatform() === 'darwin' && existsSync('/usr/bin/true')) {
    // Use a real Mach-O binary copy so ad-hoc codesign --verify --deep --strict works cleanly.
    copyFileSync('/usr/bin/true', binPath);
  } else {
    writeFileSync(binPath, '#!/usr/bin/env sh\nexit 0\n', 'utf8');
  }
  chmodSync(binPath, 0o755);
  return binPath;
}

function runBundle(args, env = {}) {
  return spawnSync('bash', [bundleScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('bundle-macos.sh stamps version, emits archive, manifest, and verified checksums', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-studio-macos-test-'));
  try {
    const binPath = createSyntheticBinary(tempRoot);
    const outDir = join(tempRoot, 'out');
    const version = '1.2.3-canary.1';
    const commitSha = 'abcdef0123456789abcdef0123456789abcdef01';
    const candidateId = 'cand-2026-12-22';
    const candidateRunId = '123456789';
    const bundleDigest = 'a'.repeat(64);

    const result = runBundle(
      [
        '--version', version,
        '--channel', 'canary',
        '--commit-sha', commitSha,
        '--candidate-id', candidateId,
        '--candidate-run-id', candidateRunId,
        '--bundle-digest', bundleDigest,
        '--out-dir', outDir,
        '--archive',
        '--skip-build',
      ],
      { STUDIO_NATIVE_BIN_PATH: binPath, APPLE_SIGNING_IDENTITY: '' },
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);

    const appDir = join(outDir, 'KB Labs Studio.app');
    const plistPath = join(appDir, 'Contents', 'Info.plist');
    const execPath = join(appDir, 'Contents', 'MacOS', 'kb-labs-studio');
    assert.ok(existsSync(plistPath), 'Info.plist must exist');
    assert.ok(existsSync(execPath), 'executable must exist');
    assert.notEqual(statSync(execPath).mode & 0o111, 0, 'executable bit must be set');

    const plist = readFileSync(plistPath, 'utf8');
    assert.match(plist, new RegExp(`<key>CFBundleShortVersionString</key>\\s*<string>${version}</string>`));
    assert.match(plist, new RegExp(`<key>CFBundleVersion</key>\\s*<string>${version}</string>`));

    if (osPlatform() === 'darwin') {
      execFileSync('plutil', ['-lint', plistPath], { stdio: 'pipe' });
      execFileSync('codesign', ['--verify', '--deep', '--strict', appDir], { stdio: 'pipe' });
    }

    const expectedArch = normalizedArch();
    const archiveName = `KB-Labs-Studio-${version}-macos-${expectedArch}.tar.gz`;
    const archivePath = join(outDir, archiveName);
    assert.ok(existsSync(archivePath), `${archiveName} must exist`);

    const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
    assert.match(listing, /KB Labs Studio\.app\/Contents\/MacOS\/kb-labs-studio/);
    assert.match(listing, /KB Labs Studio\.app\/Contents\/Info\.plist/);

    const manifestPath = join(outDir, 'studio-native-macos.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.schema, 'kb.studio-native-release/v1');
    assert.equal(manifest.version, version);
    assert.equal(manifest.channel, 'canary');
    assert.equal(manifest.arch, expectedArch);
    assert.equal(manifest.commitSha, commitSha);
    assert.equal(manifest.candidateId, candidateId);
    assert.equal(manifest.candidateRunId, candidateRunId);
    assert.equal(manifest.bundleDigest, bundleDigest);
    assert.equal(manifest.artifacts.length, 1);

    const artifact = manifest.artifacts[0];
    assert.equal(artifact.filename, archiveName);
    assert.equal(artifact.kind, 'tar.gz');
    assert.equal(artifact.sha256, sha256File(archivePath));
    assert.equal(artifact.sizeBytes, statSync(archivePath).size);

    const checksumsPath = join(outDir, 'studio-native-macos.sha256');
    const checksums = readFileSync(checksumsPath, 'utf8');
    assert.match(checksums, new RegExp(`${artifact.sha256}  ${archiveName}`));
    assert.match(checksums, new RegExp(`${sha256File(manifestPath)}  studio-native-macos\\.json`));

    const verifyCmd = osPlatform() === 'darwin' ? 'shasum' : 'sha256sum';
    const verifyArgs = osPlatform() === 'darwin'
      ? ['-a', '256', '-c', 'studio-native-macos.sha256']
      : ['-c', 'studio-native-macos.sha256'];
    execFileSync(verifyCmd, verifyArgs, { cwd: outDir, stdio: 'pipe' });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('bundle-macos.sh defaults version to tauri.conf.json and omits absent candidate fields', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-studio-macos-default-'));
  try {
    const binPath = createSyntheticBinary(tempRoot);
    const outDir = join(tempRoot, 'out');

    const result = runBundle(['--out-dir', outDir], {
      STUDIO_NATIVE_BIN_PATH: binPath,
      STUDIO_NATIVE_VERSION: '',
      APPLE_SIGNING_IDENTITY: '',
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);

    const manifest = JSON.parse(readFileSync(join(outDir, 'studio-native-macos.json'), 'utf8'));
    assert.equal(manifest.schema, 'kb.studio-native-release/v1');
    assert.equal(manifest.version, tauriConf.version);
    assert.equal(manifest.channel, 'canary');
    assert.equal(Object.hasOwn(manifest, 'candidateId'), false);
    assert.equal(Object.hasOwn(manifest, 'candidateRunId'), false);
    assert.equal(Object.hasOwn(manifest, 'bundleDigest'), false);
    assert.deepEqual(manifest.artifacts, []);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('bundle-macos.sh rejects invalid versions, channels, and partial candidate metadata', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-studio-macos-invalid-'));
  try {
    const binPath = createSyntheticBinary(tempRoot);
    const outDir = join(tempRoot, 'out');

    const invalidVersions = [
      '1.0.0</string><key>Evil</key><string>x',
      '../1.0.0',
      '1.0.0$(id)',
      'v1.0.0',
      '1.2',
      '1.0.0-..bad',
      '1.0.0 alpha',
    ];

    for (const badVersion of invalidVersions) {
      const result = runBundle(['--version', badVersion, '--out-dir', outDir, '--skip-build'], {
        STUDIO_NATIVE_BIN_PATH: binPath,
      });
      assert.notEqual(result.status, 0, `version must be rejected: ${badVersion}`);
      assert.match(result.stderr, /Invalid semver version/);
    }

    const badChannel = runBundle(['--version', '1.0.0', '--channel', 'beta', '--out-dir', outDir, '--skip-build'], {
      STUDIO_NATIVE_BIN_PATH: binPath,
    });
    assert.notEqual(badChannel.status, 0);
    assert.match(badChannel.stderr, /Invalid channel/);

    const partialCandidate = runBundle(
      ['--version', '1.0.0', '--candidate-id', 'cand-1', '--out-dir', outDir, '--skip-build'],
      { STUDIO_NATIVE_BIN_PATH: binPath },
    );
    assert.notEqual(partialCandidate.status, 0);
    assert.match(partialCandidate.stderr, /must all be set together/);

    const badRunId = runBundle(
      [
        '--version', '1.0.0',
        '--candidate-id', 'cand-1',
        '--candidate-run-id', 'abc',
        '--bundle-digest', 'a'.repeat(64),
        '--out-dir', outDir,
        '--skip-build',
      ],
      { STUDIO_NATIVE_BIN_PATH: binPath },
    );
    assert.notEqual(badRunId.status, 0);
    assert.match(badRunId.stderr, /Invalid candidate_run_id/);

    const badDigest = runBundle(
      [
        '--version', '1.0.0',
        '--candidate-id', 'cand-1',
        '--candidate-run-id', '123',
        '--bundle-digest', 'not-a-sha256',
        '--out-dir', outDir,
        '--skip-build',
      ],
      { STUDIO_NATIVE_BIN_PATH: binPath },
    );
    assert.notEqual(badDigest.status, 0);
    assert.match(badDigest.stderr, /Invalid bundle_digest/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('publish-studio-native-macos.yml defines safe triggers, guards, caching, and SHA-pinned actions', () => {
  assert.doesNotMatch(workflow, /release:\n\s+types: \[published\]/, 'no dual on: release trigger');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /workflow_call:/);

  assert.match(workflow, /startsWith\(github\.event\.release\.tag_name, 'platform-v'\)/);
  assert.match(workflow, /runs-on: macos-latest/);

  const uploadReleaseDefaults = [...workflow.matchAll(/upload_release:\n(?:        [^\n]+\n)*?        default: (true|false)/g)];
  assert.equal(uploadReleaseDefaults.length, 2, 'upload_release must appear in workflow_dispatch and workflow_call');
  for (const match of uploadReleaseDefaults) {
    assert.equal(match[1], 'false', 'upload_release must default to false');
  }

  const buildJob = workflow.split('\n  build:\n')[1]?.split('\n  upload-release:\n')[0];
  assert.ok(buildJob, 'build job must exist');
  assert.match(buildJob, /permissions:\n\s+contents: read/);
  assert.doesNotMatch(buildJob, /contents: write/);
  assert.match(buildJob, /actions\/cache@[a-f0-9]{40}/);
  assert.match(buildJob, /~\/\.cargo\/registry\/index\//);
  assert.match(buildJob, /studio\/native\/src-tauri\/target\//);
  assert.match(buildJob, /cargo test --manifest-path studio\/native\/src-tauri\/Cargo\.toml/);
  assert.match(buildJob, /bash studio\/native\/scripts\/bundle-macos\.sh/);
  assert.match(buildJob, /codesign --verify --deep --strict/);
  assert.match(buildJob, /shasum -a 256 -c studio-native-macos\.sha256/);
  assert.match(buildJob, /retention-days: 14/);

  const uploadJob = workflow.split('\n  upload-release:\n')[1];
  assert.ok(uploadJob, 'upload-release job must exist');
  assert.match(uploadJob, /permissions:\n\s+contents: write/);
  assert.match(uploadJob, /github\.event_name == 'release' \|\| needs\.build\.outputs\.should_upload_release == 'true'/);
  assert.match(uploadJob, /gh release upload "\$RELEASE_TAG"/);

  assert.doesNotMatch(workflow, /YANDEX|YC_|yandexcloud/i, 'workflow must not reference Yandex Cloud');

  const usesRefs = [...workflow.matchAll(/uses:\s+([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesRefs.length >= 4, 'workflow must use pinned actions');
  for (const ref of usesRefs) {
    assert.match(ref, /^[^@]+@[a-f0-9]{40}$/, `action must be pinned to 40-char SHA: ${ref}`);
  }
});
