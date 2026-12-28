#!/usr/bin/env node
/**
 * 2-Phase Atomic Promotion & Fast (< 2 min) Reversible Pointer Rollback.
 *
 * Coordinates all 4 public release pointers:
 *   1. `binaries` (`binaries-stable/channel.json` target)
 *   2. `npm` (`latest` dist-tag version)
 *   3. `api` (`api.kblabs.ru` `stable` release payload)
 *   4. `ghcr` (`:latest` image tags across all 8 canonical services)
 *
 * Phase 1 (Pre-flight, zero mutations):
 *   Verify all 4 immutable targets exist and match expected version, tag, and
 *   digests, then persist a `kb.release-pointer-snapshot/1` JSON capturing the
 *   previous 4 pointers BEFORE any mutation.
 *
 * Phase 2 (Promote & 4-way Parity):
 *   Advance pointers in order `npm -> ghcr -> api -> binaries` (binaries always
 *   last), then verify 4-way parity. If ANY update or parity check fails,
 *   automatically rollback from the pre-mutation snapshot and report truthful
 *   recovery status (`rolled-back` vs `partial-failure-rollback-incomplete`).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';
import { assertValidDigest } from './ghcr-digest-guard.mjs';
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

function validateDigestMap(digests, label = 'imageDigests') {
  if (!digests || typeof digests !== 'object' || Array.isArray(digests)) {
    throw new Error(`${label} must be an object covering all ${IMAGE_NAMES.length} canonical services`);
  }
  const normalized = {};
  for (const name of IMAGE_NAMES) {
    if (!Object.hasOwn(digests, name)) {
      throw new Error(`${label} is missing digest for service ${name}`);
    }
    normalized[name] = assertValidDigest(digests[name], `${label}.${name}`);
  }
  for (const name of Object.keys(digests)) {
    if (!IMAGE_NAMES.includes(name)) {
      throw new Error(`${label} contains unexpected service ${name}`);
    }
  }
  return normalized;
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
  const indexDigest = assertValidDigest(target.indexDigest, 'target.indexDigest');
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

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Rollback snapshot must be an object');
  }
  if (snapshot.schema !== SNAPSHOT_SCHEMA) {
    throw new Error(`Invalid rollback snapshot schema: ${JSON.stringify(snapshot.schema)}`);
  }
  if (snapshot.channel !== 'stable' && snapshot.channel !== 'canary') {
    throw new Error(`Invalid rollback snapshot channel: ${JSON.stringify(snapshot.channel)}`);
  }
  if (!snapshot.previous || typeof snapshot.previous !== 'object') {
    throw new Error('Rollback snapshot is missing "previous" pointers');
  }
  for (const name of POINTER_NAMES) {
    if (!snapshot.previous[name] || typeof snapshot.previous[name] !== 'object') {
      throw new Error(`Rollback snapshot is missing previous.${name}`);
    }
  }
  validateDigestMap(snapshot.previous.ghcr.digests, 'snapshot.previous.ghcr.digests');
  return snapshot;
}

/**
 * Verifies 4-way pointer parity across `binaries`, `npm`, `api`, and `ghcr`.
 */
export function verifyFourWayParity(pointers, expected) {
  const mismatches = [];
  if (!pointers || typeof pointers !== 'object') {
    return { ok: false, mismatches: ['pointers object is missing'] };
  }

  const expectedVersion = expected.version;
  const expectedTag = expected.releaseTag ?? expected.tag ?? `v${expectedVersion}-binaries`;
  const expectedIndexDigest = expected.indexDigest ?? null;
  const expectedImageDigests = expected.imageDigests ?? expected.digests ?? null;

  if (!pointers.binaries) {
    mismatches.push('binaries pointer is missing');
  } else {
    if (pointers.binaries.version !== expectedVersion) {
      mismatches.push(`binaries.version=${pointers.binaries.version} != ${expectedVersion}`);
    }
    if (pointers.binaries.tag !== expectedTag) {
      mismatches.push(`binaries.tag=${pointers.binaries.tag} != ${expectedTag}`);
    }
    if (expectedIndexDigest && pointers.binaries.indexDigest !== expectedIndexDigest) {
      mismatches.push(`binaries.indexDigest=${pointers.binaries.indexDigest} != ${expectedIndexDigest}`);
    }
  }

  if (!pointers.npm) {
    mismatches.push('npm pointer is missing');
  } else if (pointers.npm.version !== expectedVersion) {
    mismatches.push(`npm.version=${pointers.npm.version} != ${expectedVersion}`);
  }

  if (!pointers.api) {
    mismatches.push('api pointer is missing');
  } else {
    if (pointers.api.version !== expectedVersion) {
      mismatches.push(`api.version=${pointers.api.version} != ${expectedVersion}`);
    }
    if (pointers.api.releaseTag !== expectedTag) {
      mismatches.push(`api.releaseTag=${pointers.api.releaseTag} != ${expectedTag}`);
    }
    if (expectedIndexDigest && pointers.api.indexDigest !== expectedIndexDigest) {
      mismatches.push(`api.indexDigest=${pointers.api.indexDigest} != ${expectedIndexDigest}`);
    }
  }

  if (!pointers.ghcr) {
    mismatches.push('ghcr pointer is missing');
  } else {
    if (pointers.ghcr.version !== expectedVersion) {
      mismatches.push(`ghcr.version=${pointers.ghcr.version} != ${expectedVersion}`);
    }
    if (expectedImageDigests) {
      for (const name of IMAGE_NAMES) {
        const actual = pointers.ghcr.digests?.[name];
        const want = expectedImageDigests[name];
        if (actual !== want) {
          mismatches.push(`ghcr.digests.${name}=${actual ?? 'missing'} != ${want}`);
        }
      }
    }
  }

  return { ok: mismatches.length === 0, mismatches };
}

function buildPointerExpectedFromPrevious(previous) {
  return {
    version: previous.binaries.version,
    releaseTag: previous.binaries.tag,
    indexDigest: previous.binaries.indexDigest ?? null,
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
    };
  }
  if (name === 'npm') {
    return { version: previous.npm.version, tag: previous.npm.tag ?? 'latest' };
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
 * verifies restored 4-way parity, enforces `< 120_000 ms` SLA, and emits a
 * validated `kb.release-train-rollback/1` receipt.
 */
export async function rollbackFromSnapshot({
  snapshot,
  adapter,
  reason = 'Automated pointer rollback',
  trainId = null,
  targetTrainId = null,
  snapshotPath = null,
  slaMs = ROLLBACK_SLA_MS,
  now = () => performance.now(),
} = {}) {
  const validated = validateSnapshot(snapshot);
  const startMs = now();
  const restoredPointers = [];
  const failedPointers = [];
  const compensatedTracks = [];
  const errors = [];

  for (const name of ROLLBACK_ORDER) {
    try {
      await adapter.updatePointer(name, buildPointerValueForRollback(name, validated.previous));
      restoredPointers.push(name);
      compensatedTracks.push({
        track: POINTER_TO_TRACK[name],
        action: POINTER_ROLLBACK_ACTION[name],
        status: 'restored',
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      failedPointers.push({ pointer: name, error: msg });
      errors.push(`${name}: ${msg}`);
      compensatedTracks.push({
        track: POINTER_TO_TRACK[name],
        action: POINTER_ROLLBACK_ACTION[name],
        status: 'failed',
      });
    }
  }

  let parity = { ok: false, mismatches: ['skipped due to read error'] };
  try {
    const livePointers = await adapter.readCurrentPointers();
    parity = verifyFourWayParity(livePointers, buildPointerExpectedFromPrevious(validated.previous));
    if (!parity.ok) {
      errors.push(...parity.mismatches.map((m) => `parity: ${m}`));
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    parity = { ok: false, mismatches: [`readCurrentPointers failed: ${msg}`] };
    errors.push(`parity-read: ${msg}`);
  }

  const elapsedMs = Math.max(0, Math.round(now() - startMs));
  const withinSla = elapsedMs < slaMs;
  const slaExceeded = !withinSla;

  let status;
  let receiptStatus;
  if (failedPointers.length === 0 && parity.ok) {
    status = withinSla ? 'completed' : 'completed-sla-exceeded';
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
    ok: status === 'completed',
    elapsedMs,
    slaMs,
    withinSla,
    slaExceeded,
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
  const previousPointers = await adapter.readCurrentPointers();
  for (const name of POINTER_NAMES) {
    if (!previousPointers?.[name] || typeof previousPointers[name] !== 'object') {
      return {
        schema: PROMOTION_RESULT_SCHEMA,
        status: 'aborted-preflight',
        promoted: false,
        mutated: false,
        phase: 1,
        errors: [`Previous pointer "${name}" could not be read before promotion`],
        snapshot: null,
        snapshotPath,
        updatedPointers: [],
        parity: null,
        rollback: null,
      };
    }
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

  // Persist rollback snapshot BEFORE any mutation.
  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    snapshotId: sanitizeSafeId(`snap-${validTarget.version}-${Date.now()}`, `snap-${Date.now()}`),
    channel: validTarget.channel,
    capturedAt: new Date().toISOString(),
    targetVersion: validTarget.version,
    targetReleaseTag: validTarget.releaseTag,
    targetIndexDigest: validTarget.indexDigest,
    targetImageDigests: structuredClone(validTarget.imageDigests),
    previous: structuredClone(previousPointers),
  };

  if (snapshotPath) {
    const resolved = resolve(snapshotPath);
    mkdirSync(dirname(resolved), { recursive: true });
    writeFileSync(resolved, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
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

  const status = rollback.status === 'completed'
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

function createDryRunAdapter(snapshot) {
  const state = structuredClone(snapshot.previous);
  return {
    async readCurrentPointers() {
      return structuredClone(state);
    },
    async verifyCandidateTargets() {
      return { ok: true, errors: [], verified: [...POINTER_NAMES] };
    },
    async updatePointer(name, value) {
      if (name === 'binaries') {
        state.binaries = {
          tag: value.releaseTag ?? value.tag,
          version: value.version,
          indexDigest: value.indexDigest,
        };
      } else if (name === 'npm') {
        state.npm = { version: value.version, tag: value.tag ?? 'latest' };
      } else if (name === 'api') {
        state.api = {
          version: value.version,
          releaseTag: value.releaseTag,
          indexDigest: value.indexDigest,
        };
      } else if (name === 'ghcr') {
        state.ghcr = {
          version: value.version,
          digests: structuredClone(value.imageDigests ?? value.digests),
        };
      }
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
    digests[name] = assertValidDigest(ref.slice(prefix.length), `manifest.images.${name}`);
  }
  return digests;
}

function writeJsonIfRequested(path, payload) {
  if (!path) return;
  const resolved = resolve(path);
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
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
      ]),
      new Set(['--dry-run']),
    );
    if (!flags.snapshot) {
      throw new Error('Usage: atomic-promote-pointers.mjs rollback --snapshot <snapshot.json> [--reason <text>] [--receipt-out <receipt.json>] [--dry-run]');
    }
    const snapshot = JSON.parse(readFileSync(resolve(flags.snapshot), 'utf8'));
    if (!flags.dryRun) {
      throw new Error('Live pointer rollback requires a configured platform pointer adapter (run with --dry-run to validate snapshot and receipt contract)');
    }
    const result = await rollbackFromSnapshot({
      snapshot,
      adapter: createDryRunAdapter(snapshot),
      reason: flags.reason ?? 'Dry-run pointer rollback validation',
      snapshotPath: flags.snapshot,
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
        ['--previous-snapshot', 'previousSnapshot'],
        ['--snapshot-out', 'snapshotOut'],
        ['--report-out', 'reportOut'],
      ]),
      new Set(['--dry-run']),
    );
    if (!flags.manifest || !flags.version || !flags.indexDigest) {
      throw new Error('Usage: atomic-promote-pointers.mjs promote --manifest <platform-images.json> --version <ver> --index-digest <sha256:...> [--channel stable|canary] [--release-tag <tag>] [--snapshot-out <path>] [--dry-run]');
    }
    const manifest = JSON.parse(readFileSync(resolve(flags.manifest), 'utf8'));
    const target = {
      version: flags.version,
      channel: flags.channel ?? 'stable',
      releaseTag: flags.releaseTag ?? `v${flags.version}-binaries`,
      indexDigest: flags.indexDigest,
      imageDigests: extractDigestMapFromManifest(manifest),
    };
    if (!flags.dryRun) {
      throw new Error('Live pointer promotion requires a configured platform pointer adapter (run with --dry-run to validate promotion plan and snapshot contract)');
    }
    const baseSnapshot = flags.previousSnapshot
      ? JSON.parse(readFileSync(resolve(flags.previousSnapshot), 'utf8'))
      : {
          schema: SNAPSHOT_SCHEMA,
          previous: {
            binaries: { tag: `v${target.version}-binaries`, version: target.version, indexDigest: target.indexDigest },
            npm: { version: target.version, tag: 'latest' },
            api: { version: target.version, releaseTag: target.releaseTag, indexDigest: target.indexDigest },
            ghcr: { version: target.version, digests: target.imageDigests },
          },
        };
    const result = await promoteAtomically({
      target,
      adapter: createDryRunAdapter(baseSnapshot),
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
      ]),
    );
    if (!flags.pointers || !flags.manifest || !flags.version) {
      throw new Error('Usage: atomic-promote-pointers.mjs verify-parity --pointers <pointers.json> --manifest <platform-images.json> --expected-version <ver> [--expected-tag <tag>] [--expected-index-digest <sha256:...>]');
    }
    const pointers = JSON.parse(readFileSync(resolve(flags.pointers), 'utf8'));
    const manifest = JSON.parse(readFileSync(resolve(flags.manifest), 'utf8'));
    const result = verifyFourWayParity(pointers, {
      version: flags.version,
      releaseTag: flags.releaseTag ?? `v${flags.version}-binaries`,
      indexDigest: flags.indexDigest ?? null,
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
