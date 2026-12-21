#!/usr/bin/env node
/**
 * Generate a digest-pinned platform-images.json manifest and its SHA-256 checksum.
 *
 * Reuses the single source of truth in ./create-image-manifest.mjs so the
 * matrix contract stays aligned with RC verification and kb-labs-infra/deploy/.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  IMAGE_NAMES,
  createImageManifest as createBaseImageManifest,
  verifyImageManifest,
} from './create-image-manifest.mjs';

export { IMAGE_NAMES, verifyImageManifest };

const IDENTITY_STRING_FIELDS = [
  'repository',
  'commit',
  'candidateId',
  'candidateRunId',
  'bundleDigest',
  'version',
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Create a validated, digest-pinned platform image manifest.
 * Strictly checks string/object types before delegating to create-image-manifest.mjs.
 */
export function createImageManifest(identity, entries) {
  if (!isPlainObject(identity)) {
    throw new Error('Release identity must be an object');
  }
  for (const field of IDENTITY_STRING_FIELDS) {
    if (typeof identity[field] !== 'string') {
      throw new Error(`Invalid release identity field: ${field}`);
    }
  }
  if (!Array.isArray(entries)) {
    throw new Error('Image entries must be an array');
  }
  const normalizedEntries = entries.map((entry) => {
    if (!isPlainObject(entry) || typeof entry.image !== 'string' || typeof entry.digest !== 'string') {
      throw new Error('Invalid or duplicate image entry');
    }
    return { image: entry.image, digest: entry.digest };
  });
  return createBaseImageManifest(identity, normalizedEntries);
}

function collectJsonFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectJsonFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      files.push(fullPath);
    }
  }
  return files;
}

const VALUE_FLAGS = new Map([
  ['--repository', 'repository'],
  ['--commit', 'commit'],
  ['--candidate-id', 'candidateId'],
  ['--candidate-run-id', 'candidateRunId'],
  ['--bundle-digest', 'bundleDigest'],
  ['--version', 'version'],
  ['--digests-dir', 'digestsDir'],
  ['--out', 'out'],
  ['--sha256-out', 'sha256Out'],
]);

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const key = VALUE_FLAGS.get(token);
    if (!key) {
      throw new Error(`Unknown argument: ${token}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${token}`);
    }
    if (Object.hasOwn(options, key)) {
      throw new Error(`Duplicate argument: ${token}`);
    }
    options[key] = value;
    i += 1;
  }
  const required = [
    'repository',
    'commit',
    'candidateId',
    'candidateRunId',
    'bundleDigest',
    'version',
    'digestsDir',
    'out',
  ];
  for (const field of required) {
    if (!options[field]) {
      throw new Error(`Missing required argument for ${field}`);
    }
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  const digestFiles = collectJsonFiles(resolve(options.digestsDir));
  const entries = digestFiles.map((filePath) => JSON.parse(readFileSync(filePath, 'utf8')));
  const manifest = createImageManifest(
    {
      repository: options.repository,
      commit: options.commit,
      candidateId: options.candidateId,
      candidateRunId: options.candidateRunId,
      bundleDigest: options.bundleDigest,
      version: options.version,
    },
    entries,
  );
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  const outputPath = resolve(options.out);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, serialized, 'utf8');

  if (options.sha256Out) {
    const sha256 = createHash('sha256').update(Buffer.from(serialized, 'utf8')).digest('hex');
    const sha256Path = resolve(options.sha256Out);
    mkdirSync(dirname(sha256Path), { recursive: true });
    writeFileSync(sha256Path, `${sha256}\n`, 'utf8');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
