#!/usr/bin/env node
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BYTES = 250 * 1024 * 1024;

function regularFile(path, label) {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error(`${label} must be a regular file`);
  return stat.size;
}

function stage(indexPath, packagesPath, outputPath, maxBytes = MAX_BYTES) {
  const indexSize = regularFile(indexPath, 'candidate release index');
  const packages = readdirSync(packagesPath)
    .filter((name) => name.endsWith('.tgz'))
    .sort()
    .map((name) => {
      const path = join(packagesPath, name);
      return { name, path, size: regularFile(path, `package archive ${name}`) };
    });
  if (packages.length === 0) throw new Error('candidate package directory contains no .tgz archives');

  const totalBytes = indexSize + packages.reduce((sum, item) => sum + item.size, 0);
  if (totalBytes > maxBytes) {
    process.stderr.write(`Candidate failure fixture is ${totalBytes} bytes, above the ${maxBytes}-byte cap; skipping fixture upload.\n`);
    return false;
  }

  const target = resolve(outputPath);
  mkdirSync(dirname(target), { recursive: true });
  const temporary = mkdtempSync(`${target}.tmp-`);
  try {
    mkdirSync(join(temporary, 'packages'));
    copyFileSync(indexPath, join(temporary, 'release-index.json'));
    for (const item of packages) copyFileSync(item.path, join(temporary, 'packages', basename(item.name)));
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
  process.stdout.write(`Staged candidate failure fixture: ${packages.length} archives, ${totalBytes} bytes.\n`);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , indexPath, packagesPath, outputPath] = process.argv;
  if (!indexPath || !packagesPath || !outputPath) {
    process.stderr.write('Usage: stage-candidate-fixture.mjs <release-index.json> <packages-dir> <output-dir>\n');
    process.exitCode = 2;
  } else {
    try {
      stage(indexPath, packagesPath, outputPath);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}

export { MAX_BYTES, stage };
