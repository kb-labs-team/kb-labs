#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWarmBuildIdentity, WarmBuildImageVersionMismatch, verifyWarmBuildFiles } from './warm-build-artifact.mjs';

export function verifyAdvisoryWarmProducer(manifest, expected, producerSha, { distPath = process.env.WARM_BUILD_DIST, casPath = process.env.WARM_BUILD_CAS } = {}) {
  if (!producerSha || manifest?.producerSha !== producerSha) throw new Error('warm build producer SHA differs from advisory checkout');
  verifyWarmBuildFiles(manifest, expected, {
    distPath,
    casPath,
  });
  return true;
}

export function validateTarMembers(members, prefix = '') {
  if (!Array.isArray(members) || members.length === 0) throw new Error('warm build archive is empty');
  for (const member of members) {
    const name = member?.name;
    const normalized = typeof name === 'string' ? name.replace(/^\.\//, '').replace(/\/$/, '') : '';
    const parts = normalized.split('/');
    if (!normalized || name.startsWith('/') || parts.some(part => part === '' || part === '.' || part === '..')) throw new Error('warm build archive contains an unsafe path');
    if (prefix && normalized !== prefix && !normalized.startsWith(`${prefix}/`)) throw new Error('warm build archive has an unexpected root');
    if (member.kind !== 'file' && member.kind !== 'directory') throw new Error('warm build archive contains a link or special file');
  }
  return true;
}

function inspectTar(archive, prefix = '') {
  const script = [
    'import json, sys, tarfile',
    'with tarfile.open(sys.argv[1], "r:") as tar:',
    ' members = [{"name":m.name, "kind":"directory" if m.isdir() else "file" if m.isfile() else "other"} for m in tar.getmembers()]',
    ' print(json.dumps(members))',
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, archive], {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`cannot inspect warm build archive: ${result.stderr || result.error?.message || result.status}`);
  validateTarMembers(JSON.parse(result.stdout), prefix);
}

function extractTar(archive, destination) {
  mkdirSync(destination, { recursive: true });
  execFileSync('tar', ['-xf', archive, '-C', destination], { stdio: 'inherit' });
}

export function importAdvisoryWarmBuild({ selection, paths, source, manifest, producerSha, distPath, casPath, casStore, root = process.cwd() }) {
  const currentSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  if (currentSha !== producerSha || source?.sha !== producerSha || source?.base !== process.env.EXPECTED_BASE_SHA) throw new Error('advisory warm source SHA/base differs from the checked-out plan');
  if (!selection || selection.ok !== true || !Array.isArray(selection.data?.buildPackages)) throw new Error('advisory affected build selection is malformed');
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('advisory warm build requires a nonempty filtered affected path selection');
  const pnpm = execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim();
  const go = execFileSync('go', ['version'], { encoding: 'utf8' }).trim();
  const expected = createWarmBuildIdentity({
    base: source.base, tree, node: process.version, go, pnpm,
    os: process.env.RUNNER_OS, arch: process.env.RUNNER_ARCH,
    imageOS: process.env.ImageOS, imageVersion: process.env.ImageVersion,
    paths, buildPackages: selection.data.buildPackages,
  });
  verifyAdvisoryWarmProducer(manifest, expected, producerSha);
  inspectTar(distPath);
  inspectTar(casPath, 'cas-seed');
  const casExtract = path.join(root, '.ci', 'advisory-cas-extract');
  rmSync(casExtract, { recursive: true, force: true });
  extractTar(casPath, casExtract);
  const imported = path.join(casExtract, 'cas-seed');
  for (const directory of ['objects', 'tasks']) if (!existsSync(path.join(imported, directory))) throw new Error(`warm CAS is missing ${directory}`);
  for (const directory of ['objects', 'tasks']) {
    const target = path.join(casStore, directory);
    mkdirSync(target, { recursive: true });
    cpSync(path.join(imported, directory), target, { recursive: true, force: true });
  }
  extractTar(distPath, root);
  return `Imported exact warm build ${expected.key} for ${selection.data.buildPackages.length} package(s).`;
}

function main() {
  const [selectionPath, pathsPath, sourcePath, manifestPath, distPath, casPath] = process.argv.slice(2);
  const casStore = process.env.CAS_STORE;
  if ([selectionPath, pathsPath, sourcePath, manifestPath, distPath, casPath, casStore].some(value => !value)) {
    throw new Error('Usage: import-warm-build.mjs <selection.json> <filtered-paths.json> <source.json> <manifest.json> <dist.tar> <cas.tar> with CAS_STORE');
  }
  const message = importAdvisoryWarmBuild({
    selection: JSON.parse(readFileSync(selectionPath, 'utf8')),
    paths: JSON.parse(readFileSync(pathsPath, 'utf8')),
    source: JSON.parse(readFileSync(sourcePath, 'utf8')),
    manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
    producerSha: process.env.GITHUB_SHA,
    distPath, casPath, casStore,
  });
  writeFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${message}\n`, { flag: 'a' });
  process.stdout.write(`${message}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    if (error instanceof WarmBuildImageVersionMismatch) {
      const message = `${error.message}; warm artifact was not imported and the consumer must perform a clean affected build`;
      if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, 'image_version_mismatch=true\n', { flag: 'a' });
      if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${message}\n`, { flag: 'a' });
      process.stdout.write(`${message}\n`);
    } else {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
