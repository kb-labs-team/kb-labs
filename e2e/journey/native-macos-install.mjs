import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Supplemental install evidence reflects local host execution, but does not
// own an installed Journey claim.
export const cases = [];

export function nativeCaseReport(status, failure = '', releaseCandidate = null) {
  return {
    case_run: {
      schema: 'kb.qa-case-run/v2',
      runId: `native-macos-${randomUUID()}`,
      mode: 'local',
      profile: { os: 'darwin', surface: 'native-installed-cli' },
      ...(releaseCandidate ? { releaseCandidate } : {}),
      claims: cases.map(claimId => ({ claimId, kind: 'journey', status })),
    },
    steps: [{
      stepId: 'native-macos-marketplace-corepack',
      name: 'Install scenario plugin through Marketplace with Node 24 Corepack',
      mode: 'local',
      cases,
      status,
      ...(status === 'FAIL' && failure ? { message: failure } : {}),
    }],
  };
}

export function verifyNativeReleaseCandidateIdentity({ expectedSourceCommit, actualSourceCommit,
  expectedReleaseIndexSha256, releaseIndexBytes }) {
  const fullCommit = /^[0-9a-f]{40}$/i;
  const fullDigest = /^[0-9a-f]{64}$/i;
  if (!fullCommit.test(expectedSourceCommit) || !fullCommit.test(actualSourceCommit)) {
    throw new Error('release candidate source commit must be a full 40-character SHA');
  }
  if (actualSourceCommit.toLowerCase() !== expectedSourceCommit.toLowerCase()) {
    throw new Error('release candidate source commit does not match the expected source commit');
  }
  if (!fullDigest.test(expectedReleaseIndexSha256)) {
    throw new Error('expected release index identity must be a SHA-256 digest');
  }
  if (!Buffer.isBuffer(releaseIndexBytes) || releaseIndexBytes.length === 0) {
    throw new Error('release candidate release index is missing or empty');
  }
  const actualDigest = createHash('sha256').update(releaseIndexBytes).digest('hex');
  if (actualDigest.toLowerCase() !== expectedReleaseIndexSha256.toLowerCase()) {
    throw new Error('release candidate release index does not match the expected release index');
  }
  return {
    sourceCommit: actualSourceCommit.toLowerCase(),
    releaseIndexSha256: actualDigest,
  };
}

export function nativeInstallCommands({ workspace = workspaceRoot, tempRoot, platformRoot, registryUrl,
  binarySource }) {
  if (!registryUrl) throw new Error('Registry URL is required; run e2e/journey/native-macos-smoke.sh.');
  if (!binarySource) throw new Error('Binary source is required; run e2e/journey/native-macos-smoke.sh.');
  const createPath = path.join(tempRoot, 'kb-create');
  const createModule = path.join(workspace, 'tools/kb-create');
  const indexPath = path.join(workspace, '.journey/release/journey-candidate/release-index.json');
  const installedCLI = path.join(tempRoot, 'kb');
  return [
    { command: 'make', args: ['build', `BINARY=${createPath}`], cwd: createModule },
    {
      command: createPath,
      args: [
        'install', '--json', '--index', indexPath, '--platform-root', platformRoot,
        '--project-root', workspace, '--scenario', 'explore', '--scenario-answers', '{"access.mode":"local"}',
        '--registry', registryUrl, '--binary-source', binarySource,
      ],
      cwd: workspace,
    },
    { command: installedCLI, args: ['--version'], cwd: tempRoot },
    { command: installedCLI, args: ['commit', '--help'], cwd: tempRoot },
    { command: installedCLI, args: ['project', 'add', workspace, '--json'], cwd: tempRoot },
    { command: installedCLI, args: ['marketplace', 'plugins', 'doctor', '--scope', 'platform', '--json'], cwd: tempRoot },
  ];
}

export function redactCommandOutput(value, env = process.env) {
  if (!value) return '';
  const result = spawnSync('python3', ['-c', 'import sys; import redaction; sys.stdout.write(redaction.redact_text(sys.stdin.read()))'], {
    cwd: path.join(workspaceRoot, 'e2e/journey'),
    encoding: 'utf8',
    env,
    input: value,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Could not redact native journey output: ${result.error?.message ?? result.stderr ?? result.status}`);
  }
  return result.stdout;
}

function run() {
  const tempRoot = process.env.KB_JOURNEY_NATIVE_ROOT;
  if (!tempRoot) throw new Error('KB_JOURNEY_NATIVE_ROOT is required; run e2e/journey/native-macos-smoke.sh.');
  const registryUrl = process.env.KB_JOURNEY_REGISTRY_URL;
  if (!registryUrl) throw new Error('KB_JOURNEY_REGISTRY_URL is required; run e2e/journey/native-macos-smoke.sh.');
  const binarySource = process.env.KB_CREATE_DOWNLOAD_BASE_URL;
  if (!binarySource) throw new Error('KB_CREATE_DOWNLOAD_BASE_URL is required; run e2e/journey/native-macos-smoke.sh.');
  const platformRoot = path.join(tempRoot, 'platform');
  const reportPath = process.env.KB_JOURNEY_CASE_REPORT;
  let status = 'PASS';
  let caseStatus = 'FAIL';
  let failure = '';
  let releaseCandidate = null;
  const logRoot = path.join(workspaceRoot, '.journey/reports/invocations/native-macos');
  mkdirSync(logRoot, { recursive: true });
  try {
    const checkout = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: workspaceRoot, encoding: 'utf8' });
    if (checkout.error || checkout.status !== 0) {
      throw new Error(`Could not identify native Journey checkout: ${checkout.error?.message ?? checkout.stderr}`);
    }
    const releaseIndexPath = path.join(workspaceRoot, '.journey/release/journey-candidate/release-index.json');
    releaseCandidate = verifyNativeReleaseCandidateIdentity({
      expectedSourceCommit: process.env.KB_JOURNEY_EXPECTED_SOURCE_COMMIT ?? '',
      actualSourceCommit: checkout.stdout.trim(),
      expectedReleaseIndexSha256: process.env.KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256 ?? '',
      releaseIndexBytes: readFileSync(releaseIndexPath),
    });
  } catch (error) {
    status = 'FAIL';
    failure = error instanceof Error ? error.message : String(error);
  }
  for (const [index, step] of (status === 'PASS'
    ? nativeInstallCommands({ tempRoot, platformRoot, registryUrl, binarySource }).entries() : [])) {
    const result = spawnSync(step.command, step.args, { cwd: step.cwd, encoding: 'utf8' });
    const label = `${String(index + 1).padStart(2, '0')}-${path.basename(step.command)}`;
    const stdout = redactCommandOutput(result.stdout ?? '');
    const stderr = redactCommandOutput(result.stderr ?? '');
    writeFileSync(path.join(logRoot, `${label}.stdout.log`), stdout);
    writeFileSync(path.join(logRoot, `${label}.stderr.log`), stderr);
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    if (result.error) {
      status = 'FAIL';
      failure = result.error.message;
      break;
    }
    if (result.status !== 0) {
      status = 'FAIL';
      failure = `${step.command} exited with ${result.status ?? 'no status'}`;
      break;
    }
    if (step.command.endsWith('/kb-create')) {
      try {
        verifyMarketplaceInstall(platformRoot);
      } catch (error) {
        status = 'FAIL';
        failure = error instanceof Error ? error.message : String(error);
        break;
      }
    }
  }

  if (status === 'PASS') caseStatus = 'PASS';

  if (reportPath) {
    const resolvedReport = path.resolve(workspaceRoot, reportPath);
    mkdirSync(path.dirname(resolvedReport), { recursive: true });
    writeFileSync(resolvedReport, `${JSON.stringify(nativeCaseReport(caseStatus, failure, releaseCandidate), null, 2)}\n`);
  }
  if (status !== 'PASS') throw new Error(failure || 'Native macOS Marketplace install did not pass.');
}

export function verifyMarketplaceInstall(installRoot) {
  const currentPlatformRoot = path.join(installRoot, 'current');
  const receiptPath = path.join(currentPlatformRoot, '.kb', 'v2', 'receipt.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const record = receipt.marketplaceInstalls?.find(item => item.id === '@kb-labs/commit');
  if (!record?.version || record.source !== 'npm' || record.spec !== '@kb-labs/commit') {
    throw new Error('Install receipt does not record the Commit scenario plugin from a Marketplace source.');
  }

  const storeRoot = path.join(installRoot, 'state', 'home', 'store');
  const entryDir = path.join(storeRoot, 'entries', `@kb-labs+commit@${record.version}`);
  const corepackHome = path.join(storeRoot, 'cas', '.corepack');
  const pinnedPnpmManifest = path.join(corepackHome, 'v1', 'pnpm', '11.4.0', 'package.json');
  if (!existsSync(path.join(entryDir, 'entry.json'))) {
    throw new Error('Marketplace plugin entry was not published to the platform extension store.');
  }
  if (!existsSync(pinnedPnpmManifest)) {
    throw new Error('Corepack did not cache the release-pinned pnpm 11.4.0 under the platform extension-store cache.');
  }
  const pinnedPnpm = JSON.parse(readFileSync(pinnedPnpmManifest, 'utf8'));
  if (pinnedPnpm.name !== 'pnpm' || pinnedPnpm.version !== '11.4.0') {
    throw new Error('Corepack cached a package-manager version other than the release-pinned pnpm 11.4.0.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) run();
