/**
 * @module @kb-labs/marketplace-api/routes/trust-and-sources
 * Platform-owned trust grant endpoints (`S-433`), multi-registry source
 * management (`S-434.1`), and authoritative PermissionDiffGate preflight
 * (`S-433.6`).
 */

import '../types.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpath as realpathCb, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import {
  computePermissionsFingerprint,
  extractPermissionLabels,
  readMarketplaceTrustStore,
  resolveKbHome,
  revokeMarketplaceTrustGrant,
  upsertMarketplaceTrustGrant,
  type MarketplaceTrustGrant,
  type MarketplaceTrustScope,
  type TrustGrantMode,
} from '@kb-labs/core-platform';
import { createErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import type { RegistryCatalogPackage, ScopeContext } from '@kb-labs/marketplace-contracts';
import {
  requireMarketplaceReadIdentity,
  requireMarketplaceTrustIdentity,
  requirePlatformSettingsWrite,
} from './auth-guard.js';
import {
  lookupCatalogPackageForSpec,
  resolveAuthoritativeInstalledPermissions,
  resolveAuthoritativeInstalledPermissionsResult,
} from './packages.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const realpathNative = promisify(realpathCb.native);
const PROJECT_ID_PREFIX = 'prj_';
const PROJECT_ID_HEX_LENGTH = 16;

function deriveCanonicalProjectId(canonicalPath: string): string {
  let value = canonicalPath.normalize('NFC');
  const root = path.parse(value).root;
  while (value.length > root.length && (value.endsWith('/') || value.endsWith('\\'))) {
    value = value.slice(0, -1);
  }
  if (process.platform === 'win32') {
    value = value.toLowerCase();
  }
  return `${PROJECT_ID_PREFIX}${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, PROJECT_ID_HEX_LENGTH)}`;
}

async function resolveAuthoritativeProjectRoot(
  server: FastifyInstance,
  projectId: string,
): Promise<string | undefined> {
  if (typeof server.resolveProjectRoot === 'function') {
    try {
      return await server.resolveProjectRoot(projectId);
    } catch {
      return undefined;
    }
  }
  try {
    const registryPath = path.join(resolveKbHome(), 'projects.json');
    if (!existsSync(registryPath)) {
      return undefined;
    }
    const parsed = JSON.parse(readFileSync(registryPath, 'utf-8')) as unknown;
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.projects)) {
      return undefined;
    }
    const record = parsed.projects.find((item) => (
      isRecord(item)
      && item.id === projectId
      && item.status === 'active'
      && typeof item.path === 'string'
      && path.isAbsolute(item.path)
    )) as { path: string } | undefined;
    if (!record) {
      return undefined;
    }
    const canonical = await realpathNative(record.path);
    if (!statSync(canonical).isDirectory()) {
      return undefined;
    }
    return deriveCanonicalProjectId(canonical) === projectId ? canonical : undefined;
  } catch {
    return undefined;
  }
}

async function resolveValidatedProjectScope(
  server: FastifyInstance,
  input: { scope: 'platform' | 'project'; projectId?: string; projectRoot?: string },
): Promise<{ ok: true; projectRoot?: string } | { ok: false; message: string }> {
  if (input.scope !== 'project') {
    return { ok: true };
  }
  if (input.projectId) {
    const registeredProjectRoot = await resolveAuthoritativeProjectRoot(server, input.projectId);
    if (!registeredProjectRoot) {
      return { ok: false, message: 'Project ID could not be resolved to an active registered project.' };
    }
    if (input.projectRoot) {
      const suppliedReal = await realpathNative(input.projectRoot).catch(() => null);
      const registeredReal = await realpathNative(registeredProjectRoot).catch(() => null);
      if (!suppliedReal || !registeredReal || suppliedReal !== registeredReal) {
        return { ok: false, message: 'Supplied projectRoot does not match registered projectId.' };
      }
    }
    return { ok: true, projectRoot: registeredProjectRoot };
  }
  return { ok: true, ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}) };
}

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

const SOURCE_CONFIG_LAYER_ORDER = [
  'kb.config.json',
  'kb.config.jsonc',
  path.join('.kb', 'kb.config.json'),
  path.join('.kb', 'kb.config.jsonc'),
  'kb.config.local.json',
  'kb.config.local.jsonc',
  path.join('.kb', 'kb.config.local.json'),
  path.join('.kb', 'kb.config.local.jsonc'),
] as const;

function resolveSharedStateDir(platformRoot: string): string | undefined {
  const normalized = path.resolve(platformRoot);
  if (path.basename(path.dirname(normalized)) === 'versions') {
    return path.resolve(normalized, '..', '..', 'state');
  }
  if (path.basename(normalized) === 'current') {
    return path.resolve(normalized, '..', 'state');
  }
  const direct = path.join(normalized, 'state');
  return existsSync(direct) ? direct : undefined;
}

function listSourceConfigFiles(platformRoot: string): Array<{ filePath: string; isExternalLayer: boolean }> {
  const candidates: Array<{ filePath: string; isExternalLayer: boolean }> = [];
  const generatedDir = path.join(platformRoot, '.kb', 'generated');
  if (existsSync(generatedDir)) {
    const names = readdirSync(generatedDir)
      .filter((name) => name.endsWith('.json') || name.endsWith('.jsonc'))
      .sort();
    for (const name of names) {
      candidates.push({ filePath: path.join(generatedDir, name), isExternalLayer: true });
    }
  }
  const sharedStateDir = resolveSharedStateDir(platformRoot);
  if (sharedStateDir) {
    candidates.push(
      { filePath: path.join(sharedStateDir, 'kb.config.json'), isExternalLayer: true },
      { filePath: path.join(sharedStateDir, 'kb.config.jsonc'), isExternalLayer: true },
    );
  }
  for (const relativePath of SOURCE_CONFIG_LAYER_ORDER) {
    candidates.push({
      filePath: path.join(platformRoot, relativePath),
      isExternalLayer: relativePath !== path.join('.kb', 'kb.config.json'),
    });
  }
  const seen = new Set<string>();
  const resolved: Array<{ filePath: string; isExternalLayer: boolean }> = [];
  for (const entry of candidates) {
    if (!existsSync(entry.filePath)) { continue; }
    let canonical: string;
    try {
      canonical = realpathSync(entry.filePath);
    } catch {
      canonical = path.resolve(entry.filePath);
    }
    if (seen.has(canonical)) { continue; }
    seen.add(canonical);
    resolved.push(entry);
  }
  return resolved;
}

function resolveSourcesWriteTarget(platformRoot: string, forceLocal = false): string {
  const localJsonPath = path.join(platformRoot, '.kb', 'kb.config.local.json');
  const platformJsoncPath = path.join(platformRoot, '.kb', 'kb.config.jsonc');
  if (forceLocal || existsSync(localJsonPath) || existsSync(platformJsoncPath)) {
    return localJsonPath;
  }
  return path.join(platformRoot, '.kb', 'kb.config.json');
}

function assertNoShadowingLocalJsonc(platformRoot: string): void {
  const localJsoncPath = path.join(platformRoot, '.kb', 'kb.config.local.jsonc');
  if (!existsSync(localJsoncPath)) { return; }
  const parsed = readJsonObjectFile(localJsoncPath);
  const marketplace = parsed.marketplace && typeof parsed.marketplace === 'object' && !Array.isArray(parsed.marketplace)
    ? (parsed.marketplace as Record<string, unknown>)
    : undefined;
  if (marketplace && Array.isArray(marketplace.sources)) {
    throw new Error('.kb/kb.config.local.jsonc defines marketplace.sources and takes precedence over .kb/kb.config.local.json. Edit it directly or move sources to .kb/kb.config.local.json.');
  }
}

function readJsonObjectFile(filePath: string): Record<string, unknown> {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(stripJsonComments(raw)) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Configuration file ${filePath} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function readEffectiveSources(platformRoot: string, forceLocal = false): {
  targetPath: string;
  targetConfig: Record<string, unknown>;
  sources: StoredSource[];
} {
  let effectiveSources: StoredSource[] = [];
  let hasExternalSourceLayer = false;
  for (const { filePath, isExternalLayer } of listSourceConfigFiles(platformRoot)) {
    const parsed = readJsonObjectFile(filePath);
    const marketplace = parsed.marketplace && typeof parsed.marketplace === 'object' && !Array.isArray(parsed.marketplace)
      ? (parsed.marketplace as Record<string, unknown>)
      : undefined;
    if (marketplace && Array.isArray(marketplace.sources)) {
      effectiveSources = normalizeConfiguredSources(parsed);
      if (isExternalLayer) {
        hasExternalSourceLayer = true;
      }
    }
  }
  const hasAnyToken = effectiveSources.some(s => s.kind === 'registry' && Boolean(s.authToken));
  const targetPath = resolveSourcesWriteTarget(platformRoot, forceLocal || hasAnyToken || hasExternalSourceLayer);
  const targetConfig = existsSync(targetPath) ? readJsonObjectFile(targetPath) : {};
  return { targetPath, targetConfig, sources: effectiveSources };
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

function writeRawConfig(targetPath: string, config: Record<string, unknown>): void {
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

let sourcesMutationTail: Promise<void> = Promise.resolve();

function withSourcesMutationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = sourcesMutationTail.then(fn, fn);
  sourcesMutationTail = run.then(() => undefined, () => undefined);
  return run;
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
      projectRoot?: string;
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
          projectRoot: { type: 'string', minLength: 1 },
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

    const validatedScope = await resolveValidatedProjectScope(server, body);
    if (!validatedScope.ok) {
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', {
          details: { packageId: body.id },
          message: validatedScope.message,
        }),
      });
    }
    const effectiveProjectRoot = validatedScope.projectRoot;
    const scopeCtx: ScopeContext = {
      scope: body.scope,
      ...(effectiveProjectRoot ? { projectRoot: effectiveProjectRoot } : {}),
    };
    const svc = server.marketplace as unknown as {
      getEntry?: (ctx: ScopeContext, id: string) => Promise<Record<string, unknown> | null>;
      list?: (ctx: ScopeContext) => Promise<Array<Record<string, unknown>>>;
    };
    let installedEntry: Record<string, unknown> | null = null;
    try {
      if (typeof svc.getEntry === 'function') {
        installedEntry = await svc.getEntry(scopeCtx, body.id);
      } else if (typeof svc.list === 'function') {
        const entries = await svc.list(scopeCtx);
        installedEntry = entries.find((item) => item.id === body.id) ?? null;
      }
    } catch {
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', {
          details: { packageId: body.id },
          message: 'Installed package inventory could not be read or validated.',
        }),
      });
    }

    let catalogPkg: RegistryCatalogPackage | null = null;
    let catalogPermissions: unknown = undefined;
    if (body.source === 'registry') {
      const specForLookup = body.version ? `${body.id}@${body.version}` : body.id;
      const lookup = await lookupCatalogPackageForSpec(server.marketplace, specForLookup);
      if (lookup.status === 'transport-error') {
        return reply.code(502).send({
          ok: false,
          error: createErrorEnvelope('KB_MARKETPLACE_TRANSPORT_FAILED', {
            details: { package: body.id, scope: body.scope },
          }),
        });
      }
      if (lookup.status === 'ambiguous') {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'id', candidates: lookup.matches.join(', ') },
            message: `Package identity "${body.id}" is ambiguous in the Registry. Specify a scoped identity.`,
          }),
        });
      }
      if (lookup.status === 'found') {
        catalogPkg = lookup.pkg;
        const targetVer = catalogPkg.versions.find((v) => v.version === body.version);
        if (!targetVer) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'version' },
              message: `Version "${body.version}" of "${body.id}" was not found in the Registry.`,
            }),
          });
        }
        catalogPermissions = targetVer.meta?.permissions ?? catalogPkg.meta.permissions;
      }
    }

    let permissionsFingerprint: string;
    const isRequestedVersionInstalled = installedEntry !== null
      && (body.source !== 'registry' || installedEntry.version === body.version);
    if (isRequestedVersionInstalled || catalogPermissions !== undefined) {
      let authoritativePermissions: unknown;
      if (isRequestedVersionInstalled) {
        const resolved = await resolveAuthoritativeInstalledPermissionsResult(
          server.marketplace,
          scopeCtx,
          body.id,
          catalogPkg,
        );
        if (resolved.status !== 'resolved') {
          return reply.code(409).send({
            ok: false,
            error: createErrorEnvelope('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', {
              details: { packageId: body.id },
              message: resolved.status === 'unresolved'
                ? resolved.reason
                : 'Authoritative permissions for the installed package could not be verified.',
            }),
          });
        }
        authoritativePermissions = resolved.permissions;
      } else {
        authoritativePermissions = catalogPermissions;
      }
      const authoritativeFingerprint = computePermissionsFingerprint(authoritativePermissions);
      const fingerprintMismatch = body.permissionsFingerprint !== undefined
        && body.permissionsFingerprint !== authoritativeFingerprint;
      const permissionsMismatch = body.permissions !== undefined
        && computePermissionsFingerprint(body.permissions) !== authoritativeFingerprint;
      if (fingerprintMismatch || permissionsMismatch) {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', {
            details: {
              packageId: body.id,
              permissionsFingerprint: authoritativeFingerprint,
            },
            message: 'Requested trust permissions do not match the authoritative package permissions.',
          }),
        });
      }
      permissionsFingerprint = authoritativeFingerprint;
    } else {
      if (body.permissions === undefined && body.permissionsFingerprint === undefined) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'permissions' },
            message: 'Trust grants for uninstalled packages require explicit permissions or permissionsFingerprint.',
          }),
        });
      }
      permissionsFingerprint = body.permissionsFingerprint
        ?? computePermissionsFingerprint(body.permissions);
    }

    const platformRoot = server.marketplace.getPlatformRoot();
    let relativeBase = platformRoot;
    if (body.scope === 'project') {
      if (effectiveProjectRoot) {
        relativeBase = path.resolve(effectiveProjectRoot);
      } else if (typeof server.marketplace.resolveScopeRoot === 'function') {
        try {
          relativeBase = server.marketplace.resolveScopeRoot(scopeCtx);
        } catch {
          return reply.code(409).send({
            ok: false,
            error: createErrorEnvelope('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', {
              details: { packageId: body.id },
              message: 'Project scope root could not be resolved.',
            }),
          });
        }
      } else {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', {
            details: { packageId: body.id },
            message: 'Project scope root could not be resolved.',
          }),
        });
      }
    }
    const normalizedResolvedPath = body.resolvedPath
      ? (path.isAbsolute(body.resolvedPath)
        ? path.resolve(body.resolvedPath)
        : path.resolve(relativeBase, body.resolvedPath))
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
      const { sources } = readEffectiveSources(server.marketplace.getPlatformRoot());
      return { ok: true, data: { sources: sources.map(redactSource) } };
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
    if (request.body.authToken !== undefined) {
      if (request.body.authToken.includes('${')) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'authToken' },
            message: 'Environment interpolation syntax is not allowed in API-submitted authToken.',
          }),
        });
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(request.body.url.trim());
      } catch {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'url' },
            message: 'Registry URL is invalid.',
          }),
        });
      }
      if (parsedUrl.protocol !== 'https:') {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'url' },
            message: 'authToken requires an HTTPS registry URL.',
          }),
        });
      }
    }
    return withSourcesMutationLock(async () => {
    let loaded: { targetPath: string; targetConfig: Record<string, unknown>; sources: StoredSource[] };
    try {
      assertNoShadowingLocalJsonc(platformRoot);
      loaded = readEffectiveSources(platformRoot, Boolean(request.body.authToken));
    } catch (error) {
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: 'marketplace.sources', reason: error instanceof Error ? error.message : String(error) },
          message: `Refusing to modify config: ${error instanceof Error ? error.message : String(error)}`,
        }),
      });
    }
    const existing = loaded.sources;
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
      ...loaded.targetConfig,
      marketplace: {
        ...(loaded.targetConfig.marketplace && typeof loaded.targetConfig.marketplace === 'object' && !Array.isArray(loaded.targetConfig.marketplace)
          ? (loaded.targetConfig.marketplace as Record<string, unknown>)
          : {}),
        sources: nextSources.map(serializeSource),
      },
    };
    const previousBytes = existsSync(loaded.targetPath) ? readFileSync(loaded.targetPath) : null;
    writeRawConfig(loaded.targetPath, nextConfig);
    try {
      await server.marketplace.reloadSources?.();
    } catch (error) {
      if (previousBytes === null) {
        try { unlinkSync(loaded.targetPath); } catch { /* best-effort rollback */ }
      } else {
        const rollbackTmp = `${loaded.targetPath}.${process.pid}.${Date.now()}.rollback`;
        writeFileSync(rollbackTmp, previousBytes, { mode: 0o600 });
        renameSync(rollbackTmp, loaded.targetPath);
      }
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: 'marketplace.sources', reason: error instanceof Error ? error.message : String(error) },
          message: `Failed to reload marketplace sources; rolled back change: ${error instanceof Error ? error.message : String(error)}`,
        }),
      });
    }
    return { ok: true, data: { source: redactSource(nextEntry), sources: nextSources.map(redactSource) } };
    });
  });

  server.delete<{ Params: { name: string } }>('/sources/:name', async (request, reply) => {
    if (!requirePlatformSettingsWrite(request.headers, reply)) { return; }
    const targetName = request.params.name.trim();
    const platformRoot = server.marketplace.getPlatformRoot();
    return withSourcesMutationLock(async () => {
    let loaded: { targetPath: string; targetConfig: Record<string, unknown>; sources: StoredSource[] };
    try {
      assertNoShadowingLocalJsonc(platformRoot);
      loaded = readEffectiveSources(platformRoot);
    } catch (error) {
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: 'marketplace.sources', reason: error instanceof Error ? error.message : String(error) },
          message: `Refusing to modify config: ${error instanceof Error ? error.message : String(error)}`,
        }),
      });
    }
    const existing = loaded.sources;
    const nextSources = existing.filter((entry) => entry.name !== targetName);
    if (nextSources.length === existing.length) {
      return reply.code(404).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: `Marketplace source "${targetName}" was not found.`,
        }),
      });
    }
    if (nextSources.length === 0) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'name' },
          message: 'Cannot remove the last remaining Marketplace source.',
          hint: 'Add another registry or npm source before removing this one.',
        }),
      });
    }
    const nextConfig: Record<string, unknown> = {
      ...loaded.targetConfig,
      marketplace: {
        ...(loaded.targetConfig.marketplace && typeof loaded.targetConfig.marketplace === 'object' && !Array.isArray(loaded.targetConfig.marketplace)
          ? (loaded.targetConfig.marketplace as Record<string, unknown>)
          : {}),
        sources: nextSources.map(serializeSource),
      },
    };
    const previousBytes = existsSync(loaded.targetPath) ? readFileSync(loaded.targetPath) : null;
    writeRawConfig(loaded.targetPath, nextConfig);
    try {
      await server.marketplace.reloadSources?.();
    } catch (error) {
      if (previousBytes === null) {
        try { unlinkSync(loaded.targetPath); } catch { /* best-effort rollback */ }
      } else {
        const rollbackTmp = `${loaded.targetPath}.${process.pid}.${Date.now()}.rollback`;
        writeFileSync(rollbackTmp, previousBytes, { mode: 0o600 });
        renameSync(rollbackTmp, loaded.targetPath);
      }
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: 'marketplace.sources', reason: error instanceof Error ? error.message : String(error) },
          message: `Failed to reload marketplace sources; rolled back change: ${error instanceof Error ? error.message : String(error)}`,
        }),
      });
    }
    return { ok: true, data: { removed: targetName, sources: nextSources.map(redactSource) } };
    });
  });

  // ── Authoritative PermissionDiffGate preflight (S-433.6) ──────────────────

  server.post<{
    Body: {
      canonicalId: string;
      kind?: string;
      scope: MarketplaceTrustScope;
      projectId?: string;
      projectRoot?: string;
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
          projectRoot: { type: 'string', minLength: 1 },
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
    const validatedPlanScope = await resolveValidatedProjectScope(server, request.body);
    if (!validatedPlanScope.ok) {
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', {
          details: { packageId: request.body.canonicalId },
          message: validatedPlanScope.message,
        }),
      });
    }
    let currentPermissionsInput = request.body.currentPermissions;
    let nextPermissionsInput = request.body.nextPermissions;
    let resolvedDigest: string | undefined = request.body.targetDigest;
    let catalogPkg = null;

    if ((request.body.source ?? 'registry') === 'registry') {
      const specForLookup = request.body.targetVersion && request.body.targetVersion !== 'latest'
        ? `${request.body.canonicalId}@${request.body.targetVersion}`
        : request.body.canonicalId;
      const lookup = await lookupCatalogPackageForSpec(server.marketplace, specForLookup);
      if (lookup.status === 'transport-error') {
        return reply.code(502).send({
          ok: false,
          error: createErrorEnvelope('KB_MARKETPLACE_TRANSPORT_FAILED', {
            details: { package: request.body.canonicalId, scope: request.body.scope },
          }),
        });
      }
      if (lookup.status === 'ambiguous') {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'canonicalId', matches: lookup.matches },
            message: `Package identity "${request.body.canonicalId}" is ambiguous in the Registry. Specify a scoped identity.`,
          }),
        });
      }
      if (lookup.status === 'found') {
        catalogPkg = lookup.pkg;
        const targetVer = request.body.targetVersion && request.body.targetVersion !== 'latest'
          ? catalogPkg.versions.find((v) => v.version === request.body.targetVersion)
          : catalogPkg.versions.find((v) => v.version === catalogPkg!.meta.version) ?? catalogPkg.versions[0];
        const catalogPermissions = targetVer?.meta?.permissions ?? catalogPkg.meta.permissions;
        // Always prefer authoritative Registry catalog metadata so /packages/plan matches enforcePermissionDiffApproval.
        if (catalogPermissions !== undefined) {
          nextPermissionsInput = catalogPermissions;
        }
        if (targetVer?.integrity) {
          resolvedDigest = targetVer.integrity;
        }
      }
    }

    if (currentPermissionsInput === undefined) {
      const scopeCtx = request.body.scope === 'project'
        ? { scope: 'project' as const, ...(validatedPlanScope.projectRoot ? { projectRoot: validatedPlanScope.projectRoot } : {}) }
        : { scope: 'platform' as const };
      currentPermissionsInput = await resolveAuthoritativeInstalledPermissions(
        server.marketplace,
        scopeCtx,
        request.body.canonicalId,
        catalogPkg,
      );
    }

    const current = extractPermissionLabels(currentPermissionsInput);
    const next = extractPermissionLabels(nextPermissionsInput);
    const currentSet = new Set(current);
    const nextSet = new Set(next);
    const addedPermissions = next.filter((perm) => !currentSet.has(perm));
    const removedPermissions = current.filter((perm) => !nextSet.has(perm));
    const permissionsFingerprint = computePermissionsFingerprint(next);

    return {
      ok: true,
      data: {
        canonicalId: request.body.canonicalId,
        kind: request.body.kind ?? 'plugin',
        scope: request.body.scope,
        ...(request.body.projectId ? { projectId: request.body.projectId } : {}),
        source: request.body.source ?? 'registry',
        targetVersion: request.body.targetVersion ?? 'latest',
        ...(resolvedDigest ? { targetDigest: resolvedDigest } : {}),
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
