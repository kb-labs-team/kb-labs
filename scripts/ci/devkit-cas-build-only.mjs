#!/usr/bin/env node
import { readdirSync, readFileSync, lstatSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BUILD_TASKS = new Set(['build', 'docs:generate']);
const OBJECT_ID = /^[0-9a-f]{64}$/;

function directories(root) {
  return readdirSync(root, { withFileTypes: true }).map((entry) => {
    if (entry.isSymbolicLink()) throw new Error(`unexpected symlink in DevKit CAS: ${path.join(root, entry.name)}`);
    if (!entry.isDirectory()) throw new Error(`unexpected non-directory in DevKit CAS: ${path.join(root, entry.name)}`);
    return entry.name;
  });
}

export function retainBuildOnlyDevkitCas(storeRoot) {
  const tasksRoot = path.join(storeRoot, 'tasks');
  const objectsRoot = path.join(storeRoot, 'objects');
  if (!lstatSync(tasksRoot).isDirectory() || !lstatSync(objectsRoot).isDirectory()) {
    throw new Error('DevKit CAS must contain tasks/ and objects/ directories.');
  }

  const referencedObjects = new Set();
  let retainedManifests = 0;
  for (const packageDir of directories(tasksRoot)) {
    const packagePath = path.join(tasksRoot, packageDir);
    for (const taskName of directories(packagePath)) {
      const taskPath = path.join(packagePath, taskName);
      if (!BUILD_TASKS.has(taskName)) {
        rmSync(taskPath, { recursive: true, force: false });
        continue;
      }
      const manifests = readdirSync(taskPath, { withFileTypes: true });
      for (const entry of manifests) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) {
          throw new Error(`unexpected task-cache entry: ${path.join(taskPath, entry.name)}`);
        }
        const inputHash = entry.name.slice(0, -'.json'.length);
        if (!OBJECT_ID.test(inputHash)) throw new Error(`invalid task manifest filename: ${entry.name}`);
        let manifest;
        try { manifest = JSON.parse(readFileSync(path.join(taskPath, entry.name), 'utf8')); }
        catch (error) { throw new Error(`invalid task manifest ${path.join(taskPath, entry.name)}: ${error.message}`); }
        // The Go CAS manifest serializes a nil Outputs slice as JSON null when
        // a successful task declares outputs but no files match them (common
        // for site-config packages). Treat that as an empty output set.
        if (manifest?.inputHash !== inputHash || manifest.exitCode !== 0
          || (manifest.outputs !== null && !Array.isArray(manifest.outputs))) {
          throw new Error(`inconsistent or unsuccessful build manifest: ${path.join(taskPath, entry.name)}`);
        }
        for (const output of manifest.outputs ?? []) {
          if (typeof output?.path !== 'string' || output.path.length === 0 || output.path.includes('\0') || /^(?:[A-Za-z]:|\\|\/)/.test(output.path) || output.path.split(/[\\/]/).includes('..') || !OBJECT_ID.test(output.object ?? '')) {
            throw new Error(`invalid build output reference in ${path.join(taskPath, entry.name)}`);
          }
          referencedObjects.add(output.object);
        }
        retainedManifests += 1;
      }
      if (manifests.length === 0) rmSync(taskPath, { recursive: true, force: false });
    }
    if (readdirSync(packagePath).length === 0) rmSync(packagePath, { recursive: true, force: false });
  }

  let retainedObjectsCount = 0;
  let removedObjectsCount = 0;
  for (const prefix of directories(objectsRoot)) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) throw new Error(`invalid object prefix directory: ${prefix}`);
    const prefixPath = path.join(objectsRoot, prefix);
    for (const suffix of readdirSync(prefixPath, { withFileTypes: true })) {
      if (suffix.isSymbolicLink() || !suffix.isFile() || !/^[0-9a-f]{62}$/.test(suffix.name)) {
        throw new Error(`unexpected CAS object entry: ${path.join(prefixPath, suffix.name)}`);
      }
      const objectId = `${prefix}${suffix.name}`;
      if (referencedObjects.has(objectId)) retainedObjectsCount += 1;
      else {
        rmSync(path.join(prefixPath, suffix.name));
        removedObjectsCount += 1;
      }
    }
    if (readdirSync(prefixPath).length === 0) rmSync(prefixPath, { recursive: true, force: false });
  }
  for (const objectId of referencedObjects) {
    if (!lstatSync(path.join(objectsRoot, objectId.slice(0, 2), objectId.slice(2)), { throwIfNoEntry: false })) {
      throw new Error(`retained build manifest references missing object ${objectId}`);
    }
  }
  return { retainedManifests, retainedObjects: retainedObjectsCount, removedObjects: removedObjectsCount };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const storeRoot = process.argv[2];
    if (!storeRoot || process.argv.length !== 3) throw new Error('Usage: devkit-cas-build-only.mjs <devkit-cas-store-root>');
    const result = retainBuildOnlyDevkitCas(storeRoot);
    process.stdout.write(`Retained ${result.retainedManifests} build prerequisite manifest(s) and ${result.retainedObjects} referenced object(s); removed ${result.removedObjects} unreferenced object(s).\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
