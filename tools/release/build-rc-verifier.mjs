import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { load } from 'js-yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));
const files = [
  '.kb/workflows/scripts/verify-rc-evidence.mjs',
  '.kb/workflows/scripts/verify-rc-oci.mjs',
  '.kb/workflows/scripts/verify-rc-phase.mjs',
  '.kb/workflows/scripts/rc-evidence-test-fixture.mjs',
  '.kb/workflows/scripts/verify-rc-oci.test.mjs',
  '.kb/workflows/scripts/verify-rc-payloads.test.mjs',
  'tools/release/verify_release_candidate_artifacts.mjs',
  'plugins/release/src/core/platform-flow-policy.mjs',
  'tools/kb-create/config/platform-release.jsonc',
  'tools/kb-create/scripts/deliver-marketplace-candidate.mjs',
  'tools/kb-create/scripts/marketplace-release-artifact.mjs',
  'tools/kb-create/scripts/marketplace-release-manifest.mjs',
  'tools/kb-create/scripts/platform-release-config.mjs',
  'tools/release/create-image-manifest.mjs',
  'tools/release/extract-anchored-rc-zip.py',
  'tools/release/verify-github-oci-artifact.py',
  'tools/release/verify-oci-archive.py',
  'tools/release/verify-oci-sidecar.mjs',
  'tools/release/verify-oci-sidecar.test.mjs',
];

export function validatePins(base, ghDigest) {
  if (!/^docker\.io\/library\/node@sha256:[a-f0-9]{64}$/.test(base ?? '') ||
      !/^[a-f0-9]{64}$/.test(ghDigest ?? '')) throw new Error('Independent Node image digest and gh SHA-256 required');
}

export function cliEsbuildPath(workspace, expectedVersion) {
  const executable = join(workspace, 'cli/bin/node_modules/.bin/esbuild');
  const version = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim();
  if (version !== expectedVersion) throw new Error('CLI esbuild version differs from the frozen lockfile');
  return executable;
}

export function prepareContext(context, base, gh, ghDigest) {
  validatePins(base, ghDigest);
  const binary = readFileSync(gh);
  if (createHash('sha256').update(binary).digest('hex') !== ghDigest) throw new Error('gh checksum mismatch');
  mkdirSync(context);
  writeFileSync(join(context, 'gh'), binary, { mode: 0o755 });
  copyFileSync(join(root, 'tools/release/rc-verifier.Dockerfile'), join(context, 'Dockerfile'));
  const app = join(context, 'app');
  for (const name of files) {
    if (!lstatSync(join(root, name)).isFile()) throw new Error('Expected regular verifier source: ' + name);
    mkdirSync(dirname(join(app, name)), { recursive: true });
    copyFileSync(join(root, name), join(app, name));
  }
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  // Build the standalone release module from this checkout, never a stale dist.
  const { importers } = load(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'));
  const esbuild = cliEsbuildPath(root, importers['cli/bin'].devDependencies.esbuild.version);
  const bundle = (entry, target, format) => execFileSync(esbuild,
    [entry, '--bundle', '--platform=node', '--target=node24', '--format=' + format,
      '--outfile=' + join(app, target), '--log-level=warning'], { cwd: root });
  bundle('plugins/release/src/shared/candidate-bundle.ts', 'plugins/release/dist/shared/candidate-bundle.js', 'esm');
  const locked = importers['.'].devDependencies.semver.version;
  const installed = JSON.parse(readFileSync(join(root, 'node_modules/semver/package.json'), 'utf8'));
  if (installed.version !== locked) throw new Error('Run a clean frozen-lockfile install before packaging');
  bundle('node_modules/semver/index.js', 'node_modules/semver/index.js', 'cjs');
  writeFileSync(join(app, 'node_modules/semver/package.json'), JSON.stringify({ type: 'commonjs', main: 'index.js', version: locked }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, gh, ghDigest, output] = process.argv.slice(2);
  if (!output || !gh || process.argv.length !== 6) throw new Error('Usage: build-rc-verifier.mjs <node-image@digest> <linux-amd64-gh> <gh-sha256> <new-output-directory>');
  validatePins(base, ghDigest);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--untracked-files=all')) throw new Error('A clean trusted verifier checkout is required');
  const revision = git('rev-parse', 'HEAD');
  if (revision !== process.env.VERIFIER_SOURCE_SHA) throw new Error('Expected independently reviewed VERIFIER_SOURCE_SHA');
  const dest = resolve(output);
  if (existsSync(dest)) throw new Error('Verifier output directory already exists');
  if (dest.includes(',')) throw new Error('Unexpected comma in output directory');
  const tmp = mkdtempSync(join(dirname(dest), '.rc-verifier-'));
  try {
    const context = join(tmp, 'context');
    const result = join(tmp, 'result');
    mkdirSync(result);
    prepareContext(context, base, gh, ghDigest);
    const archive = join(result, 'verifier.oci.tar');
    const metadata = join(tmp, 'metadata.json');
    execFileSync('docker', ['buildx', 'build', '--network=none', '--platform=linux/amd64', '--provenance=false',
      '--build-arg', 'BASE=' + base, '--metadata-file', metadata, '--output', 'type=oci,dest=' + archive, context],
    { stdio: 'inherit' });
    const digest = JSON.parse(readFileSync(metadata, 'utf8'))['containerimage.digest'];
    if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? '')) throw new Error('Missing verifier image digest');
    execFileSync('python3', [join(root, 'tools/release/verify-oci-archive.py'), archive, digest]);
    writeFileSync(join(result, 'build.json'), JSON.stringify({ revision, base, ghDigest, digest }, null, 2));
    renameSync(result, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
