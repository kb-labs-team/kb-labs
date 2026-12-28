#!/usr/bin/env node
/**
 * GHCR immutable version-tag digest guard and digest-pinned Compose manifest tool.
 *
 * - Fails closed if an immutable version tag already exists in GHCR with a
 *   different digest (never silently overwrites an immutable tag).
 * - Supports `--require-exists` for post-push verification (absent tag fails).
 * - Supports `--expected-revision` for idempotent partial-matrix reruns when a
 *   pushed immutable tag already carries the exact source commit revision label.
 * - Renders and strictly validates a Docker Compose override pinning all 8
 *   canonical platform services to `ghcr.io/kb-labs-team/<service>@sha256:<hex>`.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';

export const DEFAULT_REGISTRY_PREFIX = 'ghcr.io/kb-labs-team';
export const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const IMAGE_NAME_RE = /^[a-z0-9][a-z0-9._/-]*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const FULL_SHA_RE = /^[a-f0-9]{40}$/;
const NOT_FOUND_RE = /\b(manifest unknown|name unknown|not found|404)\b/i;

export class DigestConflictError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DigestConflictError';
    this.code = details.code ?? 'GHCR_DIGEST_CONFLICT';
    this.ref = details.ref ?? null;
    this.expectedDigest = details.expectedDigest ?? null;
    this.existingDigest = details.existingDigest ?? null;
    this.existingRevision = details.existingRevision ?? null;
    this.expectedRevision = details.expectedRevision ?? null;
    this.conflicts = details.conflicts ?? [];
  }
}

export function assertValidDigest(digest, label = 'digest') {
  if (typeof digest !== 'string' || !SHA256_DIGEST_RE.test(digest)) {
    throw new Error(`Invalid ${label}: expected sha256:<64 lowercase hex>, got ${JSON.stringify(digest)}`);
  }
  return digest;
}

export function assertImmutableTag(tag) {
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) {
    throw new Error(`Invalid image tag: ${JSON.stringify(tag)}`);
  }
  if (tag.toLowerCase() === 'latest') {
    throw new Error('Immutable version tag check rejects mutable tag ":latest"');
  }
  return tag;
}

export function parseImageReference(reference, { requireDigest = false, forbidLatest = false } = {}) {
  if (typeof reference !== 'string' || reference.length === 0 || /\s/.test(reference)) {
    throw new Error(`Invalid image reference: ${JSON.stringify(reference)}`);
  }
  if (reference.includes('${') || reference.includes('}')) {
    throw new Error(`Image reference must not contain unrendered placeholders: ${reference}`);
  }

  let nameAndTag = reference;
  let digest = null;
  const atIndex = reference.indexOf('@');
  if (atIndex !== -1) {
    if (reference.indexOf('@', atIndex + 1) !== -1) {
      throw new Error(`Image reference contains multiple "@" separators: ${reference}`);
    }
    nameAndTag = reference.slice(0, atIndex);
    digest = assertValidDigest(reference.slice(atIndex + 1), `digest in ${reference}`);
  }

  const lastSlash = nameAndTag.lastIndexOf('/');
  const lastColon = nameAndTag.lastIndexOf(':');
  let repository = nameAndTag;
  let tag = null;
  if (lastColon > lastSlash) {
    repository = nameAndTag.slice(0, lastColon);
    tag = nameAndTag.slice(lastColon + 1);
    if (!TAG_RE.test(tag)) {
      throw new Error(`Invalid tag in image reference: ${reference}`);
    }
  }

  if (!repository || !IMAGE_NAME_RE.test(repository)) {
    throw new Error(`Invalid repository name in image reference: ${reference}`);
  }
  if (forbidLatest && tag?.toLowerCase() === 'latest') {
    throw new Error(`Image reference must not use mutable ":latest" tag: ${reference}`);
  }
  if (requireDigest) {
    if (!digest) {
      throw new Error(`Image reference must be pinned by @sha256 digest: ${reference}`);
    }
    if (tag !== null) {
      throw new Error(`Digest-pinned image reference must not include a tag: ${reference}`);
    }
  }

  return { repository, tag, digest, raw: reference };
}

/**
 * Default GHCR digest resolver using skopeo (preferred) or docker buildx imagetools.
 * Returns `null` ONLY when the registry explicitly reports not-found / manifest unknown.
 * Fails closed on auth, network, or unexpected errors.
 */
export function defaultResolveExistingDigest(ref, { run = spawnSync } = {}) {
  const skopeoCheck = run('skopeo', ['inspect', '--raw', `docker://${ref}`], {
    encoding: 'buffer',
    maxBuffer: 16 * 1024 * 1024,
  });

  if (!skopeoCheck.error) {
    if (skopeoCheck.status === 0) {
      const raw = skopeoCheck.stdout ?? Buffer.alloc(0);
      if (raw.length === 0) {
        throw new Error(`skopeo returned empty manifest for ${ref}`);
      }
      return `sha256:${createHash('sha256').update(raw).digest('hex')}`;
    }
    const stderr = (skopeoCheck.stderr ?? Buffer.alloc(0)).toString('utf8');
    if (NOT_FOUND_RE.test(stderr)) {
      return null;
    }
    throw new Error(`Failed to inspect GHCR tag ${ref} via skopeo (exit ${skopeoCheck.status}): ${stderr.trim()}`);
  }

  const dockerCheck = run('docker', ['buildx', 'imagetools', 'inspect', '--raw', ref], {
    encoding: 'buffer',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (dockerCheck.error) {
    throw new Error(`Neither skopeo nor docker buildx is available to inspect ${ref}: ${dockerCheck.error.message}`);
  }
  if (dockerCheck.status === 0) {
    const raw = dockerCheck.stdout ?? Buffer.alloc(0);
    if (raw.length === 0) {
      throw new Error(`docker buildx returned empty manifest for ${ref}`);
    }
    return `sha256:${createHash('sha256').update(raw).digest('hex')}`;
  }
  const stderr = (dockerCheck.stderr ?? Buffer.alloc(0)).toString('utf8');
  if (NOT_FOUND_RE.test(stderr)) {
    return null;
  }
  throw new Error(`Failed to inspect GHCR tag ${ref} via docker buildx (exit ${dockerCheck.status}): ${stderr.trim()}`);
}

/**
 * Default GHCR OCI revision label resolver for idempotent rerun checks.
 */
export function defaultResolveExistingRevision(ref, { run = spawnSync } = {}) {
  const skopeoCheck = run('skopeo', ['inspect', '--config', `docker://${ref}`], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (!skopeoCheck.error) {
    if (skopeoCheck.status === 0) {
      const cfg = JSON.parse(skopeoCheck.stdout || '{}');
      return cfg?.config?.Labels?.['org.opencontainers.image.revision'] ?? null;
    }
    const stderr = skopeoCheck.stderr ?? '';
    if (NOT_FOUND_RE.test(stderr)) return null;
    throw new Error(`Failed to inspect GHCR config for ${ref} via skopeo: ${stderr.trim()}`);
  }

  const dockerCheck = run('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', ref], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (dockerCheck.error) {
    throw new Error(`Neither skopeo nor docker buildx is available to inspect config for ${ref}: ${dockerCheck.error.message}`);
  }
  if (dockerCheck.status === 0) {
    const cfg = JSON.parse(dockerCheck.stdout || '{}');
    return cfg?.config?.Labels?.['org.opencontainers.image.revision'] ?? null;
  }
  const stderr = dockerCheck.stderr ?? '';
  if (NOT_FOUND_RE.test(stderr)) return null;
  throw new Error(`Failed to inspect GHCR config for ${ref} via docker buildx: ${stderr.trim()}`);
}

/**
 * Verifies an immutable version tag in GHCR either does not exist yet or points
 * to the EXACT expected candidate digest (or expected revision on pre-push rerun).
 * Fails closed on any conflict, missing required tag, or inspection error.
 */
export async function checkTagDigestGuard({
  image,
  tag,
  expectedDigest = null,
  expectedRevision = null,
  failIfExists = false,
  requireExists = false,
  resolveExistingDigest = defaultResolveExistingDigest,
  resolveExistingRevision = defaultResolveExistingRevision,
} = {}) {
  if (typeof image !== 'string' || !image.trim() || image.includes('@')) {
    throw new Error(`Invalid image repository: ${JSON.stringify(image)}`);
  }
  const parsedBase = parseImageReference(image);
  if (parsedBase.tag !== null || parsedBase.digest !== null) {
    throw new Error(`Image argument must not include a tag or digest: ${image}`);
  }
  assertImmutableTag(tag);
  if (failIfExists && requireExists) {
    throw new Error('failIfExists and requireExists are mutually exclusive');
  }
  if (expectedDigest !== null) {
    assertValidDigest(expectedDigest, 'expectedDigest');
  } else if (!failIfExists && !expectedRevision) {
    throw new Error('checkTagDigestGuard requires expectedDigest, expectedRevision, or failIfExists');
  }
  if (expectedRevision !== null && !FULL_SHA_RE.test(expectedRevision)) {
    throw new Error(`Invalid expectedRevision (expected 40 lowercase hex): ${JSON.stringify(expectedRevision)}`);
  }

  const ref = `${parsedBase.repository}:${tag}`;
  const existingDigest = await resolveExistingDigest(ref);
  if (existingDigest === null) {
    if (requireExists) {
      throw new DigestConflictError(
        `Required immutable GHCR tag does not exist: ${ref} (expected ${expectedDigest})`,
        {
          code: 'GHCR_TAG_MISSING',
          ref,
          expectedDigest,
          existingDigest: null,
        },
      );
    }
    return {
      status: 'absent',
      ref,
      expectedDigest,
      existingDigest: null,
      existingRevision: null,
      conflict: false,
    };
  }

  assertValidDigest(existingDigest, `existing digest for ${ref}`);

  if (failIfExists) {
    throw new DigestConflictError(
      `Immutable GHCR tag already exists (${ref} -> ${existingDigest}); refusing to overwrite`,
      {
        code: 'GHCR_TAG_ALREADY_EXISTS',
        ref,
        expectedDigest,
        existingDigest,
      },
    );
  }

  if (expectedDigest !== null) {
    if (existingDigest !== expectedDigest) {
      throw new DigestConflictError(
        `GHCR digest conflict for immutable tag ${ref}: existing=${existingDigest}, expected=${expectedDigest}`,
        {
          code: 'GHCR_DIGEST_CONFLICT',
          ref,
          expectedDigest,
          existingDigest,
        },
      );
    }
    return {
      status: 'match',
      ref,
      expectedDigest,
      existingDigest,
      existingRevision: null,
      conflict: false,
    };
  }

  // Pre-push idempotent rerun mode: allow existing immutable tag ONLY when its
  // OCI revision label matches the exact source commit being built.
  const existingRevision = await resolveExistingRevision(ref);
  if (existingRevision !== expectedRevision) {
    throw new DigestConflictError(
      `GHCR immutable tag ${ref} already exists for revision ${existingRevision ?? '<missing>'} (expected ${expectedRevision}); refusing to overwrite`,
      {
        code: 'GHCR_DIGEST_CONFLICT',
        ref,
        expectedDigest: null,
        existingDigest,
        existingRevision,
        expectedRevision,
      },
    );
  }

  return {
    status: 'match-revision',
    ref,
    expectedDigest: null,
    existingDigest,
    existingRevision,
    conflict: false,
  };
}

/**
 * Checks a full map of service -> `registry/name@sha256:...` entries against an
 * immutable version tag, collecting all conflicts before throwing.
 */
export async function checkBatchTagDigestGuard({
  images,
  tag,
  failIfExists = false,
  requireExists = false,
  resolveExistingDigest = defaultResolveExistingDigest,
} = {}) {
  if (!images || typeof images !== 'object' || Array.isArray(images)) {
    throw new Error('images must be an object mapping service name to digest-pinned reference');
  }
  assertImmutableTag(tag);

  const results = [];
  const conflicts = [];
  for (const [service, reference] of Object.entries(images).sort(([a], [b]) => a.localeCompare(b))) {
    const parsed = parseImageReference(reference, { requireDigest: true, forbidLatest: true });
    try {
      const result = await checkTagDigestGuard({
        image: parsed.repository,
        tag,
        expectedDigest: parsed.digest,
        failIfExists,
        requireExists,
        resolveExistingDigest,
      });
      results.push({ service, ...result });
    } catch (error) {
      if (error instanceof DigestConflictError) {
        conflicts.push({
          service,
          ref: error.ref,
          expectedDigest: error.expectedDigest,
          existingDigest: error.existingDigest,
          code: error.code,
          message: error.message,
        });
        continue;
      }
      throw error;
    }
  }

  if (conflicts.length > 0) {
    const summary = conflicts
      .map((c) => `${c.ref} (${c.code}: existing=${c.existingDigest ?? 'missing'}, expected=${c.expectedDigest})`)
      .join('; ');
    const code = conflicts.every((c) => c.code === 'GHCR_TAG_MISSING')
      ? 'GHCR_TAG_MISSING'
      : conflicts.every((c) => c.code === 'GHCR_TAG_ALREADY_EXISTS')
        ? 'GHCR_TAG_ALREADY_EXISTS'
        : 'GHCR_DIGEST_CONFLICT';
    throw new DigestConflictError(
      `GHCR digest guard failure(s) for tag ${tag}: ${summary}`,
      { code, conflicts },
    );
  }

  return { tag, checked: results.length, results };
}

function collectDigestEntries(directory) {
  const entries = {};
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.name.startsWith('.')) continue;
      const fullPath = join(dir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
      } else if (item.isFile() && item.name.endsWith('.json')) {
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
        if (!parsed?.image || !parsed?.digest) {
          throw new Error(`Invalid digest entry JSON in ${fullPath}`);
        }
        if (Object.hasOwn(entries, parsed.image)) {
          throw new Error(`Duplicate digest entry for service ${parsed.image}`);
        }
        entries[parsed.image] = assertValidDigest(parsed.digest, `digest for ${parsed.image}`);
      }
    }
  };
  walk(directory);
  return entries;
}

export function loadImagesFromDigestsDir(directory, registryPrefix = DEFAULT_REGISTRY_PREFIX) {
  const digests = collectDigestEntries(resolve(directory));
  return Object.fromEntries(
    IMAGE_NAMES.map((service) => {
      if (!Object.hasOwn(digests, service)) {
        throw new Error(`Missing digest JSON for required service: ${service}`);
      }
      return [service, `${registryPrefix}/${service}@${digests[service]}`];
    }),
  );
}

function normalizePinnedImages(imagesByService, {
  requiredServices = IMAGE_NAMES,
  expectedRegistryPrefix = DEFAULT_REGISTRY_PREFIX,
} = {}) {
  if (!imagesByService || typeof imagesByService !== 'object' || Array.isArray(imagesByService)) {
    throw new Error('imagesByService must be a plain object');
  }
  const requiredSet = new Set(requiredServices);
  const actualKeys = Object.keys(imagesByService);
  for (const key of actualKeys) {
    if (!requiredSet.has(key)) {
      throw new Error(`Unexpected extra service in pinned Compose map: ${key}`);
    }
  }
  const normalized = {};
  for (const service of requiredServices) {
    if (!Object.hasOwn(imagesByService, service)) {
      throw new Error(`Missing required service in pinned Compose map: ${service}`);
    }
    const rawRef = imagesByService[service];
    const parsed = parseImageReference(rawRef, { requireDigest: true, forbidLatest: true });
    if (expectedRegistryPrefix) {
      const expectedRepo = `${expectedRegistryPrefix}/${service}`;
      if (parsed.repository !== expectedRepo) {
        throw new Error(
          `Service ${service} must reference ${expectedRepo}@sha256:<hex>, got ${rawRef}`,
        );
      }
    }
    normalized[service] = rawRef;
  }
  return normalized;
}

/**
 * Deterministically renders a Docker Compose override YAML pinning every
 * canonical platform service to `ghcr.io/kb-labs-team/<service>@sha256:<hex>`.
 */
export function renderPinnedComposeOverride(imagesByService, options = {}) {
  const requiredServices = options.requiredServices ?? IMAGE_NAMES;
  const normalized = normalizePinnedImages(imagesByService, {
    requiredServices,
    expectedRegistryPrefix: options.expectedRegistryPrefix ?? DEFAULT_REGISTRY_PREFIX,
  });

  const lines = [
    '# Auto-generated digest-pinned Compose override.',
    '# Do not edit manually; regenerate from a verified platform-images.json manifest.',
    'services:',
  ];
  for (const service of requiredServices) {
    lines.push(`  ${service}:`);
    lines.push(`    image: ${normalized[service]}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Strictly validates a rendered digest-pinned Compose YAML file.
 * Rejects unpinned tags, `:latest`, `${...}` placeholders, malformed digests,
 * wrong registry prefixes, duplicates, missing services, and extra services.
 */
export function validatePinnedComposeYaml(yamlText, {
  requiredServices = IMAGE_NAMES,
  expectedRegistryPrefix = DEFAULT_REGISTRY_PREFIX,
} = {}) {
  if (typeof yamlText !== 'string' || yamlText.trim().length === 0) {
    throw new Error('Pinned Compose YAML is empty');
  }
  const lines = yamlText.split(/\r?\n/);
  const servicesIdx = lines.findIndex((line) => line === 'services:');
  if (servicesIdx === -1) {
    throw new Error('Pinned Compose YAML is missing top-level "services:" block');
  }

  const images = {};
  let currentService = null;
  for (let i = servicesIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (/^[A-Za-z0-9_-]+:/.test(line)) break;

    const svcMatch = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (svcMatch) {
      currentService = svcMatch[1];
      if (Object.hasOwn(images, currentService)) {
        throw new Error(`Duplicate service entry in pinned Compose YAML: ${currentService}`);
      }
      continue;
    }

    const imgMatch = /^    image:\s*(.+?)\s*$/.exec(line);
    if (imgMatch) {
      if (!currentService) {
        throw new Error(`Orphan image entry in pinned Compose YAML: ${line}`);
      }
      if (Object.hasOwn(images, currentService)) {
        throw new Error(`Duplicate image entry for service ${currentService}`);
      }
      let ref = imgMatch[1];
      if ((ref.startsWith('"') && ref.endsWith('"')) || (ref.startsWith("'") && ref.endsWith("'"))) {
        ref = ref.slice(1, -1);
      }
      images[currentService] = ref;
    }
  }

  const normalized = normalizePinnedImages(images, { requiredServices, expectedRegistryPrefix });
  return {
    valid: true,
    services: [...requiredServices],
    images: normalized,
  };
}

function parseFlags(argv, allowedFlags, booleanFlags = new Set()) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!allowedFlags.has(token)) {
      throw new Error(`Unknown argument: ${token}`);
    }
    const key = allowedFlags.get(token);
    if (Object.hasOwn(options, key)) {
      throw new Error(`Duplicate argument: ${token}`);
    }
    if (booleanFlags.has(token)) {
      options[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${token}`);
    }
    options[key] = value;
    i += 1;
  }
  return options;
}

async function main(argv) {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'check-tag') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--image', 'image'],
        ['--tag', 'tag'],
        ['--digest', 'digest'],
        ['--expected-revision', 'expectedRevision'],
        ['--fail-if-exists', 'failIfExists'],
        ['--require-exists', 'requireExists'],
      ]),
      new Set(['--fail-if-exists', '--require-exists']),
    );
    if (!flags.image || !flags.tag) {
      throw new Error('Usage: ghcr-digest-guard.mjs check-tag --image <repo> --tag <ver> (--digest <sha256:...> | --expected-revision <sha> | --fail-if-exists) [--require-exists]');
    }
    const result = await checkTagDigestGuard({
      image: flags.image,
      tag: flags.tag,
      expectedDigest: flags.digest ?? null,
      expectedRevision: flags.expectedRevision ?? null,
      failIfExists: Boolean(flags.failIfExists),
      requireExists: Boolean(flags.requireExists),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (subcommand === 'check-manifest') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--manifest', 'manifest'],
        ['--compose', 'compose'],
        ['--tag', 'tag'],
        ['--fail-if-exists', 'failIfExists'],
        ['--require-exists', 'requireExists'],
      ]),
      new Set(['--fail-if-exists', '--require-exists']),
    );
    if ((!flags.manifest && !flags.compose) || !flags.tag) {
      throw new Error('Usage: ghcr-digest-guard.mjs check-manifest (--manifest <platform-images.json> | --compose <docker-compose.pinned.yml>) --tag <ver> [--fail-if-exists | --require-exists]');
    }
    const images = flags.manifest
      ? JSON.parse(readFileSync(resolve(flags.manifest), 'utf8')).images
      : validatePinnedComposeYaml(readFileSync(resolve(flags.compose), 'utf8')).images;
    const result = await checkBatchTagDigestGuard({
      images,
      tag: flags.tag,
      failIfExists: Boolean(flags.failIfExists),
      requireExists: Boolean(flags.requireExists),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (subcommand === 'render-compose') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--manifest', 'manifest'],
        ['--digests-dir', 'digestsDir'],
        ['--out', 'out'],
        ['--registry-prefix', 'registryPrefix'],
      ]),
    );
    if ((!flags.manifest && !flags.digestsDir) || !flags.out) {
      throw new Error('Usage: ghcr-digest-guard.mjs render-compose (--manifest <platform-images.json> | --digests-dir <dir>) --out <docker-compose.pinned.yml>');
    }
    const registryPrefix = flags.registryPrefix ?? DEFAULT_REGISTRY_PREFIX;
    const images = flags.manifest
      ? JSON.parse(readFileSync(resolve(flags.manifest), 'utf8')).images
      : loadImagesFromDigestsDir(flags.digestsDir, registryPrefix);
    const yaml = renderPinnedComposeOverride(images, {
      expectedRegistryPrefix: registryPrefix,
    });
    const outPath = resolve(flags.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, yaml, 'utf8');
    validatePinnedComposeYaml(yaml, {
      expectedRegistryPrefix: registryPrefix,
    });
    return;
  }

  if (subcommand === 'validate-compose') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--file', 'file'],
        ['--registry-prefix', 'registryPrefix'],
      ]),
    );
    if (!flags.file) {
      throw new Error('Usage: ghcr-digest-guard.mjs validate-compose --file <docker-compose.pinned.yml>');
    }
    const yaml = readFileSync(resolve(flags.file), 'utf8');
    const result = validatePinnedComposeYaml(yaml, {
      expectedRegistryPrefix: flags.registryPrefix ?? DEFAULT_REGISTRY_PREFIX,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  throw new Error(
    `Unknown subcommand: ${subcommand ?? '(missing)'}. Expected check-tag, check-manifest, render-compose, or validate-compose.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
