#!/usr/bin/env node
/**
 * 2-Phase Atomic Promotion & Fast (< 2 min) Reversible Pointer Rollback.
 *
 * Coordinates all 4 public release pointers:
 *   1. `binaries` (`binaries-<channel>/channel.json` via GitHub Releases)
 *   2. `npm` (`latest` / `canary` dist-tag via npm registry)
 *   3. `api` (`api.kblabs.ru/releases/<channel>` payload via HTTP GET/PUT)
 *   4. `ghcr` (`:latest` / `:canary` image tags across all 8 canonical services)
 *
 * Phase 1 (Pre-flight, zero mutations):
 *   Deep-validate all 4 previous pointers, verify all 4 immutable candidate
 *   targets exist and match expected version/tag/digests, and durably persist a
 *   `kb.release-pointer-snapshot/1` JSON BEFORE the first live write.
 *
 * Phase 2 (Promote & 4-way Parity):
 *   Advance pointers in order `npm -> ghcr -> api -> binaries` (binaries always
 *   last), then read back live state and verify 4-way parity. On ANY update
 *   failure or parity mismatch, automatically roll back from the snapshot and
 *   derive `restoredPointers` / `failedPointers` strictly from live readback.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';
import {
  assertValidDigest,
  checkBatchTagDigestGuard,
  defaultResolveExistingDigest,
} from './ghcr-digest-guard.mjs';
import {
  RELEASE_TRAIN_ROLLBACK_SCHEMA,
  assertValidRollbackReceipt,
} from '../../scripts/release/release-train-manifest.mjs';

export const SNAPSHOT_SCHEMA = 'kb.release-pointer-snapshot/1';
export const PROMOTION_RESULT_SCHEMA = 'kb.release-atomic-promotion/1';
export const ROLLBACK_SLA_MS = 120_000;
export const POINTER_NAMES = Object.freeze(['binaries', 'npm', 'api', 'ghcr']);
export const PROMOTION_ORDER = Object.freeze(['npm', 'ghcr', 'api', 'binaries']);
export const ROLLBACK_ORDER = Object.freeze(['binaries', 'api', 'ghcr', 'npm']);

const DEFAULT_REPO = 'kb-labs-team/kb-labs';
const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
const DEFAULT_API_URL = 'https://api.kblabs.ru';
const DEFAULT_NPM_PACKAGES = Object.freeze(['@kb-labs/cli-bin']);

const POINTER_TO_TRACK = Object.freeze({
  binaries: 'platform',
  api: 'platform',
  npm: 'platform',
  ghcr: 'images',
});

const POINTER_ROLLBACK_ACTION = Object.freeze({
  binaries: 'restore-binaries-channel',
  api: 'restore-api-stable-payload',
  npm: 'restore-npm-latest',
  ghcr: 'restore-ghcr-latest',
});

function normalizeSha256Digest(raw, label = 'digest') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected sha256 digest string`);
  }
  const trimmed = raw.trim();
  const withPrefix = /^[a-f0-9]{64}$/.test(trimmed) ? `sha256:${trimmed}` : trimmed;
  return assertValidDigest(withPrefix, label);
}

function stripSha256Prefix(digest) {
  return normalizeSha256Digest(digest).slice('sha256:'.length);
}

function versionFromReleaseTag(tag) {
  if (typeof tag !== 'string') return null;
  const match = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:-binaries)?$/.exec(tag.trim());
  return match ? match[1] : null;
}

function validateDigestMap(digests, label = 'imageDigests') {
  if (!digests || typeof digests !== 'object' || Array.isArray(digests)) {
    throw new Error(`${label} must be an object covering all ${IMAGE_NAMES.length} canonical services`);
  }
  const normalized = {};
  for (const name of IMAGE_NAMES) {
    if (!Object.hasOwn(digests, name)) {
      throw new Error(`${label} is missing digest for service ${name}`);
    }
    normalized[name] = normalizeSha256Digest(digests[name], `${label}.${name}`);
  }
  for (const name of Object.keys(digests)) {
    if (!IMAGE_NAMES.includes(name)) {
      throw new Error(`${label} contains unexpected service ${name}`);
    }
  }
  return normalized;
}

/**
 * Deep-validates all 4 public pointers so recovery snapshots are guaranteed usable.
 */
export function validatePointersState(pointers, label = 'pointers') {
  if (!pointers || typeof pointers !== 'object' || Array.isArray(pointers)) {
    throw new Error(`${label} must be an object`);
  }
  for (const name of POINTER_NAMES) {
    if (!pointers[name] || typeof pointers[name] !== 'object' || Array.isArray(pointers[name])) {
      throw new Error(`${label}.${name} is missing or not an object`);
    }
  }
  if (typeof pointers.binaries.tag !== 'string' || !pointers.binaries.tag.trim()) {
    throw new Error(`${label}.binaries.tag is required`);
  }
  if (typeof pointers.binaries.version !== 'string' || !pointers.binaries.version.trim()) {
    throw new Error(`${label}.binaries.version is required`);
  }
  const binariesDigest = normalizeSha256Digest(pointers.binaries.indexDigest, `${label}.binaries.indexDigest`);

  if (typeof pointers.npm.version !== 'string' || !pointers.npm.version.trim()) {
    throw new Error(`${label}.npm.version is required`);
  }

  if (typeof pointers.api.version !== 'string' || !pointers.api.version.trim()) {
    throw new Error(`${label}.api.version is required`);
  }
  if (typeof pointers.api.releaseTag !== 'string' || !pointers.api.releaseTag.trim()) {
    throw new Error(`${label}.api.releaseTag is required`);
  }
  const apiDigest = normalizeSha256Digest(pointers.api.indexDigest, `${label}.api.indexDigest`);

  if (typeof pointers.ghcr.version !== 'string' || !pointers.ghcr.version.trim()) {
    throw new Error(`${label}.ghcr.version is required`);
  }
  const ghcrDigests = validateDigestMap(pointers.ghcr.digests, `${label}.ghcr.digests`);

  return {
    binaries: {
      tag: pointers.binaries.tag,
      version: pointers.binaries.version,
      indexDigest: binariesDigest,
      ...(pointers.binaries.candidateId ? { candidateId: pointers.binaries.candidateId } : {}),
    },
    npm: {
      version: pointers.npm.version,
      tag: pointers.npm.tag ?? 'latest',
      ...(pointers.npm.packages ? { packages: structuredClone(pointers.npm.packages) } : {}),
    },
    api: {
      version: pointers.api.version,
      releaseTag: pointers.api.releaseTag,
      indexDigest: apiDigest,
    },
    ghcr: {
      version: pointers.ghcr.version,
      digests: ghcrDigests,
    },
  };
}

function validateTarget(target) {
  if (!target || typeof target !== 'object') {
    throw new Error('Promotion target must be an object');
  }
  if (typeof target.version !== 'string' || !target.version.trim()) {
    throw new Error('Promotion target requires version');
  }
  if (target.channel !== 'stable' && target.channel !== 'canary') {
    throw new Error(`Promotion target channel must be "stable" or "canary", got ${JSON.stringify(target.channel)}`);
  }
  const releaseTag = target.releaseTag ?? `v${target.version}-binaries`;
  const indexDigest = normalizeSha256Digest(target.indexDigest, 'target.indexDigest');
  const imageDigests = validateDigestMap(target.imageDigests, 'target.imageDigests');
  return {
    ...target,
    releaseTag,
    indexDigest,
    imageDigests,
  };
}

function sanitizeSafeId(value, fallback) {
  if (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    return value;
  }
  return fallback;
}

export function validateSnapshot(snapshot, { allowSimulated = false } = {}) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Rollback snapshot must be an object');
  }
  if (snapshot.schema !== SNAPSHOT_SCHEMA) {
    throw new Error(`Invalid rollback snapshot schema: ${JSON.stringify(snapshot.schema)}`);
  }
  if (snapshot.simulated === true && !allowSimulated) {
    throw new Error('Refusing to use a simulated dry-run snapshot for live rollback/recovery');
  }
  if (snapshot.channel !== 'stable' && snapshot.channel !== 'canary') {
    throw new Error(`Invalid rollback snapshot channel: ${JSON.stringify(snapshot.channel)}`);
  }
  const previous = validatePointersState(snapshot.previous, 'snapshot.previous');
  return { ...snapshot, previous };
}

function persistSnapshotDurably(snapshotPath, snapshot) {
  const resolved = resolve(snapshotPath);
  mkdirSync(dirname(resolved), { recursive: true });
  const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
  const fd = openSync(resolved, 'w', 0o600);
  try {
    writeSync(fd, payload, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Checks whether a single pointer's live readback matches its expected state.
 */
function pointerMatches(name, livePointer, expected) {
  if (!livePointer || typeof livePointer !== 'object') {
    return { ok: false, reason: `${name} pointer is missing` };
  }
  const expectedVersion = expected.version;
  const expectedTag = expected.releaseTag ?? expected.tag ?? `v${expectedVersion}-binaries`;
  const expectedIndexDigest = expected.indexDigest ? normalizeSha256Digest(expected.indexDigest) : null;
  const expectedImageDigests = expected.imageDigests ?? expected.digests ?? null;

  if (name === 'binaries') {
    const reasons = [];
    if (livePointer.version !== expectedVersion) reasons.push(`binaries.version=${livePointer.version} != ${expectedVersion}`);
    if (livePointer.tag !== expectedTag) reasons.push(`binaries.tag=${livePointer.tag} != ${expectedTag}`);
    if (expectedIndexDigest && livePointer.indexDigest !== expectedIndexDigest) {
      reasons.push(`binaries.indexDigest=${livePointer.indexDigest} != ${expectedIndexDigest}`);
    }
    return { ok: reasons.length === 0, reason: reasons.join('; ') };
  }
  if (name === 'npm') {
    const ok = livePointer.version === expectedVersion;
    return { ok, reason: ok ? '' : `npm.version=${livePointer.version} != ${expectedVersion}` };
  }
  if (name === 'api') {
    const reasons = [];
    if (livePointer.version !== expectedVersion) reasons.push(`api.version=${livePointer.version} != ${expectedVersion}`);
    if (livePointer.releaseTag !== expectedTag) reasons.push(`api.releaseTag=${livePointer.releaseTag} != ${expectedTag}`);
    if (expectedIndexDigest && livePointer.indexDigest !== expectedIndexDigest) {
      reasons.push(`api.indexDigest=${livePointer.indexDigest} != ${expectedIndexDigest}`);
    }
    return { ok: reasons.length === 0, reason: reasons.join('; ') };
  }
  if (name === 'ghcr') {
    const reasons = [];
    if (livePointer.version !== expectedVersion) {
      reasons.push(`ghcr.version=${livePointer.version} != ${expectedVersion}`);
    }
    if (expectedImageDigests) {
      for (const svc of IMAGE_NAMES) {
        const actual = livePointer.digests?.[svc];
        const want = expectedImageDigests[svc];
        if (actual !== want) {
          reasons.push(`ghcr.digests.${svc}=${actual ?? 'missing'} != ${want}`);
        }
      }
    }
    return { ok: reasons.length === 0, reason: reasons.join('; ') };
  }
  return { ok: false, reason: `unknown pointer ${name}` };
}

/**
 * Verifies 4-way pointer parity across `binaries`, `npm`, `api`, and `ghcr`.
 */
export function verifyFourWayParity(pointers, expected) {
  const mismatches = [];
  if (!pointers || typeof pointers !== 'object') {
    return { ok: false, mismatches: ['pointers object is missing'] };
  }
  for (const name of POINTER_NAMES) {
    const check = pointerMatches(name, pointers[name], expected);
    if (!check.ok && check.reason) {
      mismatches.push(check.reason);
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

function buildExpectedForSinglePointerRollback(name, previous) {
  if (name === 'binaries') {
    return {
      version: previous.binaries.version,
      releaseTag: previous.binaries.tag,
      indexDigest: previous.binaries.indexDigest,
    };
  }
  if (name === 'npm') {
    return { version: previous.npm.version };
  }
  if (name === 'api') {
    return {
      version: previous.api.version,
      releaseTag: previous.api.releaseTag,
      indexDigest: previous.api.indexDigest,
    };
  }
  return {
    version: previous.ghcr.version,
    imageDigests: previous.ghcr.digests,
  };
}

function buildPointerExpectedFromPrevious(previous) {
  return {
    version: previous.binaries.version,
    releaseTag: previous.binaries.tag,
    indexDigest: previous.binaries.indexDigest,
    imageDigests: previous.ghcr.digests,
  };
}

function buildPointerValueForRollback(name, previous) {
  if (name === 'binaries') {
    return {
      version: previous.binaries.version,
      releaseTag: previous.binaries.tag,
      tag: previous.binaries.tag,
      indexDigest: previous.binaries.indexDigest,
      ...(previous.binaries.candidateId ? { candidateId: previous.binaries.candidateId } : {}),
    };
  }
  if (name === 'npm') {
    return {
      version: previous.npm.version,
      tag: previous.npm.tag ?? 'latest',
      ...(previous.npm.packages ? { packages: structuredClone(previous.npm.packages) } : {}),
    };
  }
  if (name === 'api') {
    return {
      version: previous.api.version,
      releaseTag: previous.api.releaseTag,
      indexDigest: previous.api.indexDigest,
    };
  }
  return {
    version: previous.ghcr.version,
    digests: structuredClone(previous.ghcr.digests),
    imageDigests: structuredClone(previous.ghcr.digests),
  };
}

/**
 * Reverts all 4 pointers from a captured `kb.release-pointer-snapshot/1` JSON,
 * reads back live state to determine TRUE restoration status, enforces
 * `< 120_000 ms` SLA separately from restoration completeness, and emits a
 * validated `kb.release-train-rollback/1` receipt.
 */
export async function rollbackFromSnapshot({
  snapshot,
  adapter,
  reason = 'Automated pointer rollback',
  trainId = null,
  targetTrainId = null,
  snapshotPath = null,
  allowSimulated = false,
  slaMs = ROLLBACK_SLA_MS,
  now = () => performance.now(),
} = {}) {
  const validated = validateSnapshot(snapshot, { allowSimulated });
  const startMs = now();
  const writeErrors = new Map();

  for (const name of ROLLBACK_ORDER) {
    try {
      await adapter.updatePointer(name, buildPointerValueForRollback(name, validated.previous));
    } catch (error) {
      writeErrors.set(name, error instanceof Error ? error.message : String(error));
    }
  }

  let livePointers = null;
  let readbackError = null;
  try {
    livePointers = await adapter.readCurrentPointers();
  } catch (error) {
    readbackError = error instanceof Error ? error.message : String(error);
  }

  // Derive restoredPointers / failedPointers strictly from VERIFIED READBACK.
  const restoredPointers = [];
  const failedPointers = [];
  const compensatedTracks = [];
  const errors = [];

  for (const name of ROLLBACK_ORDER) {
    const writeErr = writeErrors.get(name);
    if (readbackError) {
      const msg = writeErr ? `write=${writeErr}; readback=${readbackError}` : `readback=${readbackError}`;
      failedPointers.push({ pointer: name, error: msg });
      errors.push(`${name}: ${msg}`);
      compensatedTracks.push({
        track: POINTER_TO_TRACK[name],
        action: POINTER_ROLLBACK_ACTION[name],
        status: 'failed',
      });
      continue;
    }

    const expected = buildExpectedForSinglePointerRollback(name, validated.previous);
    const verified = pointerMatches(name, livePointers?.[name], expected);
    if (verified.ok) {
      restoredPointers.push(name);
      compensatedTracks.push({
        track: POINTER_TO_TRACK[name],
        action: POINTER_ROLLBACK_ACTION[name],
        status: 'restored',
      });
    } else {
      const msg = writeErr ? `write=${writeErr}; verify=${verified.reason}` : `verify=${verified.reason}`;
      failedPointers.push({ pointer: name, error: msg });
      errors.push(`${name}: ${msg}`);
      compensatedTracks.push({
        track: POINTER_TO_TRACK[name],
        action: POINTER_ROLLBACK_ACTION[name],
        status: 'failed',
      });
    }
  }

  const parity = livePointers
    ? verifyFourWayParity(livePointers, buildPointerExpectedFromPrevious(validated.previous))
    : { ok: false, mismatches: [`readCurrentPointers failed: ${readbackError}`] };

  if (!parity.ok && readbackError === null) {
    errors.push(...parity.mismatches.map((m) => `parity: ${m}`));
  }

  const restorationComplete = failedPointers.length === 0 && parity.ok;
  const elapsedMs = Math.max(0, Math.round(now() - startMs));
  const slaMet = elapsedMs < slaMs;
  const slaExceeded = !slaMet;

  let status;
  let receiptStatus;
  if (restorationComplete) {
    status = slaMet ? 'completed' : 'completed-sla-exceeded';
    receiptStatus = 'completed';
  } else if (restoredPointers.length === 0) {
    status = 'failed';
    receiptStatus = 'failed';
  } else {
    status = 'partial';
    receiptStatus = 'partial';
  }

  const receipt = {
    schema: RELEASE_TRAIN_ROLLBACK_SCHEMA,
    receiptId: sanitizeSafeId(`rb-${validated.snapshotId}`, `rb-${Date.now()}`),
    trainId: sanitizeSafeId(trainId, `platform-${validated.targetVersion}`),
    targetTrainId: targetTrainId ? sanitizeSafeId(targetTrainId, null) : null,
    channel: validated.channel,
    status: receiptStatus,
    executedAt: new Date().toISOString(),
    reason,
    restoredPointers: Object.fromEntries(
      restoredPointers.map((name) => [name, validated.previous[name].version ?? validated.previous[name].tag]),
    ),
    compensatedTracks,
    retainedImmutableArtifacts: true,
    ...(errors.length > 0 ? { errors } : {}),
  };
  assertValidRollbackReceipt(receipt);

  return {
    status,
    ok: restorationComplete && slaMet,
    restorationComplete,
    slaMet,
    withinSla: slaMet,
    slaExceeded,
    elapsedMs,
    slaMs,
    restoredPointers,
    failedPointers,
    parity,
    errors,
    snapshotPath,
    receipt,
  };
}

/**
 * 2-Phase Atomic Promotion across `binaries`, `npm`, `api`, and `ghcr`.
 */
export async function promoteAtomically({
  target,
  adapter,
  snapshotPath = null,
  onSnapshotSaved = null,
  slaMs = ROLLBACK_SLA_MS,
  now = () => performance.now(),
} = {}) {
  const validTarget = validateTarget(target);

  // Phase 1: Stage & Pre-flight Verify (ZERO mutations!)
  let previousPointers;
  try {
    const rawPrevious = await adapter.readCurrentPointers();
    previousPointers = validatePointersState(rawPrevious, 'previous');
  } catch (error) {
    return {
      schema: PROMOTION_RESULT_SCHEMA,
      status: 'aborted-preflight',
      promoted: false,
      mutated: false,
      phase: 1,
      errors: [`Previous pointer state invalid or unreadable: ${error instanceof Error ? error.message : String(error)}`],
      snapshot: null,
      snapshotPath,
      updatedPointers: [],
      parity: null,
      rollback: null,
    };
  }

  const preflight = await adapter.verifyCandidateTargets(validTarget);
  if (!preflight?.ok) {
    return {
      schema: PROMOTION_RESULT_SCHEMA,
      status: 'aborted-preflight',
      promoted: false,
      mutated: false,
      phase: 1,
      errors: preflight?.errors?.length ? [...preflight.errors] : ['Phase 1 pre-flight verification failed'],
      snapshot: null,
      snapshotPath,
      updatedPointers: [],
      parity: null,
      rollback: null,
    };
  }

  // Durably persist recovery snapshot BEFORE any mutation.
  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    snapshotId: sanitizeSafeId(`snap-${validTarget.version}-${Date.now()}`, `snap-${Date.now()}`),
    channel: validTarget.channel,
    simulated: false,
    capturedAt: new Date().toISOString(),
    targetVersion: validTarget.version,
    targetReleaseTag: validTarget.releaseTag,
    targetIndexDigest: validTarget.indexDigest,
    targetImageDigests: structuredClone(validTarget.imageDigests),
    previous: structuredClone(previousPointers),
  };

  if (snapshotPath) {
    try {
      persistSnapshotDurably(snapshotPath, snapshot);
    } catch (error) {
      return {
        schema: PROMOTION_RESULT_SCHEMA,
        status: 'aborted-snapshot-write',
        promoted: false,
        mutated: false,
        phase: 1,
        errors: [`Failed to persist recovery snapshot at ${snapshotPath}: ${error instanceof Error ? error.message : String(error)}`],
        snapshot: null,
        snapshotPath,
        updatedPointers: [],
        parity: null,
        rollback: null,
      };
    }
  }
  if (onSnapshotSaved) {
    await onSnapshotSaved(snapshot);
  }

  // Phase 2: Promote pointers (binaries always advances last) & 4-way parity check.
  const updatedPointers = [];
  let promotionError = null;
  for (const name of PROMOTION_ORDER) {
    try {
      await adapter.updatePointer(name, validTarget);
      updatedPointers.push(name);
    } catch (error) {
      promotionError = `Failed updating pointer "${name}": ${error instanceof Error ? error.message : String(error)}`;
      break;
    }
  }

  let parity = null;
  if (!promotionError) {
    try {
      const livePointers = await adapter.readCurrentPointers();
      parity = verifyFourWayParity(livePointers, validTarget);
      if (!parity.ok) {
        promotionError = `Post-promotion 4-way parity check failed: ${parity.mismatches.join('; ')}`;
      }
    } catch (error) {
      promotionError = `Post-promotion parity read failed: ${error instanceof Error ? error.message : String(error)}`;
      parity = { ok: false, mismatches: [promotionError] };
    }
  }

  if (!promotionError && parity?.ok) {
    return {
      schema: PROMOTION_RESULT_SCHEMA,
      status: 'promoted',
      promoted: true,
      mutated: true,
      phase: 2,
      errors: [],
      snapshot,
      snapshotPath,
      updatedPointers,
      parity,
      rollback: null,
    };
  }

  // Automatic rollback on ANY Phase 2 update failure or parity mismatch.
  const rollback = await rollbackFromSnapshot({
    snapshot,
    adapter,
    reason: promotionError ?? 'Phase 2 failure triggered automatic rollback',
    trainId: validTarget.trainId ?? null,
    targetTrainId: validTarget.previousTrainId ?? null,
    snapshotPath,
    slaMs,
    now,
  });

  // Never misclassify a complete-but-slow rollback as partial/incomplete!
  const status = rollback.restorationComplete
    ? 'rolled-back'
    : 'partial-failure-rollback-incomplete';

  return {
    schema: PROMOTION_RESULT_SCHEMA,
    status,
    promoted: false,
    mutated: true,
    phase: 2,
    error: promotionError,
    errors: [promotionError, ...rollback.errors].filter(Boolean),
    snapshot,
    snapshotPath,
    updatedPointers,
    parity,
    rollback,
  };
}

function defaultExec(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: options.env ?? process.env,
    input: options.input,
  });
  if (res.error) {
    throw new Error(`Failed executing ${cmd} ${args.join(' ')}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim();
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${res.status}): ${stderr}`);
  }
  return (res.stdout ?? '').trim();
}

/**
 * Production pointer adapter reusing existing repository publication mechanisms:
 *   - `binaries`: GitHub Release `binaries-<channel>/channel.json` via `gh`
 *   - `npm`: `npm view` / `npm dist-tag add` using existing `NPM_TOKEN`/`NODE_AUTH_TOKEN`
 *   - `api`: HTTP GET/PUT to `<apiBaseUrl>/releases/<channel>` using Bearer auth
 *   - `ghcr`: `skopeo` (or `docker buildx imagetools`) digest-preserving tag copies
 */
export function createProductionPointerAdapter({
  repository = DEFAULT_REPO,
  registryPrefix = 'ghcr.io/kb-labs-team',
  channel = 'stable',
  npmRegistry = DEFAULT_NPM_REGISTRY,
  npmPackages = DEFAULT_NPM_PACKAGES,
  apiBaseUrl = DEFAULT_API_URL,
  env = process.env,
  exec = defaultExec,
  fetchImpl = globalThis.fetch,
  resolveExistingDigest = defaultResolveExistingDigest,
} = {}) {
  const distTag = channel === 'stable' ? 'latest' : 'canary';
  const ghcrTag = channel === 'stable' ? 'latest' : 'canary';
  const channelRelease = `binaries-${channel}`;
  const cleanApiBase = apiBaseUrl.replace(/\/+$/, '');
  const apiEndpoint = `${cleanApiBase}/releases/${channel}`;

  const requireTokenForNpmWrite = () => {
    const token = env.NPM_TOKEN ?? env.NODE_AUTH_TOKEN ?? '';
    if (!token) {
      throw new Error('NPM_TOKEN or NODE_AUTH_TOKEN is required to mutate npm dist-tags');
    }
    return token;
  };

  const withNpmConfig = (token, fn) => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-npm-promote-'));
    try {
      const npmrc = join(dir, '.npmrc');
      const host = new URL(npmRegistry).host;
      writeFileSync(npmrc, `//${host}/:_authToken=${token}\nregistry=${npmRegistry}\n`, { mode: 0o600 });
      return fn({ ...env, NPM_CONFIG_USERCONFIG: npmrc });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const readBinariesPointer = () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-bin-ptr-'));
    try {
      exec('gh', ['release', 'download', channelRelease, '--repo', repository, '--pattern', 'channel.json', '--dir', dir], { env });
      const raw = JSON.parse(readFileSync(join(dir, 'channel.json'), 'utf8'));
      const version = raw.version ?? versionFromReleaseTag(raw.tag);
      return {
        tag: raw.tag,
        version,
        indexDigest: normalizeSha256Digest(raw.indexDigest, 'binaries.channel.indexDigest'),
        ...(raw.candidateId ? { candidateId: raw.candidateId } : {}),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const readNpmPointer = () => {
    const versions = {};
    for (const pkg of npmPackages) {
      const raw = exec('npm', ['view', pkg, 'dist-tags', '--json', '--registry', npmRegistry], { env });
      const tags = JSON.parse(raw || '{}');
      versions[pkg] = tags[distTag] ?? null;
    }
    const first = npmPackages[0];
    return {
      version: versions[first],
      tag: distTag,
      packages: versions,
    };
  };

  const readApiPointer = async () => {
    const res = await fetchImpl(apiEndpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`GET ${apiEndpoint} failed with HTTP ${res.status}`);
    }
    const body = await res.json();
    const version = body.version ?? versionFromReleaseTag(body.releaseTag ?? body.tag);
    return {
      version,
      releaseTag: body.releaseTag ?? body.tag,
      indexDigest: normalizeSha256Digest(body.indexDigest, 'api.indexDigest'),
    };
  };

  const readGhcrPointer = async () => {
    const digests = {};
    let resolvedVersion = null;
    for (const service of IMAGE_NAMES) {
      const ref = `${registryPrefix}/${service}:${ghcrTag}`;
      const digest = await resolveExistingDigest(ref);
      if (!digest) {
        throw new Error(`GHCR mutable tag not found: ${ref}`);
      }
      digests[service] = normalizeSha256Digest(digest, `ghcr.${service}`);
    }
    // Derive ghcr pointer version from OCI version label of the first service when available.
    try {
      const cfgRaw = exec('skopeo', ['inspect', '--config', `docker://${registryPrefix}/${IMAGE_NAMES[0]}:${ghcrTag}`], { env });
      const cfg = JSON.parse(cfgRaw || '{}');
      resolvedVersion = cfg?.config?.Labels?.['org.opencontainers.image.version'] ?? null;
    } catch {
      resolvedVersion = null;
    }
    if (!resolvedVersion) {
      // Fallback: match against API / binaries version only if caller provided one; otherwise read docker inspect.
      try {
        const cfgRaw = exec(
          'docker',
          ['buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', `${registryPrefix}/${IMAGE_NAMES[0]}:${ghcrTag}`],
          { env },
        );
        const cfg = JSON.parse(cfgRaw || '{}');
        resolvedVersion = cfg?.config?.Labels?.['org.opencontainers.image.version'] ?? null;
      } catch {
        resolvedVersion = null;
      }
    }
    return { version: resolvedVersion ?? 'unknown', digests };
  };

  return {
    async readCurrentPointers() {
      const binaries = readBinariesPointer();
      const npm = readNpmPointer();
      const api = await readApiPointer();
      const ghcr = await readGhcrPointer();
      if (ghcr.version === 'unknown' && binaries?.version) {
        ghcr.version = binaries.version;
      }
      return { binaries, npm, api, ghcr };
    },

    async verifyCandidateTargets(target) {
      const errors = [];
      const verified = [];

      // 1. Verify binaries immutable release exists and release-index.json digest matches.
      try {
        const dir = mkdtempSync(join(tmpdir(), 'kb-bin-verify-'));
        try {
          exec('gh', ['release', 'download', target.releaseTag, '--repo', repository, '--pattern', 'release-index.json', '--dir', dir], { env });
          const actualDigest = `sha256:${createHash('sha256').update(readFileSync(join(dir, 'release-index.json'))).digest('hex')}`;
          if (actualDigest !== target.indexDigest) {
            errors.push(`binaries: ${target.releaseTag}/release-index.json digest=${actualDigest} != expected=${target.indexDigest}`);
          } else {
            verified.push('binaries');
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch (error) {
        errors.push(`binaries: ${error instanceof Error ? error.message : String(error)}`);
      }

      // 2. Verify every npm package has the immutable target version published.
      try {
        for (const pkg of npmPackages) {
          const out = exec('npm', ['view', `${pkg}@${target.version}`, 'version', '--registry', npmRegistry], { env });
          if (out.trim() !== target.version) {
            throw new Error(`${pkg}@${target.version} returned ${out.trim() || '<empty>'}`);
          }
        }
        verified.push('npm');
      } catch (error) {
        errors.push(`npm: ${error instanceof Error ? error.message : String(error)}`);
      }

      // 3. Verify API endpoint is reachable and healthy before mutating anything.
      try {
        const apiRes = await fetchImpl(apiEndpoint, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });
        if (!apiRes.ok) {
          throw new Error(`GET ${apiEndpoint} returned HTTP ${apiRes.status}`);
        }
        verified.push('api');
      } catch (error) {
        errors.push(`api: ${error instanceof Error ? error.message : String(error)}`);
      }

      // 4. Verify all 8 immutable GHCR version tags exist and match exact candidate digests.
      try {
        const images = Object.fromEntries(
          IMAGE_NAMES.map((svc) => [svc, `${registryPrefix}/${svc}@${target.imageDigests[svc]}`]),
        );
        await checkBatchTagDigestGuard({
          images,
          tag: target.version,
          requireExists: true,
          resolveExistingDigest,
        });
        verified.push('ghcr');
      } catch (error) {
        errors.push(`ghcr: ${error instanceof Error ? error.message : String(error)}`);
      }

      return { ok: errors.length === 0, errors, verified };
    },

    async updatePointer(name, nextValue) {
      if (name === 'npm') {
        const token = requireTokenForNpmWrite();
        const targetTag = nextValue.tag ?? distTag;
        withNpmConfig(token, (npmEnv) => {
          for (const pkg of npmPackages) {
            const ver = nextValue.packages?.[pkg] ?? nextValue.version;
            if (!ver) {
              throw new Error(`No version resolved for npm package ${pkg}`);
            }
            exec('npm', ['dist-tag', 'add', `${pkg}@${ver}`, targetTag, '--registry', npmRegistry], { env: npmEnv });
          }
        });
        return;
      }

      if (name === 'ghcr') {
        const digests = nextValue.imageDigests ?? nextValue.digests;
        for (const service of IMAGE_NAMES) {
          const digest = normalizeSha256Digest(digests[service], `ghcr.${service}`);
          const src = `docker://${registryPrefix}/${service}@${digest}`;
          const dest = `docker://${registryPrefix}/${service}:${ghcrTag}`;
          try {
            exec('skopeo', ['copy', '--all', '--preserve-digests', src, dest], { env });
          } catch {
            exec('docker', ['buildx', 'imagetools', 'create', '-t', `${registryPrefix}/${service}:${ghcrTag}`, `${registryPrefix}/${service}@${digest}`], { env });
          }
        }
        return;
      }

      if (name === 'api') {
        const token = env.API_TOKEN ?? env.GITHUB_TOKEN ?? env.GH_TOKEN ?? '';
        if (!token) {
          throw new Error('GITHUB_TOKEN (or API_TOKEN) is required to update the API release pointer');
        }
        const payload = {
          channel,
          version: nextValue.version,
          releaseTag: nextValue.releaseTag ?? `v${nextValue.version}-binaries`,
          indexDigest: stripSha256Prefix(nextValue.indexDigest),
        };
        const res = await fetchImpl(apiEndpoint, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          const bodyText = await res.text().catch(() => '');
          throw new Error(`PUT ${apiEndpoint} failed with HTTP ${res.status}: ${bodyText.trim()}`);
        }
        return;
      }

      if (name === 'binaries') {
        const dir = mkdtempSync(join(tmpdir(), 'kb-bin-write-'));
        try {
          const pointerFile = join(dir, 'channel.json');
          const tag = nextValue.releaseTag ?? nextValue.tag ?? `v${nextValue.version}-binaries`;
          const payload = {
            schema: 2,
            channel,
            tag,
            version: nextValue.version,
            ...(nextValue.candidateId ? { candidateId: nextValue.candidateId } : {}),
            indexDigest: stripSha256Prefix(nextValue.indexDigest),
          };
          writeFileSync(pointerFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
          try {
            exec('gh', ['release', 'upload', channelRelease, pointerFile, '--repo', repository, '--clobber'], { env });
          } catch {
            exec('gh', [
              'release',
              'create',
              channelRelease,
              pointerFile,
              '--repo',
              repository,
              '--title',
              `KB Labs binaries ${channel} channel`,
              '--notes',
              'Managed by atomic-promote-pointers.mjs after Ring 0 verification.',
            ], { env });
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        return;
      }

      throw new Error(`Unknown pointer name: ${name}`);
    },
  };
}

function parseFlags(argv, valueFlags, booleanFlags = new Set()) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (booleanFlags.has(token)) {
      options[token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
      continue;
    }
    const key = valueFlags.get(token);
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
  return options;
}

function extractDigestMapFromManifest(manifest) {
  const digests = {};
  for (const name of IMAGE_NAMES) {
    const ref = manifest?.images?.[name];
    const prefix = `ghcr.io/kb-labs-team/${name}@`;
    if (typeof ref !== 'string' || !ref.startsWith(prefix)) {
      throw new Error(`Manifest missing valid digest-pinned ref for ${name}: ${JSON.stringify(ref)}`);
    }
    digests[name] = normalizeSha256Digest(ref.slice(prefix.length), `manifest.images.${name}`);
  }
  return digests;
}

function writeJsonIfRequested(path, payload) {
  if (!path) return;
  const resolved = resolve(path);
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function parseNpmPackagesFlag(raw) {
  if (!raw) return [...DEFAULT_NPM_PACKAGES];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error('--npm-packages JSON must be a non-empty array');
    }
    return parsed;
  }
  return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
}

async function main(argv) {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'rollback') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--snapshot', 'snapshot'],
        ['--reason', 'reason'],
        ['--receipt-out', 'receiptOut'],
        ['--report-out', 'reportOut'],
        ['--repo', 'repo'],
        ['--npm-registry', 'npmRegistry'],
        ['--npm-packages', 'npmPackages'],
        ['--api-url', 'apiUrl'],
      ]),
      new Set(['--dry-run']),
    );
    if (!flags.snapshot) {
      throw new Error('Usage: atomic-promote-pointers.mjs rollback --snapshot <snapshot.json> [--reason <text>] [--receipt-out <receipt.json>] [--dry-run]');
    }
    const snapshot = JSON.parse(readFileSync(resolve(flags.snapshot), 'utf8'));
    if (flags.dryRun) {
      const validated = validateSnapshot(snapshot, { allowSimulated: true });
      const result = {
        status: 'dry-run-simulated',
        ok: false,
        simulated: true,
        restorationComplete: false,
        slaMet: false,
        restoredPointers: [],
        failedPointers: [],
        snapshotPath: flags.snapshot,
        receipt: {
          schema: RELEASE_TRAIN_ROLLBACK_SCHEMA,
          receiptId: sanitizeSafeId(`rb-${validated.snapshotId}`, `rb-${Date.now()}`),
          trainId: sanitizeSafeId(`platform-${validated.targetVersion}`, `platform-dry-run`),
          targetTrainId: null,
          channel: validated.channel,
          status: 'completed',
          executedAt: new Date().toISOString(),
          reason: flags.reason ?? 'Dry-run rollback validation (no mutations executed)',
          restoredPointers: {},
          compensatedTracks: ROLLBACK_ORDER.map((name) => ({
            track: POINTER_TO_TRACK[name],
            action: POINTER_ROLLBACK_ACTION[name],
            status: 'skipped',
          })),
          retainedImmutableArtifacts: true,
        },
      };
      assertValidRollbackReceipt(result.receipt);
      writeJsonIfRequested(flags.receiptOut, result.receipt);
      writeJsonIfRequested(flags.reportOut, result);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }

    // Live rollback strictly rejects simulated snapshots!
    validateSnapshot(snapshot, { allowSimulated: false });
    const adapter = createProductionPointerAdapter({
      repository: flags.repo ?? process.env.GITHUB_REPOSITORY ?? DEFAULT_REPO,
      channel: snapshot.channel,
      npmRegistry: flags.npmRegistry ?? DEFAULT_NPM_REGISTRY,
      npmPackages: parseNpmPackagesFlag(flags.npmPackages),
      apiBaseUrl: flags.apiUrl ?? DEFAULT_API_URL,
    });
    const result = await rollbackFromSnapshot({
      snapshot,
      adapter,
      reason: flags.reason ?? 'Operator-initiated pointer rollback',
      snapshotPath: flags.snapshot,
      allowSimulated: false,
    });
    writeJsonIfRequested(flags.receiptOut, result.receipt);
    writeJsonIfRequested(flags.reportOut, result);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (subcommand === 'promote') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--manifest', 'manifest'],
        ['--version', 'version'],
        ['--channel', 'channel'],
        ['--release-tag', 'releaseTag'],
        ['--index-digest', 'indexDigest'],
        ['--snapshot-out', 'snapshotOut'],
        ['--report-out', 'reportOut'],
        ['--repo', 'repo'],
        ['--npm-registry', 'npmRegistry'],
        ['--npm-packages', 'npmPackages'],
        ['--api-url', 'apiUrl'],
      ]),
      new Set(['--dry-run']),
    );
    if (!flags.manifest || !flags.version || !flags.indexDigest) {
      throw new Error('Usage: atomic-promote-pointers.mjs promote --manifest <platform-images.json> --version <ver> --index-digest <sha256:...> [--channel stable|canary] [--release-tag <tag>] [--snapshot-out <path>] [--dry-run]');
    }
    const manifest = JSON.parse(readFileSync(resolve(flags.manifest), 'utf8'));
    const target = validateTarget({
      version: flags.version,
      channel: flags.channel ?? 'stable',
      releaseTag: flags.releaseTag ?? `v${flags.version}-binaries`,
      indexDigest: flags.indexDigest,
      imageDigests: extractDigestMapFromManifest(manifest),
    });

    if (flags.dryRun) {
      const simulatedSnapshot = {
        schema: SNAPSHOT_SCHEMA,
        snapshotId: sanitizeSafeId(`sim-${target.version}-${Date.now()}`, `sim-${Date.now()}`),
        channel: target.channel,
        simulated: true,
        capturedAt: new Date().toISOString(),
        targetVersion: target.version,
        targetReleaseTag: target.releaseTag,
        targetIndexDigest: target.indexDigest,
        targetImageDigests: target.imageDigests,
        previous: {
          binaries: { tag: target.releaseTag, version: target.version, indexDigest: target.indexDigest },
          npm: { version: target.version, tag: target.channel === 'stable' ? 'latest' : 'canary' },
          api: { version: target.version, releaseTag: target.releaseTag, indexDigest: target.indexDigest },
          ghcr: { version: target.version, digests: target.imageDigests },
        },
      };
      if (flags.snapshotOut) {
        persistSnapshotDurably(flags.snapshotOut, simulatedSnapshot);
      }
      const result = {
        schema: PROMOTION_RESULT_SCHEMA,
        status: 'dry-run-simulated',
        promoted: false,
        mutated: false,
        simulated: true,
        phase: 0,
        plannedOrder: [...PROMOTION_ORDER],
        target,
        snapshot: simulatedSnapshot,
        snapshotPath: flags.snapshotOut ?? null,
        errors: [],
      };
      writeJsonIfRequested(flags.reportOut, result);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }

    const adapter = createProductionPointerAdapter({
      repository: flags.repo ?? process.env.GITHUB_REPOSITORY ?? DEFAULT_REPO,
      channel: target.channel,
      npmRegistry: flags.npmRegistry ?? DEFAULT_NPM_REGISTRY,
      npmPackages: parseNpmPackagesFlag(flags.npmPackages),
      apiBaseUrl: flags.apiUrl ?? DEFAULT_API_URL,
    });
    const result = await promoteAtomically({
      target,
      adapter,
      snapshotPath: flags.snapshotOut ?? null,
    });
    writeJsonIfRequested(flags.reportOut, result);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.promoted) process.exitCode = 1;
    return;
  }

  if (subcommand === 'verify-parity') {
    const flags = parseFlags(
      rest,
      new Map([
        ['--pointers', 'pointers'],
        ['--manifest', 'manifest'],
        ['--expected-version', 'version'],
        ['--expected-tag', 'releaseTag'],
        ['--expected-index-digest', 'indexDigest'],
        ['--channel', 'channel'],
        ['--repo', 'repo'],
        ['--npm-registry', 'npmRegistry'],
        ['--npm-packages', 'npmPackages'],
        ['--api-url', 'apiUrl'],
      ]),
    );
    if (!flags.manifest || !flags.version) {
      throw new Error('Usage: atomic-promote-pointers.mjs verify-parity [--pointers <pointers.json>] --manifest <platform-images.json> --expected-version <ver> [--expected-tag <tag>] [--expected-index-digest <sha256:...>]');
    }
    const manifest = JSON.parse(readFileSync(resolve(flags.manifest), 'utf8'));
    const pointers = flags.pointers
      ? JSON.parse(readFileSync(resolve(flags.pointers), 'utf8'))
      : await createProductionPointerAdapter({
          repository: flags.repo ?? process.env.GITHUB_REPOSITORY ?? DEFAULT_REPO,
          channel: flags.channel ?? 'stable',
          npmRegistry: flags.npmRegistry ?? DEFAULT_NPM_REGISTRY,
          npmPackages: parseNpmPackagesFlag(flags.npmPackages),
          apiBaseUrl: flags.apiUrl ?? DEFAULT_API_URL,
        }).readCurrentPointers();
    const result = verifyFourWayParity(pointers, {
      version: flags.version,
      releaseTag: flags.releaseTag ?? `v${flags.version}-binaries`,
      indexDigest: flags.indexDigest ? normalizeSha256Digest(flags.indexDigest) : null,
      imageDigests: extractDigestMapFromManifest(manifest),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  throw new Error(
    `Unknown subcommand: ${subcommand ?? '(missing)'}. Expected promote, rollback, or verify-parity.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
