#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { cpus } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNativeBinaryTarget } from '../platform/binary-manifest-map.mjs';

const args = process.argv.slice(2);
const value = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const required = name => {
  const result = value(name);
  if (!result) throw new Error(`${name} is required`);
  return result;
};

const versionsFile = resolve(required('--versions'));
const output = resolve(required('--output'));
const assetBaseURL = required('--asset-base-url').replace(/\/$/, '');
const commit = required('--commit');
const baseVersion = required('--base-version');
const parsedBaseURL = new URL(assetBaseURL);
if (!['http:', 'https:'].includes(parsedBaseURL.protocol) || parsedBaseURL.search || parsedBaseURL.hash) {
  throw new Error('--asset-base-url must be an absolute HTTP(S) URL without query or fragment');
}
const defaultConcurrency = Math.min(4, Math.max(1, cpus().length));
const rawConcurrency = process.env.KB_BUILD_CONCURRENCY;
const concurrency = rawConcurrency === undefined ? defaultConcurrency : Number(rawConcurrency);
if (!Number.isInteger(concurrency) || concurrency < 1) {
  throw new Error(`KB_BUILD_CONCURRENCY must be a positive integer (got: ${rawConcurrency})`);
}
const versions = JSON.parse(readFileSync(versionsFile, 'utf8'));
if (!Array.isArray(versions) || versions.length === 0) throw new Error('versions file must be a non-empty array');
const uniqueVersions = [...new Set(versions)].filter(version => version !== baseVersion);
if (uniqueVersions.some(version => typeof version !== 'string' || !/^[0-9][0-9A-Za-z.+-]*$/.test(version))) {
  throw new Error('versions file contains an invalid platform version');
}

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../tools/kb-create');
const manifestsDirectory = join(output, 'binary-manifests');
mkdirSync(manifestsDirectory, { recursive: true });
const targets = [
  { os: 'darwin', arch: 'amd64' },
  { os: 'darwin', arch: 'arm64' },
  { os: 'linux', arch: 'amd64' },
  { os: 'linux', arch: 'arm64' },
];

function runCommand(command, commandArgs, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, commandArgs, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));
    child.on('error', rejectPromise);
    child.on('close', status => {
      resolvePromise({
        status,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

const tasks = [];
for (const version of uniqueVersions) {
  const versionDirectory = join(output, 'binaries', version);
  mkdirSync(versionDirectory, { recursive: true });
  for (const target of targets) {
    tasks.push({ version, versionDirectory, ...target });
  }
}

async function buildTarget({ version, versionDirectory, os, arch }) {
  const binaryFilename = `kb-create-${os}-${arch}`;
  const binaryPath = join(versionDirectory, binaryFilename);
  const build = await runCommand('go', [
    'build', '-trimpath',
    '-ldflags', `-s -w -X main.version=${version} -X main.commit=${commit}`,
    '-o', binaryPath, '.',
  ], {
    cwd: moduleRoot,
    env: { ...process.env, CGO_ENABLED: '0', GOOS: os, GOARCH: arch },
  });
  if (build.status !== 0) throw new Error(`build kb-create ${version} ${os}/${arch} failed: ${build.stderr || build.stdout}`);

  if (isNativeBinaryTarget(os, arch)) {
    const versionCheck = await runCommand(binaryPath, ['--version']);
    if (versionCheck.status !== 0 || versionCheck.stdout.trim() !== `kb-create ${version}`) {
      throw new Error(`built kb-create binary does not report target ${version}: ${versionCheck.stdout || versionCheck.stderr}`);
    }
  }

  const digest = data => createHash('sha256').update(data).digest('hex');
  const bytes = readFileSync(binaryPath);
  const sha256 = digest(bytes);
  const stagedPath = join(versionDirectory, basename(binaryPath));
  if (digest(readFileSync(stagedPath)) !== sha256) throw new Error(`staged binary checksum mismatch for ${version} ${os}/${arch}`);
  return {
    id: 'kb-create',
    version,
    os,
    arch,
    filename: binaryFilename,
    sha256,
    sizeBytes: statSync(binaryPath).size,
    url: `${assetBaseURL}/binaries/${encodeURIComponent(version)}/${binaryFilename}`,
  };
}

const results = new Array(tasks.length);
let nextIndex = 0;
let firstError;

async function worker() {
  while (firstError === undefined && nextIndex < tasks.length) {
    const index = nextIndex++;
    try {
      results[index] = await buildTarget(tasks[index]);
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
if (firstError !== undefined) throw firstError;

const manifestPaths = {};
let cursor = 0;
for (const version of uniqueVersions) {
  const binaries = results.slice(cursor, cursor + targets.length);
  cursor += targets.length;
  const manifestPath = join(manifestsDirectory, `${version}.json`);
  writeFileSync(manifestPath, `${JSON.stringify({ binaries }, null, 2)}\n`);
  manifestPaths[version] = relative(output, manifestPath).split(sep).join('/');
}

writeFileSync(join(output, 'binary-manifest-map.json'), `${JSON.stringify(manifestPaths, null, 2)}\n`);
