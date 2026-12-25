/**
 * Environment-based node enrollment helper (`S-421.1`).
 *
 * Security invariants:
 * - Reads the single-use `kbl_enroll_*` token strictly from `env.KB_ENROLL_TOKEN`
 *   (or `process.env.KB_ENROLL_TOKEN` when `env` is omitted); never accepts raw
 *   secrets via CLI flags.
 * - Fails closed if the token is missing, empty, or lacks the `kbl_enroll_` prefix.
 * - Rejects insecure non-HTTPS remote URLs (HTTP is allowed only for exact
 *   `localhost` / `127.0.0.1` loopback hosts).
 * - Redacts enrollment token material from all error messages.
 * - Persists returned `{ hostId, machineToken }` atomically with `0o600` permissions.
 */

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import { dirname } from 'node:path';
import {
  NodeHardwarePassportSchema,
  type NodeHardwarePassport,
} from '@kb-labs/host-agent-contracts';
import {
  collectNodeHardwarePassport,
  type CollectHardwarePassportOptions,
} from './hardware-passport.js';

export const ENROLL_TOKEN_ENV = 'KB_ENROLL_TOKEN';
export const ENROLL_TOKEN_PREFIX = 'kbl_enroll_';

const ENROLL_TOKEN_PATTERN = /kbl_enroll_[A-Za-z0-9_-]+/g;
const DIGEST_PINNED_IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}$/i;

/**
 * Return true iff `image` is a non-empty, untrimmed-free OCI image reference
 * pinned to an explicit `@sha256:<64-hex>` digest with no traversal or leading `-`.
 */
export function isDigestPinnedContainerImage(image: string): boolean {
  if (typeof image !== 'string' || image.length === 0 || image !== image.trim()) {
    return false;
  }
  if (image.includes('..') || image.startsWith('-')) {
    return false;
  }
  return DIGEST_PINNED_IMAGE_PATTERN.test(image);
}

export type NodeEnrollCapability = 'filesystem' | 'git' | 'editor-context' | 'execution';

export interface EnrollNodeOptions {
  readonly gatewayUrl: string;
  readonly namespaceId: string;
  readonly name?: string;
  readonly credentialsPath: string;
  readonly capabilities?: readonly NodeEnrollCapability[];
  readonly workspacePaths?: readonly string[];
  readonly hostType?: 'local' | 'cloud';
  readonly executionMode?: 'in-process' | 'subprocess' | 'container';
  readonly containerImage?: string;
  readonly projectIds?: readonly string[];
  readonly hardware?: NodeHardwarePassport;
  readonly hardwareOverrides?: CollectHardwarePassportOptions;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
}

export interface EnrollNodeResult {
  readonly hostId: string;
  readonly machineToken: string;
  readonly status: string;
  readonly gatewayUrl: string;
  readonly namespaceId: string;
  readonly credentialsPath: string;
  readonly hardware: NodeHardwarePassport;
}

function redactToken(message: string, token?: string): string {
  let sanitized = message.replace(ENROLL_TOKEN_PATTERN, '[REDACTED]');
  if (token && token.length > 0) {
    sanitized = sanitized.split(token).join('[REDACTED]');
  }
  return sanitized;
}

/**
 * Normalize and validate a Gateway base URL. Allows `https://` everywhere and
 * `http://` only for exact loopback hostnames (`localhost`, `127.0.0.1`).
 */
export function assertSecureGatewayUrl(rawUrl: string): string {
  const normalized = rawUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Invalid gateway URL: ${normalized}`);
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (!isHttps && !isLocalHttp) {
    throw new Error(
      `Insecure gateway URL rejected — must use HTTPS (HTTP allowed only for localhost or 127.0.0.1): ${normalized}`,
    );
  }

  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRegisterResponse(body: unknown): { hostId: string; machineToken: string; status: string } {
  const candidate = isRecord(body) && isRecord(body.data) ? body.data : body;
  if (!isRecord(candidate)) {
    throw new Error('Node enrollment failed: unexpected response payload');
  }
  const hostId = candidate.hostId;
  const machineToken = candidate.machineToken;
  const status = typeof candidate.status === 'string' && candidate.status.length > 0
    ? candidate.status
    : 'offline';

  if (typeof hostId !== 'string' || hostId.trim().length === 0) {
    throw new Error('Node enrollment failed: response missing valid hostId');
  }
  if (typeof machineToken !== 'string' || machineToken.trim().length === 0) {
    throw new Error('Node enrollment failed: response missing valid machineToken');
  }

  return { hostId, machineToken, status };
}

async function writeCredentialsAtomic(filePath: string, payload: Record<string, unknown>): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const serialized = JSON.stringify(payload, null, 2) + '\n';

  try {
    await writeFile(tmpPath, serialized, { encoding: 'utf-8', mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Enroll a node with the Gateway using `$KB_ENROLL_TOKEN`, sending its hardware
 * passport and atomically storing the issued credentials with mode `0o600`.
 */
export async function enrollNodeFromEnv(options: EnrollNodeOptions): Promise<EnrollNodeResult> {
  const rawToken =
    options.env !== undefined ? options.env[ENROLL_TOKEN_ENV] : process.env[ENROLL_TOKEN_ENV];
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';

  if (token.length === 0) {
    throw new Error(`Missing required ${ENROLL_TOKEN_ENV} environment variable for node enrollment`);
  }
  if (!token.startsWith(ENROLL_TOKEN_PREFIX)) {
    throw new Error(
      `Invalid ${ENROLL_TOKEN_ENV} format: enrollment token must start with "${ENROLL_TOKEN_PREFIX}"`,
    );
  }

  const gatewayUrl = assertSecureGatewayUrl(options.gatewayUrl);
  const namespaceId = options.namespaceId.trim();
  if (namespaceId.length === 0) {
    throw new Error('Node enrollment failed: namespaceId is required');
  }

  const hardware = options.hardware
    ? NodeHardwarePassportSchema.parse(options.hardware)
    : collectNodeHardwarePassport(options.hardwareOverrides);

  const resolvedHostType: 'local' | 'cloud' = options.hostType ?? 'cloud';
  const resolvedExecutionMode: 'in-process' | 'subprocess' | 'container' =
    options.executionMode ?? (resolvedHostType === 'cloud' ? 'container' : 'subprocess');
  if (resolvedHostType === 'cloud' && resolvedExecutionMode !== 'container') {
    throw new Error('Cloud execution nodes require --execution-mode container for OS-level isolation');
  }
  const rawEnvImage =
    options.env !== undefined
      ? options.env.KB_PLUGIN_CONTAINER_IMAGE
      : process.env.KB_PLUGIN_CONTAINER_IMAGE;
  const resolvedContainerImage =
    options.containerImage !== undefined
      ? options.containerImage.trim() || undefined
      : typeof rawEnvImage === 'string'
        ? rawEnvImage.trim() || undefined
        : undefined;
  if (
    resolvedHostType === 'cloud' &&
    resolvedContainerImage !== undefined &&
    !isDigestPinnedContainerImage(resolvedContainerImage)
  ) {
    throw new Error(
      `Cloud execution nodes require a digest-pinned containerImage (@sha256:<64-hex>): "${resolvedContainerImage}"`,
    );
  }
  const resolvedWorkspacePaths =
    options.workspacePaths && options.workspacePaths.length > 0
      ? [...options.workspacePaths]
      : [process.cwd()];

  const payload: Record<string, unknown> = {
    name: options.name?.trim() || osHostname(),
    namespaceId,
    capabilities: options.capabilities ? [...options.capabilities] : ['execution'],
    workspacePaths: resolvedWorkspacePaths,
    hardware,
    hostType: resolvedHostType,
    ...(options.projectIds !== undefined ? { projectIds: [...options.projectIds] } : {}),
  };

  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${gatewayUrl}/hosts/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    throw new Error(`Node enrollment request failed: ${redactToken(rawMessage, token)}`);
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    const detail = redactToken(bodyText.trim(), token);
    throw new Error(
      `Node enrollment failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('Node enrollment failed: invalid JSON response from Gateway');
  }

  const { hostId, machineToken, status } = parseRegisterResponse(body);

  try {
    await writeCredentialsAtomic(options.credentialsPath, {
      hostId,
      machineToken,
      status,
      gatewayUrl,
      namespaceId,
      hostType: resolvedHostType,
      workspacePaths: resolvedWorkspacePaths,
      execution: {
        mode: resolvedExecutionMode,
        timeoutMs: 120_000,
        ...(resolvedContainerImage !== undefined ? { containerImage: resolvedContainerImage } : {}),
      },
      hardware,
      enrolledAt: new Date().toISOString(),
    });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to persist node credentials: ${redactToken(rawMessage, token)}`);
  }

  return {
    hostId,
    machineToken,
    status,
    gatewayUrl,
    namespaceId,
    credentialsPath: options.credentialsPath,
    hardware,
  };
}
