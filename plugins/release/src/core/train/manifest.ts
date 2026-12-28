/**
 * Release Train manifest sealing, canonical SHA-256 digests, approval binding,
 * and credential-hygiene helpers.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  TRAIN_MANIFEST_SCHEMA,
  TRAIN_ROLLBACK_SCHEMA,
  DEFAULT_GHCR_IMAGES,
  DEFAULT_STUDIO_NATIVE_ASSETS,
  type ReleaseTrainApproval,
  type ReleaseTrainManifest,
  type ReleaseTrainRollbackReceipt,
  type RollbackConfirmationStatus,
  type BreakingChangeEntry,
  type CompatibilityMatrix,
  type TrainChannel,
} from '../../contracts/schema/train.schema.js';
import { ReleaseTrainError } from './types.js';

export {
  TRAIN_MANIFEST_SCHEMA,
  TRAIN_ROLLBACK_SCHEMA,
  DEFAULT_GHCR_IMAGES,
  DEFAULT_STUDIO_NATIVE_ASSETS,
};

/**
 * Recursively serialize JSON values with lexicographically sorted object keys
 * so SHA-256 digests are completely independent of property insertion order.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export function sha256Sri(content: string | Buffer): string {
  return `sha256-${createHash('sha256').update(content).digest('base64')}`;
}

/**
 * Canonical payload sealed into `planSha256`.
 * Mutable execution fields (`state`, `evidence`, `updatedAt`, `changelog.sha256`)
 * are intentionally excluded so approval stays bound to the immutable plan.
 */
export function extractSealablePlanPayload(
  manifest: Omit<ReleaseTrainManifest, 'planSha256'> & { planSha256?: string },
): Record<string, unknown> {
  return {
    schema: manifest.schema,
    trainId: manifest.trainId,
    channel: manifest.channel,
    version: manifest.version,
    commit: manifest.commit,
    previousTrainId: manifest.previousTrainId,
    previousCommit: manifest.previousCommit,
    platform: manifest.platform,
    images: manifest.images,
    native: manifest.native,
    marketplace: manifest.marketplace,
    changelogRange: {
      from: manifest.changelog.from,
      to: manifest.changelog.to,
    },
    breakingChanges: manifest.breakingChanges,
    compatibilityMatrix: manifest.compatibilityMatrix,
    previousPointers: manifest.previousPointers,
  };
}

export function computePlanSha256(
  manifest: Omit<ReleaseTrainManifest, 'planSha256'> & { planSha256?: string },
): string {
  return sha256Hex(canonicalizeJson(extractSealablePlanPayload(manifest)));
}

export function sealTrainManifest(
  manifest: Omit<ReleaseTrainManifest, 'planSha256'>,
): ReleaseTrainManifest {
  const planSha256 = computePlanSha256(manifest);
  return { ...manifest, planSha256 };
}

export function verifyPlanSha256(manifest: ReleaseTrainManifest): boolean {
  const expected = computePlanSha256(manifest);
  return constantTimeHexEqual(manifest.planSha256, expected);
}

export interface ChangelogDigestPayload {
  trainId: string;
  planSha256: string;
  range: { from: string; to: string };
  markdown: string;
  json: unknown;
  breakingChanges: BreakingChangeEntry[];
  compatibilityMatrix: CompatibilityMatrix;
}

export function computeChangelogSha256(payload: ChangelogDigestPayload): string {
  return sha256Hex(canonicalizeJson(payload));
}

export function extractCanonicalVersions(manifest: ReleaseTrainManifest): Record<string, string> {
  const versions: Record<string, string> = {
    platform: manifest.platform.version,
    native: manifest.native.version,
  };
  for (const pkg of [...manifest.marketplace.published, ...manifest.marketplace.reused]) {
    versions[pkg.package] = pkg.version;
  }
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(versions).sort()) {
    sorted[key] = versions[key]!;
  }
  return sorted;
}

export interface ApprovalBindingTuple {
  planSha256: string;
  commit: string;
  channel: TrainChannel;
  versions: Record<string, string>;
}

export function computeApprovalDigest(tuple: ApprovalBindingTuple): string {
  const sortedVersions: Record<string, string> = {};
  for (const key of Object.keys(tuple.versions).sort()) {
    sortedVersions[key] = tuple.versions[key]!;
  }
  return sha256Hex(
    canonicalizeJson({
      planSha256: tuple.planSha256,
      commit: tuple.commit,
      channel: tuple.channel,
      versions: sortedVersions,
    }),
  );
}

export function createApprovalBinding(
  manifest: ReleaseTrainManifest,
  approvedBy: string,
  now: Date = new Date(),
): ReleaseTrainApproval {
  const versions = extractCanonicalVersions(manifest);
  const digest = computeApprovalDigest({
    planSha256: manifest.planSha256,
    commit: manifest.commit,
    channel: manifest.channel,
    versions,
  });
  return {
    approvedBy,
    approvedAt: now.toISOString(),
    planSha256: manifest.planSha256,
    commit: manifest.commit,
    channel: manifest.channel,
    versions,
    digest,
  };
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(a) || !/^[a-f0-9]{64}$/.test(b)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function verifyApprovalBinding(
  manifest: ReleaseTrainManifest,
  approval: ReleaseTrainApproval | undefined,
): void {
  if (!approval) {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_REQUIRED',
      `Release train "${manifest.trainId}" requires explicit human approval bound to planSha256 ${manifest.planSha256}.`,
    );
  }
  if (!approval.approvedBy.trim()) {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_REQUIRED',
      'Approval must specify a non-empty approvedBy identity.',
    );
  }
  if (!verifyPlanSha256(manifest)) {
    throw new ReleaseTrainError(
      'TRAIN_PLAN_TAMPERED',
      `Release train manifest "${manifest.trainId}" failed planSha256 integrity verification.`,
    );
  }
  if (!constantTimeHexEqual(approval.planSha256, manifest.planSha256)) {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_MISMATCH',
      `Approval planSha256 (${approval.planSha256}) does not match plan (${manifest.planSha256}).`,
    );
  }
  if (approval.commit !== manifest.commit) {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_MISMATCH',
      `Approval commit (${approval.commit}) does not match plan commit (${manifest.commit}).`,
    );
  }
  if (approval.channel !== manifest.channel) {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_MISMATCH',
      `Approval channel (${approval.channel}) does not match plan channel (${manifest.channel}).`,
    );
  }
  const expectedVersions = extractCanonicalVersions(manifest);
  if (canonicalizeJson(approval.versions) !== canonicalizeJson(expectedVersions)) {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_MISMATCH',
      'Approval versions do not match the sealed release train versions.',
    );
  }
  const expectedDigest = computeApprovalDigest({
    planSha256: manifest.planSha256,
    commit: manifest.commit,
    channel: manifest.channel,
    versions: expectedVersions,
  });
  if (!constantTimeHexEqual(approval.digest, expectedDigest)) {
    throw new ReleaseTrainError(
      'TRAIN_APPROVAL_DIGEST_INVALID',
      'Approval digest does not match canonical { planSha256, commit, channel, versions }.',
    );
  }
}

export function createRollbackReceipt(params: {
  trainId: string;
  planSha256: string;
  reason: string;
  requestedBy: string;
  restoredPointers: ReleaseTrainRollbackReceipt['restoredPointers'];
  confirmationStatus?: RollbackConfirmationStatus;
  preservedImmutableVersions: ReleaseTrainRollbackReceipt['preservedImmutableVersions'];
  now?: Date;
}): ReleaseTrainRollbackReceipt {
  const rolledBackAt = (params.now ?? new Date()).toISOString();
  const receiptId = `rb-${sha256Hex(`${params.trainId}:${params.planSha256}:${rolledBackAt}`).slice(0, 12)}`;
  return {
    schema: TRAIN_ROLLBACK_SCHEMA,
    receiptId,
    trainId: params.trainId,
    planSha256: params.planSha256,
    reason: params.reason,
    requestedBy: params.requestedBy,
    rolledBackAt,
    restoredPointers: params.restoredPointers,
    ...(params.confirmationStatus ? { confirmationStatus: params.confirmationStatus } : {}),
    preservedImmutableVersions: params.preservedImmutableVersions,
    state: 'rolled-back',
  };
}

// ── Credential hygiene ──────────────────────────────────────────────────────

const FORBIDDEN_CREDENTIAL_KEY_RE =
  /^(npm_?token|node_?auth_?token|github_?token|gh_?token|auth_?token|access_?token|api_?key|private_?key|secret|password|authorization|bearer|otp)$/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /npm_[A-Za-z0-9]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /sk-[A-Za-z0-9_-]{16,}/g,
];

export function redactCredentialText(text: string): string {
  let result = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}

export function redactCredentials<T>(value: T): T {
  if (typeof value === 'string') {
    return redactCredentialText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactCredentials(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CREDENTIAL_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactCredentials(entry);
      }
    }
    return out as T;
  }
  return value;
}

export function assertNoCredentialFields(value: unknown, path = '$'): void {
  if (value === null || value === undefined || typeof value !== 'object') {
    if (typeof value === 'string') {
      for (const pattern of SECRET_VALUE_PATTERNS) {
        pattern.lastIndex = 0;
        if (pattern.test(value)) {
          throw new ReleaseTrainError(
            'TRAIN_CREDENTIAL_FORBIDDEN',
            `Potential publishing credential detected in train payload at ${path}.`,
          );
        }
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoCredentialFields(item, `${path}[${index}]`));
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CREDENTIAL_KEY_RE.test(key)) {
      throw new ReleaseTrainError(
        'TRAIN_CREDENTIAL_FORBIDDEN',
        `Credential field "${key}" is forbidden in release train state/requests (${path}.${key}).`,
      );
    }
    assertNoCredentialFields(entry, `${path}.${key}`);
  }
}
