#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const validSha = value => /^[0-9a-f]{40}$/.test(value);
const fileSha = file => {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
};
const TOOLCHAIN_FIELDS = ['node', 'go', 'pnpm', 'os', 'arch', 'imageOS', 'imageVersion'];

export class WarmBuildImageVersionMismatch extends Error {
  constructor() {
    super('warm build ImageVersion differs from the current runner');
    this.name = 'WarmBuildImageVersionMismatch';
    this.code = 'WARM_BUILD_IMAGE_VERSION_MISMATCH';
  }
}

function identityKey({ schema, base, tree, closure, buildPackages, toolchain }) {
  const identity = { schema, base, tree, closure, buildPackages, toolchain };
  return `pr-warm-build-v1-${sha256(JSON.stringify(identity))}`;
}

export function createWarmBuildIdentity({ base, tree, node, go, pnpm, os, arch, imageOS, imageVersion, paths, buildPackages }) {
  if (!validSha(base)) throw new Error('warm build requires an immutable 40-character base SHA');
  const pathList = Array.isArray(paths) ? paths : typeof paths === 'string' ? paths.split('\n').filter(Boolean) : null;
  if (!pathList || pathList.length === 0 || pathList.some(p => typeof p !== 'string')) throw new Error('warm build requires a complete affected path list');
  const normalized = [...new Set(pathList.filter(Boolean))].sort();
  if (!normalized.length || normalized.some(p => p.startsWith('/') || p.split('/').includes('..'))) throw new Error('invalid affected path list');
  if (!validSha(tree)) throw new Error('warm build requires the exact Git tree SHA');
  const toolchain = { node, go, pnpm, os, arch, imageOS, imageVersion };
  if (Object.values(toolchain).some(v => typeof v !== 'string' || !v)) throw new Error('incomplete warm build toolchain identity');
  if (!Array.isArray(buildPackages) || buildPackages.length === 0 || buildPackages.some(p => typeof p !== 'string' || !p) || new Set(buildPackages).size !== buildPackages.length) throw new Error('warm build requires a complete affected build package selection');
  const closure = sha256(JSON.stringify({ paths: normalized, buildPackages: [...buildPackages].sort() }));
  const identity = { schema: 1, base, tree, closure, buildPackages: [...buildPackages].sort(), toolchain };
  return { ...identity, key: identityKey(identity) };
}

export function verifyWarmBuildManifest(manifest, expected) {
  if (!manifest || manifest.schema !== 1 || !expected) throw new Error('warm build identity mismatch');
  for (const field of ['base', 'tree', 'closure']) if (manifest[field] !== expected[field]) throw new Error(`warm build ${field} mismatch`);
  if (!Array.isArray(manifest.buildPackages) || JSON.stringify(manifest.buildPackages) !== JSON.stringify(expected.buildPackages)) {
    throw new Error('warm build package selection mismatch');
  }
  if (!manifest.toolchain || Object.keys(manifest.toolchain).sort().join(',') !== [...TOOLCHAIN_FIELDS].sort().join(',')
      || TOOLCHAIN_FIELDS.some(field => typeof manifest.toolchain[field] !== 'string' || !manifest.toolchain[field])) {
    throw new Error('warm build toolchain identity is incomplete');
  }
  if (manifest.key !== identityKey({
    schema: manifest.schema,
    base: manifest.base,
    tree: manifest.tree,
    closure: manifest.closure,
    buildPackages: manifest.buildPackages,
    toolchain: Object.fromEntries(TOOLCHAIN_FIELDS.map(field => [field, manifest.toolchain[field]])),
  })) throw new Error('warm build manifest key does not match its identity');
  if (!validSha(manifest.producerSha) || !/^[a-f0-9]{64}$/.test(manifest.distSha256 ?? '') || !/^[a-f0-9]{64}$/.test(manifest.casSha256 ?? '') || !Array.isArray(manifest.buildClosure)) throw new Error('warm build artifact is incomplete');
  if (manifest.buildClosure.length === 0 || manifest.buildClosure.some(x => typeof x !== 'string') || JSON.stringify(manifest.buildClosure) !== JSON.stringify(expected.buildPackages)) throw new Error('warm build closure is invalid or does not match affected selection');
  const toolchainMismatches = TOOLCHAIN_FIELDS.filter(field => manifest.toolchain[field] !== expected.toolchain?.[field]);
  if (toolchainMismatches.length === 1 && toolchainMismatches[0] === 'imageVersion') {
    throw new WarmBuildImageVersionMismatch();
  }
  if (toolchainMismatches.length > 0) throw new Error('warm build toolchain mismatch');
  if (manifest.key !== expected.key) throw new Error('warm build identity mismatch');
  return true;
}

export function verifyWarmBuildFiles(manifest, expected, { distPath, casPath }) {
  let imageVersionMismatch;
  try {
    verifyWarmBuildManifest(manifest, expected);
  } catch (error) {
    if (!(error instanceof WarmBuildImageVersionMismatch)) throw error;
    imageVersionMismatch = error;
  }
  if (fileSha(distPath) !== manifest.distSha256 || fileSha(casPath) !== manifest.casSha256) throw new Error('warm build archive digest mismatch');
  if (imageVersionMismatch) throw imageVersionMismatch;
  return true;
}

function main() {
  const [mode, input, output] = process.argv.slice(2);
  if (mode === 'prepare') {
    const source = JSON.parse(readFileSync(input, 'utf8'));
    const paths = JSON.parse(readFileSync(source.pathsFile, 'utf8'));
    const selection = JSON.parse(readFileSync(source.selectionFile, 'utf8'));
    if (selection?.ok !== true || !Array.isArray(selection.data?.buildPackages)) throw new Error('affected build package selection is malformed');
    const identity = createWarmBuildIdentity({ ...source, paths, buildPackages: selection.data.buildPackages });
    writeFileSync(output, `${JSON.stringify(identity, null, 2)}\n`);
    return;
  }
  if (mode === 'finalize') {
    const identity = JSON.parse(readFileSync(input, 'utf8'));
    const producerSha = process.env.WARM_BUILD_SOURCE_SHA;
    if (!validSha(producerSha)) throw new Error('warm build needs the exact GitHub synthetic merge SHA');
    const manifest = { ...identity, producerSha, distSha256: fileSha(process.env.WARM_BUILD_DIST), casSha256: fileSha(process.env.WARM_BUILD_CAS), buildClosure: identity.buildPackages };
    writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }
  if (mode === 'verify') {
    const expected = JSON.parse(readFileSync(input, 'utf8'));
    const manifest = JSON.parse(readFileSync(output, 'utf8'));
    verifyWarmBuildFiles(manifest, expected, { distPath: process.env.WARM_BUILD_DIST, casPath: process.env.WARM_BUILD_CAS });
    return;
  }
  throw new Error('Usage: warm-build-artifact.mjs prepare <input.json> <output.json> | finalize <identity.json> <manifest.json> | verify <expected.json> <manifest.json>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
