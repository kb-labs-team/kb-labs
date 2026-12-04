import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { retainBuildOnlyDevkitCas } from './devkit-cas-build-only.mjs';

function putObject(root, value) {
  const id = Buffer.from(value).toString('hex').padEnd(64, '0').slice(0, 64);
  const prefix = path.join(root, 'objects', id.slice(0, 2));
  mkdirSync(prefix, { recursive: true });
  writeFileSync(path.join(prefix, id.slice(2)), value);
  return id;
}

function putManifest(root, packageName, task, inputHash, objects) {
  const directory = path.join(root, 'tasks', packageName, task);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, `${inputHash}.json`), JSON.stringify({
    inputHash,
    exitCode: 0,
    outputs: objects.map((object, index) => ({ path: `dist/${index}.js`, object, mode: 0o644 })),
  }));
}

test('trusted CAS keeps only build and docs:generate manifests plus their referenced objects', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-cas-build-only-'));
  try {
    mkdirSync(path.join(root, 'objects'));
    mkdirSync(path.join(root, 'tasks'));
    const buildObject = putObject(root, 'build-output');
    const docsObject = putObject(root, 'docs-generated-output');
    putObject(root, 'test-output');
    const buildHash = '1'.repeat(64);
    const docsHash = '2'.repeat(64);
    const testHash = '3'.repeat(64);
    putManifest(root, 'kb__core-platform', 'build', buildHash, [buildObject]);
    putManifest(root, 'kb__cli-bin', 'docs:generate', docsHash, [docsObject]);
    putManifest(root, 'kb__core-platform', 'test', testHash, [putObject(root, 'cached-test-output')]);
    putManifest(root, 'kb__core-platform', 'test:cli', testHash, [putObject(root, 'cached-cli-test-output')]);
    putManifest(root, 'kb__core-platform', 'test-prerequisite', testHash, [putObject(root, 'cached-test-prerequisite')]);

    const result = retainBuildOnlyDevkitCas(root);
    assert.deepEqual(result, { retainedManifests: 2, retainedObjects: 2, removedObjects: 4 });
    const tasks = path.join(root, 'tasks');
    assert.deepEqual(readdirSync(path.join(tasks, 'kb__core-platform')), ['build']);
    assert.deepEqual(readdirSync(path.join(tasks, 'kb__cli-bin')), ['docs:generate']);
    assert.equal(readFileSync(path.join(root, 'objects', buildObject.slice(0, 2), buildObject.slice(2)), 'utf8'), 'build-output');
    assert.equal(readFileSync(path.join(root, 'objects', docsObject.slice(0, 2), docsObject.slice(2)), 'utf8'), 'docs-generated-output');
    assert.equal(readdirSync(path.join(root, 'objects')).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trusted CAS filter fails on malformed build manifests instead of seeding partial cache', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-cas-build-only-invalid-'));
  try {
    mkdirSync(path.join(root, 'objects'));
    const manifestDir = path.join(root, 'tasks', 'kb__core-platform', 'build');
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(path.join(manifestDir, `${'4'.repeat(64)}.json`), JSON.stringify({ inputHash: 'wrong', exitCode: 0, outputs: [] }));
    assert.throws(() => retainBuildOnlyDevkitCas(root), /inconsistent or unsuccessful build manifest/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trusted CAS filter preserves successful build manifests with null outputs', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-cas-build-only-null-outputs-'));
  try {
    mkdirSync(path.join(root, 'objects'));
    const manifestDir = path.join(root, 'tasks', 'kb-labs__web-config', 'build');
    mkdirSync(manifestDir, { recursive: true });
    const inputHash = '6'.repeat(64);
    const manifestPath = path.join(manifestDir, `${inputHash}.json`);
    const manifest = { inputHash, exitCode: 0, elapsed: '1ms', outputs: null };
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const result = retainBuildOnlyDevkitCas(root);
    assert.deepEqual(result, { retainedManifests: 1, retainedObjects: 0, removedObjects: 0 });
    assert.deepEqual(JSON.parse(readFileSync(manifestPath, 'utf8')), manifest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('trusted build-only CAS rejects absolute and parent-traversing output paths', () => {
  for (const unsafePath of ['/tmp/out', 'C:\\temp\\out', '../outside', 'dist/../../outside']) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-cas-build-only-path-'));
    try {
      mkdirSync(path.join(root, 'objects'));
      const object = putObject(root, 'output');
      putManifest(root, 'kb__core-platform', 'build', '5'.repeat(64), [object]);
      const manifestPath = path.join(root, 'tasks', 'kb__core-platform', 'build', `${'5'.repeat(64)}.json`);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.outputs[0].path = unsafePath;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      assert.throws(() => retainBuildOnlyDevkitCas(root), /invalid build output reference/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
