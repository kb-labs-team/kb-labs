/**
 * @module @kb-labs/marketplace-api/routes/trust-and-sources
 * Platform-owned trust grant endpoints (`S-433`), multi-registry source
 * management (`S-434.1`), and authoritative PermissionDiffGate preflight
 * (`S-433.6`).
 */

import '../types.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  computePermissionsFingerprint,
  extractPermissionLabels,
  readMarketplaceTrustStore,
  revokeMarketplaceTrustGrant,
  upsertMarketplaceTrustGrant,
  type MarketplaceTrustGrant,
  type MarketplaceTrustScope,
  type TrustGrantMode,
} from '@kb-labs/core-platform';
import { createErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import {
  requireMarketplaceReadIdentity,
  requireMarketplaceTrustIdentity,
  requirePlatformSettingsWrite,
} from './auth-guard.js';

interface StoredRegistrySource {
  kind: 'registry';
  name: string;
  tier: 'official' | 'corporate' | 'community';
  url: string;
  signingPublicKey: string;
  authToken?: string;
}

interface StoredNpmSource {
  kind: 'npm';
  name: string;
  url: string;
}

type StoredSource = StoredRegistrySource | StoredNpmSource;

function resolvePlatformConfigPath(platformRoot: string): string {
  const candidates = [
    path.join(platformRoot, '.kb', 'kb.config.json'),
    path.join(platformRoot, '.kb', 'kb.config.jsonc'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

function stripJsonComments(input: string): string {
  // Remove // line comments and /* */ block comments outside string literals.
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') { i++; }
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) { i++; }
      i++;
      continue;
    }
    if (ch === ',') {
      // Strip trailing comma only outside string literals.
      let j = i + 1;
      while (j < input.length && (input[j] === ' ' || input[j] === '\t' || input[j] === '\r' || input[j] === '\n')) {
        j++;
      }
      if (input[j] === '}' || input[j] === ']') {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function readRawConfig(platformRoot: string): { path: string; config: Record<string, unknown> } {
  const configPath = resolvePlatformConfigPath(platformRoot);
  if (!existsSync(configPath)) {
    return { path: path.join(platformRoot, '.kb', 'kb.config.json'), config: {} };
  }
  const raw = readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(stripJsonComments(raw)) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Configuration file ${configPath} must contain a JSON object.`);
  }
  return { path: configPath, config: parsed as Record<string, unknown> };
}

function writeRawConfig(configPath: string, config: Record<string, unknown>): void {
  // Always write standard JSON to the resolved .json file (never overwrite a .jsonc file silently with comments stripped).
  const targetPath = configPath.endsWith('.jsonc')
    ? path.join(path.dirname(configPath), 'kb.config.json')
    : configPath;
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, targetPath);
}

function computeKeyFingerprint(publicKey: string): string {
  return createHash('sha256').update(publicKey.trim(), 'utf8').digest('hex').slice(0, 16);
}

function normalizeConfiguredSources(config: Record<string, unknown>): StoredSource[] {
  const marketplace = config.marketplace && typeof config.marketplace === 'object' && !Array.isArray(config.marketplace)
    ? (config.marketplace as Record<string, unknown>)
    : undefined;
  const sources = Array.isArray(marketplace?.sources) ? marketplace.sources : [];
  const out: StoredSource[] = [];
  sources.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return; }
    const entry = raw as Record<string, unknown>;
    if (entry.kind === 'registry' && typeof entry.url === 'string' && typeof entry.signingPublicKey === 'string') {
      const name = typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : index === 0 ? 'official' : `registry-${index + 1}`;
      const tier = entry.tier === 'official' || entry.tier === 'corporate' || entry.tier === 'community'
        ? entry.tier
        : index === 0 ? 'official' : 'corporate';
      out.push({
        kind: 'registry',
        name,
        tier,
        url: entry.url,
        signingPublicKey: entry.signingPublicKey,
        ...(typeof entry.authToken === 'string' && entry.authToken ? { authToken: entry.authToken } : {}),
      });
    } else if (entry.kind === 'npm' && typeof entry.url === 'string') {
      out.push({ kind: 'npm', name: 'npm', url: entry.url });
    }
  });
  return out;
}

function serializeSource(source: StoredSource): Record<string, unknown> {
  if (source.kind === 'npm') {
    // NpmMarketplaceSourceSchema sets additionalProperties: false (no `name` field).
    return { kind: 'npm', url: source.url };
  }
  return {
    kind: 'registry',
    name: source.name,
    tier: source.tier,
    url: source.url,
    signingPublicKey: source.signingPublicKey,
    ...(source.authToken ? { authToken: source.authToken } : {}),
  };
}

function redactSource(source: StoredSource) {
  if (source.kind === 'npm') {
    return {
      kind: 'npm' as const,
      name: source.name,
      url: source.url,
      tier: 'community' as const,
      hasAuthToken: false,
    };
  }
  return {
    kind: 'registry' as const,
    name: source.name,
    tier: source.tier,
    url: source.url,
    keyFingerprint: computeKeyFingerprint(source.signingPublicKey),
    hasAuthToken: Boolean(source.authToken),
  };
}

function isLocalTopology(): boolean {
  return process.env.KB_SECURED_MODE !== 'true' && process.env.KB_TOPOLOGY !== 'secured';
}

export function registerTrustAndSourcesRoutes(server: FastifyInstance): void {
  // ── Trust Grant Store (S-433.1, S-433.4, S-433.5) ─────────────────────────

  server.get('/trust', {
    schema: {
      querystring: { type: 'object', additionalProperties: false },
    },
  }, async (request, reply) => {
    if (!requireMarketplaceReadIdentity(request.headers, reply)) { return; }
    const platformRoot = server.marketplace.getPlatformRoot();
    const store = readMarketplaceTrustStore(platformRoot);
    return {
      ok: true,
      data: {
        schema: store.schema,
        grants: store.grants,
        topology: isLocalTopology() ? 'local' : 'secured',
      },
    };
  });

  server.post<{
    Body: {
      id: string;
      kind?: string;
      scope: MarketplaceTrustScope;
      projectId?: string;
      mode?: TrustGrantMode;
      version: string;
      artifactSha256?: string;
      resolvedPath?: string;
      source: string;
      keyId?: string;
      permissions?: unknown;
      permissionsFingerprint?: string;
      isLinked?: boolean;
    };
  }>('/trust/grant', {
    schema: {
      body: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1 },
          kind: { type: 'string', minLength: 1 },
          scope: { enum: ['platform', 'project'] },
          projectId: { type: 'string', minLength: 1 },
          mode: { enum: ['pinned', 'live-dev-path'] },
          version: { type: 'string', minLength: 1 },
          artifactSha256: { type: 'string', minLength: 1 },
          resolvedPath: { type: 'string', minLength: 1 },
          source: { type: 'string', minLength: 1 },
          keyId: { type: 'string', minLength: 1 },
          permissions: {},
          permissionsFingerprint: { type: 'string', minLength: 1 },
          isLinked: { type: 'boolean' },
        },
        required: ['id', 'scope', 'version', 'source'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const auth = requireMarketplaceTrustIdentity(request.headers, reply);
    if (!auth.ok) { return; }

    const body = request.body;
    const mode: TrustGrantMode = body.mode ?? 'pinned';
    const topology = isLocalTopology() ? 'local' : 'secured';

    if (mode === 'live-dev-path' && topology !== 'local') {
      return reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          message: 'Trust live dev path is only available in local topology.',
          hint: 'Use a pinned trust grant tied to version and artifact SHA-256 in secured deployments.',
        }),
      });
    }
    if (mode === 'live-dev-path' && body.isLinked !== true) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'isLinked' },
          message: 'Trust live dev path is only allowed for packages installed with --link.',
        }),
      });
    }
    if (mode === 'pinned' && (!body.artifactSha256 || !/^[a-f0-9]{64}$/i.test(body.artifactSha256))) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'artifactSha256' },
          message: 'Pinned trust grants require a 64-character hex artifact SHA-256 digest.',
        }),
      });
    }

    const permissionsFingerprint = body.permissionsFingerprint
      ?? computePermissionsFingerprint(body.permissions);

    const platformRoot = server.marketplace.getPlatformRoot();
    const normalizedResolvedPath = body.resolvedPath
      ? (path.isAbsolute(body.resolvedPath)
        ? path.resolve(body.resolvedPath)
        : path.resolve(platformRoot, body.resolvedPath))
      : undefined;

    const grant: MarketplaceTrustGrant = {
      id: body.id,
      kind: body.kind ?? 'plugin',
      scope: body.scope,
      ...(body.projectId ? { projectId: body.projectId } : {}),
      mode,
      version: body.version,
      ...(body.artifactSha256 ? { artifactSha256: body.artifactSha256 } : {}),
      ...(normalizedResolvedPath ? { resolvedPath: normalizedResolvedPath } : {}),
      source: body.source,
      ...(body.keyId ? { keyId: body.keyId } : {}),
      permissionsFingerprint,
      grantedAt: new Date().toISOString(),
      grantedBy: auth.grantedBy,
    };

    try {
      const saved = upsertMarketplaceTrustGrant(
        platformRoot,
        grant,
        { topology, isLinked: body.isLinked },
      );
      return { ok: true, data: { grant: saved } };
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'mode' },
          message: error instanceof Error ? error.message : String(error),
        }),
      });
    }
  });

  server.post<{
    Body: {
      id: string;
      kind?: string;
      scope?: MarketplaceTrustScope;
      projectId?: string;
    };
  }>('/trust/revoke', {
    schema: {
      body: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1 },
          kind: { type: 'string', minLength: 1 },
          scope: { enum: ['platform', 'project'] },
          projectId: { type: 'string', minLength: 1 },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const auth = requireMarketplaceTrustIdentity(request.headers, reply);
    if (!auth.ok) { return; }

    const revoked = revokeMarketplaceTrustGrant(server.marketplace.getPlatformRoot(), {
      id: request.body.id,
      ...(request.body.kind ? { kind: request.body.kind } : {}),
      ...(request.body.scope ? { scope: request.body.scope } : {}),
      ...(request.body.projectId !== undefined ? { projectId: request.body.projectId } : {}),
    });

    return { ok: true, data: { revoked, requiresReload: revoked } };
  });

  // ── Multi-Registry Sources (S-434.1) ──────────────────────────────────────

  server.get('/sources', {
    schema: {
      querystring: { type: 'object', additionalProperties: false },
    },
  }, async (request, reply) => {
    if (!requireMarketplaceReadIdentity(request.headers, reply)) { return; }
    try {
      const { config } = readRawConfig(server.marketplace.getPlatformRoot());
      const sources = normalizeConfiguredSources(config).map(redactSource);
      return { ok: true, data: { sources } };
    } catch (error) {
      return reply.code(500).send({
        ok: false,
        error: createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: 'marketplace.sources', reason: error instanceof Error ? error.message : String(error) },
          message: error instanceof Error ? error.message : String(error),
        }),
      });
    }
  });

  server.post<{
    Body: {
      name: string;
      url: string;
      signingPublicKey: string;
      tier?: 'official' | 'corporate' | 'community';
      authToken?: string;
    };
  }>('/sources', {
    schema: {
      body: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-z0-9][a-z0-9-_]*$' },
          url: { type: 'string', minLength: 1, format: 'uri' },
          signingPublicKey: { type: 'string', minLength: 1 },
          tier: { enum: ['official', 'corporate', 'community'] },
          authToken: { type: 'string', minLength: 1 },
        },
        required: ['name', 'url', 'signingPublicKey'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    if (!requirePlatformSettingsWrite(request.headers, reply)) { return; }
    const platformRoot = server.marketplace.getPlatformRoot();
    let loaded: { path: string; config: Record<string, unknown> };
    try {
      loaded = readRawConfig(platformRoot);
    } catch (error) {
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: 'marketplace.sources', reason: error instanceof Error ? error.message : String(error) },
          message: `Refusing to modify unreadable config: ${error instanceof Error ? error.message : String(error)}`,
        }),
      });
    }
    const existing = normalizeConfiguredSources(loaded.config);
    const nextEntry: StoredRegistrySource = {
      kind: 'registry',
      name: request.body.name.trim(),
      tier: request.body.tier ?? 'corporate',
      url: request.body.url.trim(),
      signingPublicKey: request.body.signingPublicKey.trim(),
      ...(request.body.authToken ? { authToken: request.body.authToken } : {}),
    };
    const filtered = existing.filter((entry) => entry.name !== nextEntry.name);
    const nextSources = [...filtered, nextEntry];
    const nextConfig: Record<string, unknown> = {
      ...loaded.config,
      marketplace: {
        ...(loaded.config.marketplace && typeof loaded.config.marketplace === 'object' && !Array.isArray(loaded.config.marketplace)
          ? (loaded.config.marketplace as Record<string, unknown>)
          : {}),
        sources: nextSources.map(serializeSource),
      },
    };
    writeRawConfig(loaded.path, nextConfig);
    return { ok: true, data: { source: redactSource(nextEntry), sources: nextSources.map(redactSource) } };
  });

  server.delete<{ Params: { name: string } }>('/sources/:name', async (request, reply) => {
    if (!requirePlatformSettingsWrite(request.headers, reply)) { return; }
    const targetName = request.params.name.trim();
    const platformRoot = server.marketplace.getPlatformRoot();
    let loaded: { path: string; config: Record<string, unknown> };
    try {
      loaded = readRawConfig(platformRoot);
    } catch (error) {
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: 'marketplace.sources', reason: error instanceof Error ? error.message : String(error) },
          message: `Refusing to modify unreadable config: ${error instanceof Error ? error.message : String(error)}`,
        }),
      });
    }
    const existing = normalizeConfiguredSources(loaded.config);
    const nextSources = existing.filter((entry) => entry.name !== targetName);
    if (nextSources.length === existing.length) {
      return reply.code(404).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: `Marketplace source "${targetName}" was not found.`,
        }),
      });
    }
    const nextConfig: Record<string, unknown> = {
      ...loaded.config,
      marketplace: {
        ...(loaded.config.marketplace && typeof loaded.config.marketplace === 'object' && !Array.isArray(loaded.config.marketplace)
          ? (loaded.config.marketplace as Record<string, unknown>)
          : {}),
        sources: nextSources.map(serializeSource),
      },
    };
    writeRawConfig(loaded.path, nextConfig);
    return { ok: true, data: { removed: targetName, sources: nextSources.map(redactSource) } };
  });

  // ── Authoritative PermissionDiffGate preflight (S-433.6) ──────────────────

  server.post<{
    Body: {
      canonicalId: string;
      kind?: string;
      scope: MarketplaceTrustScope;
      projectId?: string;
      source?: string;
      targetVersion?: string;
      targetDigest?: string;
      currentPermissions?: unknown;
      nextPermissions?: unknown;
    };
  }>('/packages/plan', {
    schema: {
      body: {
        type: 'object',
        properties: {
          canonicalId: { type: 'string', minLength: 1 },
          kind: { type: 'string', minLength: 1 },
          scope: { enum: ['platform', 'project'] },
          projectId: { type: 'string', minLength: 1 },
          source: { type: 'string', minLength: 1 },
          targetVersion: { type: 'string', minLength: 1 },
          targetDigest: { type: 'string', minLength: 1 },
          currentPermissions: {},
          nextPermissions: {},
        },
        required: ['canonicalId', 'scope'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    if (!requireMarketplaceReadIdentity(request.headers, reply)) { return; }
    const current = extractPermissionLabels(request.body.currentPermissions);
    const next = extractPermissionLabels(request.body.nextPermissions);
    const currentSet = new Set(current);
    const nextSet = new Set(next);
    const addedPermissions = next.filter((perm) => !currentSet.has(perm));
    const removedPermissions = current.filter((perm) => !nextSet.has(perm));
    const permissionsFingerprint = computePermissionsFingerprint(next);
    const targetDigest = request.body.targetDigest
      ?? createHash('sha256')
        .update(`${request.body.canonicalId}@${request.body.targetVersion ?? 'latest'}:${permissionsFingerprint}`, 'utf8')
        .digest('hex');

    return {
      ok: true,
      data: {
        canonicalId: request.body.canonicalId,
        kind: request.body.kind ?? 'plugin',
        scope: request.body.scope,
        ...(request.body.projectId ? { projectId: request.body.projectId } : {}),
        source: request.body.source ?? 'registry',
        targetVersion: request.body.targetVersion ?? 'latest',
        targetDigest,
        currentPermissions: current,
        nextPermissions: next,
        addedPermissions,
        removedPermissions,
        permissionsFingerprint,
        requiresApproval: addedPermissions.length > 0,
      },
    };
  });
}
