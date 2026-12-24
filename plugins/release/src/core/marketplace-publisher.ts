/**
 * Marketplace Registry publisher for independent plugin & adapter releases
 * (`--target plugin:<id>` and `--target adapter:<id>`).
 *
 * Independent plugin/adapter releases publish ONLY to the KB Labs Marketplace
 * Registry (`POST /api/v1/packages/publish`) — they never modify
 * `release-index.json` or publish to npm. Built-in plugins/adapters continue
 * flowing in platform releases via the sealed candidate bundle path.
 *
 * Supports optional Ed25519 payload signing when `KB_REGISTRY_SIGNING_KEY` (or
 * `signingKey`) is provided, and enforces `CompatibilityMatrix` verification
 * before any network mutation is attempted.
 */

import { createHash, sign as cryptoSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CompatibilityMatrix } from '../contracts/schema/train.schema.js';
import { classifyCompatibilityMatrix } from './train/planner.js';

export type MarketplaceTargetKind = 'plugin' | 'adapter';

export interface ParsedMarketplaceTarget {
  kind: MarketplaceTargetKind;
  id: string;
}

export interface Ed25519SignatureEnvelope {
  algorithm: 'ed25519';
  signature: string;
  payloadSha256: string;
  keyId?: string;
}

export interface MarketplacePublishInput {
  target: ParsedMarketplaceTarget;
  version: string;
  packageName?: string;
  packageDir?: string;
  tarballPath?: string;
  tarballBytes?: Buffer;
  registryUrl: string;
  token: string;
  authorHandle?: string;
  visibility?: 'public' | 'private';
  channel?: 'canary' | 'stable';
  signingKey?: string;
  signingKeyId?: string;
  compatibilityMatrix?: CompatibilityMatrix;
  allowBreaking?: boolean;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface MarketplacePublishResult {
  ok: true;
  target: string;
  kind: MarketplaceTargetKind;
  id: string;
  packageName: string;
  version: string;
  registryUrl: string;
  sha256: string;
  integrity: string;
  classification: 'compatible' | 'breaking-migration' | 'unspecified';
  signed: boolean;
  signature?: Ed25519SignatureEnvelope;
  dryRun: boolean;
  trust?: string;
  pageUrl?: string;
  installCommand?: string;
}

export class MarketplacePublishError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly statusCode?: number;

  constructor(code: string, message: string, options?: { hint?: string; statusCode?: number }) {
    super(message);
    this.name = 'MarketplacePublishError';
    this.code = code;
    this.hint = options?.hint;
    this.statusCode = options?.statusCode;
  }
}

const MARKETPLACE_TARGET_RE = /^(plugin|adapter):([@a-zA-Z0-9][@a-zA-Z0-9._/-]*)$/;
const DEFAULT_FETCH_TIMEOUT_MS = 60_000;

/**
 * Parse a delivery `--target` value for independent Marketplace publishing.
 * Returns `null` for ordinary platform targets (e.g. `npm`, `kblabs`, `local`).
 */
export function parseMarketplaceTarget(raw: string | undefined): ParsedMarketplaceTarget | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  const match = MARKETPLACE_TARGET_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  return {
    kind: match[1] as MarketplaceTargetKind,
    id: match[2]!,
  };
}

/**
 * Sign arbitrary tarball bytes with an Ed25519 PEM private key using Node's
 * built-in `node:crypto` (no external signing dependencies).
 */
export function signMarketplacePayload(
  payload: Buffer,
  privateKeyPem: string,
  keyId?: string,
): Ed25519SignatureEnvelope {
  const payloadSha256 = createHash('sha256').update(payload).digest('hex');
  try {
    const signature = cryptoSign(null, payload, privateKeyPem).toString('base64');
    return {
      algorithm: 'ed25519',
      signature,
      payloadSha256,
      ...(keyId ? { keyId } : {}),
    };
  } catch (err) {
    throw new MarketplacePublishError(
      'KB_RELEASE_SIGNING_FAILED',
      `Failed to sign Marketplace artifact with Ed25519 key: ${err instanceof Error ? err.message : String(err)}`,
      { hint: 'Verify KB_REGISTRY_SIGNING_KEY contains a valid Ed25519 PEM private key.' },
    );
  }
}

/**
 * Normalize a Marketplace Registry URL so `/api/v1/packages/publish` is built
 * consistently whether the caller passes an origin (`https://hub.example.com`)
 * or a base URL ending in `/api/v1`.
 */
export function normalizeMarketplaceRegistryBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new MarketplacePublishError(
      'KB_RELEASE_REGISTRY_URL_INVALID',
      `Invalid Marketplace Registry URL "${rawUrl}".`,
      { hint: 'Set KB_REGISTRY_URL or pass --registry-url with a valid http(s) URL.' },
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MarketplacePublishError(
      'KB_RELEASE_REGISTRY_URL_INVALID',
      `Marketplace Registry URL must use http or https (received "${parsed.protocol}").`,
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  return `${parsed.origin}${pathname}`;
}

/**
 * Verify a `CompatibilityMatrix` before publishing a plugin or adapter to the
 * Marketplace Registry. Fails closed on `incompatible` targets or unconfirmed
 * `breaking-migration` classifications.
 */
export function verifyCompatibilityForMarketplacePublish(
  matrix: CompatibilityMatrix | undefined,
  target: ParsedMarketplaceTarget,
  packageName: string,
  allowBreaking: boolean,
): 'compatible' | 'breaking-migration' | 'unspecified' {
  if (!matrix) {
    return 'unspecified';
  }
  const classification = classifyCompatibilityMatrix(matrix);
  const matchingEntry = matrix.entries.find(
    (entry) =>
      (entry.target === target.id ||
        entry.target === packageName ||
        entry.target === `${target.kind}:${target.id}`) &&
      entry.kind === target.kind,
  ) ?? matrix.entries.find(
    (entry) => entry.target === target.id || entry.target === packageName,
  );

  if (matchingEntry?.status === 'incompatible') {
    throw new MarketplacePublishError(
      'KB_RELEASE_COMPATIBILITY_INCOMPATIBLE',
      `Target ${target.kind}:${target.id} is marked incompatible with platform ${matrix.platformVersion}.`,
      {
        hint: matchingEntry.migrationHint
          ?? `Update ${packageName} compatibility range for platform ${matrix.platformVersion} before publishing.`,
      },
    );
  }

  if (classification === 'breaking-migration' && !allowBreaking) {
    throw new MarketplacePublishError(
      'KB_RELEASE_BREAKING_CONFIRMATION_REQUIRED',
      `CompatibilityMatrix is classified as "breaking-migration" for platform ${matrix.platformVersion}; explicit breaking confirmation is required.`,
      {
        hint: 'Pass --allow-breaking once migration notes are reviewed and included in the release PR.',
      },
    );
  }

  return classification;
}

function readPackageMetadata(packageDir: string | undefined, fallbackName: string, fallbackVersion: string) {
  if (!packageDir) {
    return {
      name: fallbackName,
      identity: fallbackName,
      version: fallbackVersion,
    };
  }
  const pkgPath = join(resolve(packageDir), 'package.json');
  try {
    const raw = JSON.parse(readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : fallbackName;
    const version = typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : fallbackVersion;
    const kb = raw.kb && typeof raw.kb === 'object' ? (raw.kb as Record<string, unknown>) : undefined;
    const identity =
      typeof kb?.id === 'string' && kb.id.trim()
        ? kb.id.trim()
        : name;
    return {
      name,
      identity,
      version,
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      ...(typeof raw.license === 'string' ? { license: raw.license } : {}),
      ...(raw.repository ? { repository: raw.repository } : {}),
      ...(raw.keywords ? { keywords: raw.keywords } : {}),
    };
  } catch (err) {
    throw new MarketplacePublishError(
      'KB_RELEASE_PACKAGE_META_INVALID',
      `Cannot read package.json in ${packageDir}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Publish an independent plugin or adapter artifact strictly to the KB Labs
 * Marketplace Registry (never mutating `release-index.json` or npm).
 */
export async function publishToMarketplaceRegistry(
  input: MarketplacePublishInput,
): Promise<MarketplacePublishResult> {
  const { target, version } = input;
  const packageMeta = readPackageMetadata(input.packageDir, input.packageName ?? target.id, version);
  const packageName = input.packageName ?? packageMeta.name;

  const classification = verifyCompatibilityForMarketplacePublish(
    input.compatibilityMatrix,
    target,
    packageName,
    Boolean(input.allowBreaking),
  );

  const baseUrl = normalizeMarketplaceRegistryBaseUrl(input.registryUrl);
  if (!input.token.trim()) {
    throw new MarketplacePublishError(
      'KB_RELEASE_REGISTRY_TOKEN_MISSING',
      'KB_REGISTRY_TOKEN is required to publish to the Marketplace Registry.',
      { hint: 'Set KB_REGISTRY_TOKEN in the environment before running delivery.' },
    );
  }

  let tarballBytes: Buffer;
  if (input.tarballBytes) {
    tarballBytes = input.tarballBytes;
  } else if (input.tarballPath) {
    try {
      tarballBytes = readFileSync(resolve(input.tarballPath));
    } catch (err) {
      throw new MarketplacePublishError(
        'KB_RELEASE_TARBALL_MISSING',
        `Cannot read tarball at ${input.tarballPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    throw new MarketplacePublishError(
      'KB_RELEASE_TARBALL_MISSING',
      `Marketplace publish for ${target.kind}:${target.id} requires a packed tarball.`,
      { hint: 'Pass --tarball <path> (or provide tarballBytes programmatically).' },
    );
  }

  const sha256 = createHash('sha256').update(tarballBytes).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`;

  const signature = input.signingKey?.trim()
    ? signMarketplacePayload(tarballBytes, input.signingKey.trim(), input.signingKeyId)
    : undefined;

  const targetLabel = `${target.kind}:${target.id}`;
  if (input.dryRun) {
    return {
      ok: true,
      target: targetLabel,
      kind: target.kind,
      id: target.id,
      packageName,
      version,
      registryUrl: baseUrl,
      sha256,
      integrity,
      classification,
      signed: Boolean(signature),
      ...(signature ? { signature } : {}),
      dryRun: true,
    };
  }

  const form = new FormData();
  form.append(
    'tarball',
    new Blob([new Uint8Array(tarballBytes)], { type: 'application/gzip' }),
    `${packageName.replace(/[/@]/g, '-')}-${version}.tgz`,
  );
  form.append(
    'meta',
    JSON.stringify({
      meta: {
        ...packageMeta,
        name: packageName,
        version,
        sha256,
        integrity,
        compatibilityClassification: classification,
      },
      visibility: input.visibility ?? 'public',
      primaryKind: target.kind,
      ...(input.channel ? { channel: input.channel } : {}),
      ...(signature ? { signature } : {}),
    }),
  );

  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.token.trim()}`,
    ...(input.authorHandle?.trim() ? { 'X-Author-Handle': input.authorHandle.trim() } : {}),
    ...(signature
      ? {
          'X-KB-Signature-Algorithm': signature.algorithm,
          'X-KB-Signature': signature.signature,
          ...(signature.keyId ? { 'X-KB-Signature-Key-Id': signature.keyId } : {}),
        }
      : {}),
  };

  const fetchImpl = input.fetchFn ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const response = await fetchImpl(`${baseUrl}/api/v1/packages/publish`, {
    method: 'POST',
    headers,
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });

  let payload: Record<string, unknown> = {};
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    // Response may be empty on unexpected proxy errors; handled below.
  }

  if (!response.ok) {
    const serverMsg =
      typeof payload.message === 'string'
        ? payload.message
        : typeof payload.error === 'string'
          ? payload.error
          : '';
    throw new MarketplacePublishError(
      typeof payload.code === 'string' ? payload.code : 'KB_RELEASE_MARKETPLACE_PUBLISH_FAILED',
      `Marketplace Registry publish failed for ${targetLabel}@${version}: HTTP ${response.status}${serverMsg ? ` ${serverMsg}` : ''}`,
      {
        statusCode: response.status,
        hint: 'Verify KB_REGISTRY_URL, KB_REGISTRY_TOKEN, and author handle permissions on the Marketplace Registry.',
      },
    );
  }

  return {
    ok: true,
    target: targetLabel,
    kind: target.kind,
    id: target.id,
    packageName,
    version,
    registryUrl: baseUrl,
    sha256,
    integrity,
    classification,
    signed: Boolean(signature),
    ...(signature ? { signature } : {}),
    dryRun: false,
    ...(typeof payload.trust === 'string' ? { trust: payload.trust } : {}),
    ...(typeof payload.pageUrl === 'string' ? { pageUrl: payload.pageUrl } : {}),
    ...(typeof payload.installCommand === 'string' ? { installCommand: payload.installCommand } : {}),
  };
}
