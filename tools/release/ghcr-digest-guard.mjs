#!/usr/bin/env node
/**
 * GHCR immutable version-tag digest guard and digest-pinned Compose manifest tool.
 *
 * - Fails closed if an immutable version tag already exists in GHCR with a
 *   different digest (never silently overwrites an immutable tag).
 * - Renders and strictly validates a Docker Compose override pinning all 8
 *   canonical platform services to `ghcr.io/kb-labs-team/<service>@sha256:<hex>`.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';

export const DEFAULT_REGISTRY_PREFIX = 'ghcr.io/kb-labs-team';
export const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const IMAGE_NAME_RE = /^[a-z0-9][a-z0-9._/-]*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const NOT_FOUND_RE = /\b(manifest unknown|name unknown|not found|404)\b/i;

export class DigestConflictError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DigestConflictError';
    this.code = details.code ?? 'GHCR_DIGEST_CONFLICT';
    this.ref = details.ref ?? null;
    this.expectedDigest = details.expectedDigest ?? null;
    this.existingDigest = details.existingDigest ?? null;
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
 * Verifies an immutable version tag in GHCR either does not exist yet or points
 * to the EXACT expected candidate digest. Fails closed on any conflict or error.
 */
export async function checkTagDigestGuard({
  image,
  tag,
  expectedDigest = null,
  failIfExists = false,
  resolveExistingDigest = defaultResolveExistingDigest,
} = {}) {
  if (typeof image !== 'string' || !image.trim() || image.includes('@')) {
    throw new Error(`Invalid image repository: ${JSON.stringify(image)}`);
  }
  const parsedBase = parseImageReference(image);
  if (parsedBase.tag !== null || parsedBase.digest !== null) {
    throw new Error(`Image argument must not include a tag or digest: ${image}`);
  }
  assertImmutableTag(tag);
  if (!failIfExists) {
    assertValidDigest(expectedDigest, 'expectedDigest');
  } else if (expectedDigest !== null) {
    assertValidDigest(expectedDigest, 'expectedDigest');
  }

  const ref = `${parsedBase.repository}:${tag}`;
  const existingDigest = await resolveExistingDigest(ref);
  if (existingDigest === null) {
    return {
      status: 'absent',
      ref,
      expectedDigest,
      existingDigest: null,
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
    const summary = conflicts.map((c) => `${c.ref} (existing=${c.existingDigest}, expected=${c.expectedDigest})`).join('; ');
    throw new DigestConflictError(
      `GHCR digest conflict(s) detected for tag ${tag}: ${summary}`,
      {
        code: conflicts.every((c) => c.code === 'GHCR_TAG_ALREADY_EXISTS')
          ? 'GHCR_TAG_ALREADY_EXISTS'
          : 'GHCR_DIGEST_CONFLICT',
        conflicts,
      },
    );
  }

  return { tag, checked: results.length, results };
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
        ['--fail-if-exists', 'failIfExists'],
      ]),
      new Set(['--fail-if-exists']),
    );
    if (!flags.image || !flags.tag) {
      throw new Error('Usage: ghcr-digest-guard.mjs check-tag --image <repo> --tag <ver> (--digest <sha256:...> | --fail-if-exists)');
    }
    const result = await checkTagDigestGuard({
      image: flags.image,
      tag: flags.tag,
      expectedDigest: flags.digest ?? null,
      failIfExists: Boolean(flags.failIfExists),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (subcommand === 'check-manifest') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--manifest', 'manifest'],
        ['--tag', 'tag'],
        ['--fail-if-exists', 'failIfExists'],
      ]),
      new Set(['--fail-if-exists']),
    );
    if (!flags.manifest || !flags.tag) {
      throw new Error('Usage: ghcr-digest-guard.mjs check-manifest --manifest <platform-images.json> --tag <ver> [--fail-if-exists]');
    }
    const manifest = JSON.parse(readFileSync(resolve(flags.manifest), 'utf8'));
    const result = await checkBatchTagDigestGuard({
      images: manifest.images,
      tag: flags.tag,
      failIfExists: Boolean(flags.failIfExists),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (subcommand === 'render-compose') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--manifest', 'manifest'],
        ['--out', 'out'],
        ['--registry-prefix', 'registryPrefix'],
      ]),
    );
    if (!flags.manifest || !flags.out) {
      throw new Error('Usage: ghcr-digest-guard.mjs render-compose --manifest <platform-images.json> --out <docker-compose.pinned.yml>');
    }
    const manifest = JSON.parse(readFileSync(resolve(flags.manifest), 'utf8'));
    const yaml = renderPinnedComposeOverride(manifest.images, {
      expectedRegistryPrefix: flags.registryPrefix ?? DEFAULT_REGISTRY_PREFIX,
    });
    const outPath = resolve(flags.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, yaml, 'utf8');
    validatePinnedComposeYaml(yaml, {
      expectedRegistryPrefix: flags.registryPrefix ?? DEFAULT_REGISTRY_PREFIX,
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
