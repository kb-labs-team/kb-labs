/**
 * @module @kb-labs/marketplace-api/routes/packages
 * REST routes for marketplace packages (plugins, adapters, etc.).
 *
 * The URL surface is intentionally action-oriented ("POST /packages/link")
 * rather than resource-style ("POST /packages/:id/link"). Plugin IDs carry
 * `@` and `/` (`@kb-labs/demo`), which round-trip badly through proxies
 * and API gateways as URL-encoded path segments. Every action takes its
 * target id from the request body instead, eliminating an entire class of
 * routing failures.
 *
 * GET  /packages          — list installed packages (query: scope, projectRoot, kind)
 * POST /packages/install  — install package(s)
 * POST /packages/uninstall— uninstall package(s)
 * POST /packages/link     — link a local path
 * POST /packages/unlink   — unlink a package
 * POST /packages/enable   — mark a package enabled
 * POST /packages/disable  — mark a package disabled
 * POST /packages/update   — update package(s) to latest
 */

import '../types.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { EntityKind } from '@kb-labs/plugin-contracts';
import {
  adapterManifestProvidesSlot,
  computePermissionsFingerprint,
  extractPermissionLabels,
  type AdapterManifest,
} from '@kb-labs/core-platform';
import { createErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import {
  AdapterManifestLoadError,
  ScopeResolutionError,
  loadAdapterManifestStatic,
  loadContainedPluginManifest,
  readContainedJsonStrict,
  readManifestCache,
} from '@kb-labs/marketplace-core';
import type { InstallResultEntry, QueryScopeContext, RegistryCatalogPackage, RegistryCatalogSummary, ScopeContext } from '@kb-labs/marketplace-contracts';
import { RegistryCatalogClientError } from '@kb-labs/marketplace-npm';
import {
  isOwnerReauthenticatedHeaders,
  requireMarketplaceReadIdentity,
  requireMutatingScopeIdentity,
  requireOwnerReauthenticatedForAuthProvider,
  requirePlatformSettingsWrite,
} from './auth-guard.js';
import {
  parseMutatingScope,
  parseQueryScope,
  queryScopeBodySchemaFragment,
  scopeBodySchemaFragment,
} from '../scope-parser.js';

interface PermissionApprovalPayload {
  targetDigest?: string;
  permissionsFingerprint?: string;
  canonicalId?: string;
  scope?: string;
  projectId?: string;
  approved?: boolean;
}

const permissionApprovalSchema = {
  type: 'object',
  properties: {
    targetDigest: { type: 'string' },
    permissionsFingerprint: { type: 'string' },
    canonicalId: { type: 'string' },
    scope: { type: 'string' },
    projectId: { type: 'string' },
    approved: { type: 'boolean' },
  },
  additionalProperties: false,
} as const;

function isLocalPackageSpec(spec: string): boolean {
  const trimmed = spec.trim();
  return (
    trimmed.startsWith('file:')
    || trimmed.startsWith('./')
    || trimmed.startsWith('../')
    || trimmed.startsWith('/')
    || trimmed.startsWith('~/')
    || /^[A-Za-z]:[\\/]/.test(trimmed)
    || /\.(tgz|tar\.gz)$/i.test(trimmed)
  );
}

function parseCatalogSpec(specOrId: string): {
  canonicalId: string;
  handle?: string;
  name: string;
  version?: string;
} | null {
  const trimmed = specOrId.trim();
  if (!trimmed || isLocalPackageSpec(trimmed)) { return null; }
  const scoped = trimmed.match(/^@?([^/\s@]+)\/([^@\s/]+)(?:@([^\s]+))?$/);
  if (scoped) {
    const handle = scoped[1]!;
    const name = scoped[2]!;
    return {
      canonicalId: trimmed.startsWith('@') ? `@${handle}/${name}` : `${handle}/${name}`,
      handle,
      name,
      ...(scoped[3] ? { version: scoped[3] } : {}),
    };
  }
  const shortMatch = trimmed.match(/^([^@\s/]+)(?:@([^\s]+))?$/);
  if (shortMatch) {
    const name = shortMatch[1]!;
    return {
      canonicalId: name,
      name,
      ...(shortMatch[2] ? { version: shortMatch[2] } : {}),
    };
  }
  return null;
}

function isRegistryUnconfiguredError(error: unknown): boolean {
  if (!error || typeof error !== 'object') { return false; }
  const rec = error as { code?: unknown; message?: unknown; envelope?: { code?: unknown; details?: { path?: unknown } } };
  if (rec.code === 'KB_MARKETPLACE_REGISTRY_NOT_CONFIGURED') { return true; }
  if (rec.envelope?.code === 'KB_CONFIG_INVALID' && rec.envelope.details?.path === 'marketplace.sources') { return true; }
  if (rec.code === 'KB_CONFIG_INVALID' && typeof rec.message === 'string' && /marketplace\.sources|not configured/i.test(rec.message)) {
    return true;
  }
  return typeof rec.message === 'string' && /registry.*not configured/i.test(rec.message);
}

export type CatalogLookupResult =
  | { status: 'local' }
  | { status: 'unconfigured' }
  | { status: 'not-found' }
  | { status: 'ambiguous'; matches: string[] }
  | { status: 'transport-error'; error: unknown }
  | { status: 'found'; pkg: RegistryCatalogPackage; requestedVersion?: string };

export async function lookupCatalogPackageForSpec(
  marketplace: FastifyInstance['marketplace'],
  specOrId: string,
): Promise<CatalogLookupResult> {
  const trimmed = specOrId.trim();
  if (!trimmed || isLocalPackageSpec(trimmed)) {
    return { status: 'local' };
  }
  const parsed = parseCatalogSpec(trimmed);
  if (!parsed) {
    return { status: 'not-found' };
  }
  if (typeof marketplace.getRegistryCatalogPackage !== 'function') {
    return { status: 'unconfigured' };
  }
  try {
    if (parsed.handle) {
      const pkg = await marketplace.getRegistryCatalogPackage(parsed.handle, parsed.name);
      if (pkg) {
        return { status: 'found', pkg, ...(parsed.version ? { requestedVersion: parsed.version } : {}) };
      }
    }
    // Fallback: resolve authoritative publication coordinates when author handle differs from @scope/name identity.
    if (typeof marketplace.listRegistryCatalogPackages !== 'function') {
      return parsed.handle ? { status: 'not-found' } : { status: 'unconfigured' };
    }
    const listed = await marketplace.listRegistryCatalogPackages(parsed.name);
    if (!Array.isArray(listed)) {
      return parsed.handle ? { status: 'not-found' } : { status: 'unconfigured' };
    }
    const exactMatches = (listed as RegistryCatalogSummary[]).filter((item) => (
      item.identity === parsed.canonicalId
      || (!parsed.handle && (
        item.name === parsed.name
        || item.identity === parsed.name
        || (typeof item.identity === 'string' && item.identity.endsWith(`/${parsed.name}`))
        || item.fullName === parsed.name
        || item.fullName.endsWith(`/${parsed.name}`)
      ))
    ));
    if (exactMatches.length === 0) {
      return { status: 'not-found' };
    }
    if (exactMatches.length > 1) {
      return { status: 'ambiguous', matches: exactMatches.map((m) => m.identity ?? m.fullName) };
    }
    const match = exactMatches[0]!;
    const pkg = await marketplace.getRegistryCatalogPackage(match.handle, match.name);
    return pkg
      ? { status: 'found', pkg, ...(parsed.version ? { requestedVersion: parsed.version } : {}) }
      : { status: 'not-found' };
  } catch (error) {
    if (isRegistryUnconfiguredError(error)) {
      return { status: 'unconfigured' };
    }
    return { status: 'transport-error', error };
  }
}

export type AuthoritativeInstalledPermissionsResult =
  | { status: 'resolved'; permissions: unknown }
  | { status: 'not-installed' }
  | { status: 'unresolved'; reason: string };

export async function resolveAuthoritativeInstalledPermissionsResult(
  marketplace: FastifyInstance['marketplace'],
  ctx: ScopeContext,
  canonicalId: string,
  catalogPkg?: RegistryCatalogPackage | null,
): Promise<AuthoritativeInstalledPermissionsResult> {
  const svc = marketplace as unknown as {
    getPlatformRoot?: () => string;
    resolveScopeRoot?: (scopeCtx: ScopeContext) => string;
    resolveEntryPath?: (scopeRoot: string, entry: Record<string, unknown>) => Promise<string | undefined>;
    getEntry?: (scopeCtx: ScopeContext, id: string) => Promise<Record<string, unknown> | null>;
    list?: (scopeCtx: ScopeContext) => Promise<Array<Record<string, unknown>>>;
  };
  let entry: Record<string, unknown> | null = null;
  try {
    if (typeof svc.getEntry === 'function') {
      entry = await svc.getEntry(ctx, canonicalId);
    } else if (typeof svc.list === 'function') {
      const entries = await svc.list(ctx);
      entry = entries.find((item) => item.id === canonicalId) ?? null;
    }
  } catch {
    return { status: 'unresolved', reason: 'Installed package inventory could not be read or validated.' };
  }
  if (!entry) {
    // Package is not installed in this scope — never trust caller-supplied currentPermissions.
    return { status: 'not-installed' };
  }
  let scopeRoot: string;
  if (typeof svc.resolveScopeRoot === 'function') {
    try {
      scopeRoot = svc.resolveScopeRoot(ctx);
    } catch (err) {
      if (err instanceof ScopeResolutionError) {
        return { status: 'unresolved', reason: 'Project scope root could not be resolved.' };
      }
      return { status: 'unresolved', reason: 'Installed package scope root could not be resolved.' };
    }
  } else if (ctx.scope === 'project') {
    if (!ctx.projectRoot) {
      return { status: 'unresolved', reason: 'Project scope root could not be resolved.' };
    }
    scopeRoot = path.resolve(ctx.projectRoot);
  } else {
    const platformRoot = typeof svc.getPlatformRoot === 'function' ? svc.getPlatformRoot() : process.cwd();
    scopeRoot = path.resolve(platformRoot);
  }
  let rawPackagePath = typeof entry.link === 'string' && entry.link.length > 0
    ? entry.link
    : (typeof entry.resolvedPath === 'string' && entry.resolvedPath.length > 0 ? entry.resolvedPath : undefined);
  if (!rawPackagePath && typeof svc.resolveEntryPath === 'function') {
    try {
      rawPackagePath = await svc.resolveEntryPath(scopeRoot, entry);
    } catch {
      return { status: 'unresolved', reason: 'Installed package could not be verified in the extension store.' };
    }
  }
  if (rawPackagePath) {
    const candidateRoot = path.isAbsolute(rawPackagePath)
      ? rawPackagePath
      : path.resolve(scopeRoot, rawPackagePath);
    let resolvedRoot: string | null = null;
    try {
      resolvedRoot = await fs.realpath(candidateRoot);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (typeof entry.link === 'string' && entry.link.length > 0) {
          return { status: 'unresolved', reason: 'Linked package directory does not exist.' };
        }
      } else {
        return { status: 'unresolved', reason: 'Installed package directory could not be accessed.' };
      }
    }
    if (resolvedRoot) {
      const discovered = await loadContainedPluginManifest(resolvedRoot);
      if (discovered.kind === 'manifest') {
        return { status: 'resolved', permissions: discovered.manifest.permissions ?? [] };
      }
      if (discovered.kind === 'failed') {
        return { status: 'unresolved', reason: 'Installed plugin manifest could not be loaded or validated.' };
      }
      // Not a V3 plugin package: prioritize explicit adapter declarations over legacy manifest.json.
      const kbAdapterJson = await readContainedJsonStrict(resolvedRoot, 'kb.adapter.json');
      if (kbAdapterJson.status === 'invalid') {
        return { status: 'unresolved', reason: 'Installed kb.adapter.json could not be read safely.' };
      }
      const pkgJson = await readContainedJsonStrict(resolvedRoot, 'package.json');
      if (pkgJson.status === 'invalid') {
        return { status: 'unresolved', reason: 'Installed package.json could not be read safely.' };
      }
      const kbLabs = pkgJson.status === 'present' && pkgJson.data.kbLabs && typeof pkgJson.data.kbLabs === 'object'
        ? (pkgJson.data.kbLabs as Record<string, unknown>)
        : undefined;
      const kb = pkgJson.status === 'present' && pkgJson.data.kb && typeof pkgJson.data.kb === 'object'
        ? (pkgJson.data.kb as Record<string, unknown>)
        : undefined;
      const adapterField = kb && typeof kb.adapter === 'object' && kb.adapter !== null
        ? (kb.adapter as Record<string, unknown>)
        : undefined;
      const hasExplicitAdapterDeclaration = kbAdapterJson.status === 'present'
        || kbLabs?.adapterManifest !== undefined
        || kb?.adapterManifest !== undefined
        || (typeof adapterField?.manifest === 'string' && adapterField.manifest.length > 0);

      if (hasExplicitAdapterDeclaration) {
        let adapterManifest: Record<string, unknown> | null = null;
        try {
          adapterManifest = await loadAdapterManifestStatic(resolvedRoot, canonicalId);
        } catch (err) {
          if (err instanceof AdapterManifestLoadError) {
            return { status: 'unresolved', reason: 'Installed adapter manifest could not be loaded.' };
          }
          throw err;
        }
        if (!adapterManifest) {
          return { status: 'unresolved', reason: 'Declared adapter manifest could not be loaded.' };
        }
        if ('permissions' in adapterManifest && adapterManifest.permissions !== undefined) {
          return { status: 'resolved', permissions: adapterManifest.permissions };
        }
        if (kbLabs && kbLabs.permissions !== undefined) {
          return { status: 'resolved', permissions: kbLabs.permissions };
        }
        if (kb && kb.permissions !== undefined) {
          return { status: 'resolved', permissions: kb.permissions };
        }
        if (pkgJson.status === 'present' && pkgJson.data.permissions !== undefined) {
          return { status: 'resolved', permissions: pkgJson.data.permissions };
        }
        return { status: 'resolved', permissions: [] };
      }

      // Legacy fallback when no explicit adapter declaration exists.
      const manifestJson = await readContainedJsonStrict(resolvedRoot, 'manifest.json');
      if (manifestJson.status === 'invalid') {
        return { status: 'unresolved', reason: 'Installed manifest.json could not be read safely.' };
      }
      if (
        manifestJson.status === 'present'
        && 'permissions' in manifestJson.data
        && manifestJson.data.permissions !== undefined
      ) {
        return { status: 'resolved', permissions: manifestJson.data.permissions };
      }
      const hasLegacyManifestIdentity = manifestJson.status === 'present'
        && ('id' in manifestJson.data || 'schema' in manifestJson.data);
      if (pkgJson.status === 'present') {
        if (kbLabs && kbLabs.permissions !== undefined) {
          return { status: 'resolved', permissions: kbLabs.permissions };
        }
        if (kb && kb.permissions !== undefined) {
          return { status: 'resolved', permissions: kb.permissions };
        }
        if (pkgJson.data.permissions !== undefined) {
          return { status: 'resolved', permissions: pkgJson.data.permissions };
        }
        let adapterManifest: Record<string, unknown> | null = null;
        try {
          adapterManifest = await loadAdapterManifestStatic(resolvedRoot, canonicalId);
        } catch (err) {
          if (err instanceof AdapterManifestLoadError) {
            return { status: 'unresolved', reason: 'Installed adapter manifest could not be loaded.' };
          }
          throw err;
        }
        if (adapterManifest) {
          return {
            status: 'resolved',
            permissions: 'permissions' in adapterManifest && adapterManifest.permissions !== undefined
              ? adapterManifest.permissions
              : [],
          };
        }
      }
      if (hasLegacyManifestIdentity) {
        return { status: 'resolved', permissions: [] };
      }
    }
  }
  const cache = await readManifestCache(scopeRoot, ctx.scope).catch(() => null);
  const cacheEntry = cache?.entries?.[canonicalId];
  if (
    cacheEntry?.manifest
    && typeof entry.integrity === 'string'
    && entry.integrity.length > 0
    && cacheEntry.integrity === entry.integrity
  ) {
    return { status: 'resolved', permissions: cacheEntry.manifest.permissions ?? [] };
  }
  if (typeof entry.version === 'string' && catalogPkg) {
    const installedVer = catalogPkg.versions.find((v) => v.version === entry.version);
    if (installedVer?.meta?.permissions !== undefined) {
      return { status: 'resolved', permissions: installedVer.meta.permissions };
    }
  }
  // Distinct unresolved status so /trust/grant rejects instead of persisting empty permissions.
  return { status: 'unresolved', reason: 'Authoritative permissions for the installed package could not be verified.' };
}

export async function resolveAuthoritativeInstalledPermissions(
  marketplace: FastifyInstance['marketplace'],
  ctx: ScopeContext,
  canonicalId: string,
  catalogPkg?: RegistryCatalogPackage | null,
): Promise<unknown> {
  const result = await resolveAuthoritativeInstalledPermissionsResult(marketplace, ctx, canonicalId, catalogPkg);
  return result.status === 'resolved' ? result.permissions : [];
}

async function enforcePermissionDiffApproval(
  app: FastifyInstance,
  ctx: ScopeContext,
  specsOrIds: readonly string[],
  body: {
    scope?: string;
    projectId?: string;
    nextPermissions?: unknown;
    permissionApproval?: PermissionApprovalPayload;
    requireRegistryMetadata?: boolean;
  },
  reply: { code: (status: number) => { send: (payload: unknown) => unknown } },
): Promise<boolean> {
  const approval = body.permissionApproval;
  let approvedPackageCount = 0;

  for (const rawSpecOrId of specsOrIds) {
    const specOrId = rawSpecOrId.trim();
    if (!specOrId) { continue; }
    const canonicalId = extractPackageIdFromSpec(specOrId);
    let catalogPkg: RegistryCatalogPackage | null = null;
    let nextPermissions: unknown = specsOrIds.length === 1 ? body.nextPermissions : undefined;
    let expectedTargetDigest: string | undefined;

    const lookup = await lookupCatalogPackageForSpec(app.marketplace, specOrId);
    if (lookup.status === 'transport-error') {
      reply.code(502).send({
        ok: false,
        error: createErrorEnvelope('KB_MARKETPLACE_TRANSPORT_FAILED', {
          details: { package: canonicalId, scope: ctx.scope },
        }),
      });
      return false;
    }
    if (lookup.status === 'ambiguous') {
      reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'spec', matches: lookup.matches },
          message: `Package identity "${canonicalId}" is ambiguous in the Registry. Specify a scoped identity.`,
        }),
      });
      return false;
    }
    if (lookup.status === 'not-found' && body.requireRegistryMetadata) {
      reply.code(404).send({
        ok: false,
        error: createErrorEnvelope('KB_PLUGIN_NOT_FOUND', {
          details: { plugin: canonicalId },
        }),
      });
      return false;
    }
    if (lookup.status === 'found') {
      catalogPkg = lookup.pkg;
      const requestedVersion = lookup.requestedVersion;
      const targetVersion = requestedVersion && requestedVersion !== 'latest'
        ? catalogPkg.versions.find((v) => v.version === requestedVersion)
        : catalogPkg.versions.find((v) => v.version === catalogPkg!.meta.version) ?? catalogPkg.versions[0];
      const catalogPermissions = targetVersion?.meta?.permissions ?? catalogPkg.meta.permissions;
      // Always prefer authoritative server-side Registry metadata over caller-supplied values.
      if (catalogPermissions !== undefined) {
        nextPermissions = catalogPermissions;
      } else if (body.requireRegistryMetadata) {
        nextPermissions = [];
      }
      expectedTargetDigest = targetVersion?.integrity;
    }

    if (nextPermissions === undefined) {
      continue;
    }

    const currentPermissions = await resolveAuthoritativeInstalledPermissions(app.marketplace, ctx, canonicalId, catalogPkg);
    const current = extractPermissionLabels(currentPermissions);
    const next = extractPermissionLabels(nextPermissions);
    const currentSet = new Set(current);
    const nextSet = new Set(next);
    const addedPermissions = next.filter((perm) => !currentSet.has(perm));
    const removedPermissions = current.filter((perm) => !nextSet.has(perm));
    if (addedPermissions.length === 0) {
      continue;
    }

    const permissionsFingerprint = computePermissionsFingerprint(next);
    const matchesTargetDigest = !expectedTargetDigest || approval?.targetDigest === expectedTargetDigest;
    const matchesIdentity = specsOrIds.length > 1
      ? approval?.canonicalId === canonicalId
      : (!approval?.canonicalId || approval.canonicalId === canonicalId);
    const matchesScope = !approval?.scope || !body.scope || approval.scope === body.scope;
    const matchesProject = approval?.projectId === undefined || approval.projectId === body.projectId;
    if (
      approvedPackageCount === 0
      && approval?.approved === true
      && approval.permissionsFingerprint === permissionsFingerprint
      && matchesTargetDigest
      && matchesIdentity
      && matchesScope
      && matchesProject
    ) {
      approvedPackageCount += 1;
      continue;
    }

    reply.code(409).send({
      ok: false,
      error: createErrorEnvelope('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', {
        details: {
          packageId: canonicalId,
          permissionsFingerprint,
          ...(expectedTargetDigest ? { targetDigest: expectedTargetDigest } : {}),
          addedCount: String(addedPermissions.length),
          removedCount: String(removedPermissions.length),
        },
      }),
    });
    return false;
  }

  return true;
}

function isCatalogTransportError(error: unknown): error is RegistryCatalogClientError {
  return error instanceof RegistryCatalogClientError;
}

function extractPackageIdFromSpec(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed.startsWith('@')) {
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx > 0) {
      const atIdx = trimmed.indexOf('@', slashIdx + 1);
      return atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
    }
  }
  const atIdx = trimmed.indexOf('@');
  return atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
}

function manifestProvidesAuthProvider(manifest: unknown): boolean {
  if (!manifest || typeof manifest !== 'object') {
    return false;
  }
  try {
    if (adapterManifestProvidesSlot(manifest as AdapterManifest, 'authProvider')) {
      return true;
    }
  } catch {
    // Fall through to explicit structural capability checks.
  }
  const impl = (manifest as { implements?: unknown }).implements;
  if (typeof impl === 'string') {
    if (impl === 'IAuthAdapter' || impl === 'IIdentityProvider' || impl === 'authProvider') {
      return true;
    }
  } else if (
    Array.isArray(impl)
    && impl.some((v) => v === 'IAuthAdapter' || v === 'IIdentityProvider' || v === 'authProvider')
  ) {
    return true;
  }
  const provides = (manifest as { provides?: unknown }).provides;
  if (Array.isArray(provides) && provides.includes('authProvider')) {
    return true;
  }
  return false;
}

const STATIC_ADAPTER_MANIFEST_FILES = [
  'adapter-manifest.json',
  'kb-adapter.json',
  'kb.adapter.json',
  'manifest.json',
] as const;

const STATIC_AUTH_ADAPTER_IMPLEMENTS_RE =
  /\bimplements\s*:\s*(?:\[[^\]]*['"](?:IAuthAdapter|IIdentityProvider|authProvider)['"][^\]]*\]|['"](?:IAuthAdapter|IIdentityProvider|authProvider)['"])/;

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function packageRootProvidesAuthProvider(
  packageRoot: string | undefined,
  _packageId?: string,
): Promise<boolean> {
  if (!packageRoot) {
    return false;
  }
  const resolvedRoot = await fs.realpath(packageRoot).catch(() => path.resolve(packageRoot));

  for (const filename of STATIC_ADAPTER_MANIFEST_FILES) {
    const candidate = await readJsonSafe(path.join(resolvedRoot, filename));
    if (manifestProvidesAuthProvider(candidate)) {
      return true;
    }
  }

  const pkg = await readJsonSafe(path.join(resolvedRoot, 'package.json'));
  let declaredManifest: string | undefined;
  if (pkg) {
    const kbLabs =
      pkg.kbLabs && typeof pkg.kbLabs === 'object'
        ? (pkg.kbLabs as Record<string, unknown>)
        : undefined;
    if (kbLabs && manifestProvidesAuthProvider(kbLabs.adapterManifest)) {
      return true;
    }
    const kb =
      pkg.kb && typeof pkg.kb === 'object' ? (pkg.kb as Record<string, unknown>) : undefined;
    if (kb && manifestProvidesAuthProvider(kb.adapterManifest)) {
      return true;
    }
    if (kb && kb.adapter && typeof kb.adapter === 'object') {
      const m = (kb.adapter as Record<string, unknown>).manifest;
      if (typeof m === 'string' && m.length > 0) {
        declaredManifest = m;
      }
    }
  }

  const jsCandidates = [
    ...(declaredManifest ? [path.resolve(resolvedRoot, declaredManifest)] : []),
    path.join(resolvedRoot, 'dist', 'index.js'),
    path.join(resolvedRoot, 'dist', 'manifest.js'),
    path.join(resolvedRoot, 'manifest.mjs'),
  ];
  for (const candidatePath of jsCandidates) {
    const rel = path.relative(resolvedRoot, candidatePath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    try {
      const source = await fs.readFile(candidatePath, 'utf8');
      if (STATIC_AUTH_ADAPTER_IMPLEMENTS_RE.test(source)) {
        return true;
      }
    } catch {
      // Ignore absent candidate files.
    }
  }

  return false;
}

async function installEntryProvidesAuthProvider(entry: InstallResultEntry): Promise<boolean> {
  if (
    (entry.primaryKind as string) === 'authProvider' ||
    (entry.provides as readonly string[] | undefined)?.includes('authProvider')
  ) {
    return true;
  }
  if (entry.primaryKind === 'adapter' || entry.provides?.includes('adapter')) {
    return packageRootProvidesAuthProvider(entry.packageRoot, entry.id);
  }
  return false;
}

async function existingPlatformEntryProvidesAuthProvider(
  app: FastifyInstance,
  packageId: string,
): Promise<boolean> {
  const svc = app.marketplace as unknown as {
    getEntry?: (ctx: { scope: 'platform' }, id: string) => Promise<Record<string, unknown> | null>;
    roots?: { platformRoot?: string };
  };
  if (typeof svc.getEntry !== 'function') {
    return false;
  }
  const entry = await svc.getEntry({ scope: 'platform' }, packageId).catch(() => null);
  if (!entry) {
    return false;
  }
  if (entry.primaryKind === 'authProvider') {
    return true;
  }
  if (Array.isArray(entry.provides) && entry.provides.includes('authProvider')) {
    return true;
  }
  if (entry.primaryKind === 'adapter' && typeof entry.resolvedPath === 'string') {
    const baseRoot = svc.roots?.platformRoot;
    const candidatePath = baseRoot
      ? path.resolve(baseRoot, entry.resolvedPath)
      : entry.resolvedPath;
    return packageRootProvidesAuthProvider(candidatePath, packageId);
  }
  return false;
}

export function registerPackagesRoutes(app: FastifyInstance): void {
  // Public Registry catalog routes remain browsable without marketplace:read (S-338.9).
  app.get('/registry/catalog/status', {
    schema: { tags: ['Marketplace'], summary: 'Check trusted Registry catalog install availability' },
  }, async (_request, reply) => reply.send(app.marketplace.registryCatalogStatus()));

  app.get('/registry/catalog/packages', {
    schema: {
      tags: ['Marketplace'],
      summary: 'List public Marketplace Registry packages',
      querystring: { type: 'object', properties: { q: { type: 'string' } } },
    },
  }, async (request, reply) => {
    const query = (request.query as { q?: string }).q;
    try {
      return reply.send(await app.marketplace.listRegistryCatalogPackages(query));
    } catch (error) {
      if (isCatalogTransportError(error)) {
        return reply.code(502).send({
          ok: false,
          error: createErrorEnvelope('KB_MARKETPLACE_TRANSPORT_FAILED', { details: { package: 'registry', scope: 'platform' } }),
        });
      }
      throw error;
    }
  });

  app.get<{ Params: { handle: string; name: string } }>('/registry/catalog/packages/:handle/:name', {
    schema: { tags: ['Marketplace'], summary: 'Get a public Marketplace Registry package' },
  }, async (request, reply) => {
    const { handle, name } = request.params;
    try {
      const entry = await app.marketplace.getRegistryCatalogPackage(handle, name);
      if (!entry) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_PLUGIN_NOT_FOUND', { details: { plugin: `${handle}/${name}` } }),
        });
      }
      return reply.send(entry);
    } catch (error) {
      if (isCatalogTransportError(error)) {
        return reply.code(502).send({
          ok: false,
          error: createErrorEnvelope('KB_MARKETPLACE_TRANSPORT_FAILED', { details: { package: `${handle}/${name}`, scope: 'platform' } }),
        });
      }
      throw error;
    }
  });

function extractFirstStudioRoute(manifest: unknown): string | undefined {
  if (!manifest || typeof manifest !== 'object') { return undefined; }
  const studio = (manifest as Record<string, unknown>).studio;
  if (!studio || typeof studio !== 'object') { return undefined; }
  const pages = (studio as Record<string, unknown>).pages;
  if (!Array.isArray(pages)) { return undefined; }
  const firstPage = pages[0];
  if (!firstPage || typeof firstPage !== 'object') { return undefined; }
  const route = (firstPage as Record<string, unknown>).route;
  return typeof route === 'string' && route.trim().length > 0 ? route.trim() : undefined;
}

async function enrichInstalledEntryDetails<
  T extends {
    id?: string;
    scope?: string;
    integrity?: string;
    link?: string;
    resolvedPath?: string;
    permissions?: unknown;
    studioRoute?: string;
  },
>(
  marketplace: FastifyInstance['marketplace'],
  ctx: QueryScopeContext,
  entry: T,
): Promise<Omit<T, 'permissions' | 'studioRoute'> & { permissions?: string[] | T['permissions']; studioRoute?: string }> {
  const existingPermissions = Array.isArray(entry.permissions) ? (entry.permissions as string[]) : undefined;
  const existingStudioRoute = typeof entry.studioRoute === 'string' && entry.studioRoute.trim().length > 0
    ? entry.studioRoute.trim()
    : undefined;
  if (existingPermissions && existingStudioRoute) {
    return entry as Omit<T, 'permissions' | 'studioRoute'> & { permissions?: string[] | T['permissions']; studioRoute?: string };
  }

  const svc = marketplace as unknown as {
    getPlatformRoot?: () => string;
    resolveEntryPath?: (scopeRoot: string, item: T) => Promise<string | undefined>;
    roots?: { platformRoot?: string };
  };
  const entryScope: 'platform' | 'project' = entry.scope === 'project'
    ? 'project'
    : (entry.scope === 'platform' ? 'platform' : (ctx.scope === 'project' ? 'project' : 'platform'));
  let scopeRoot: string | undefined;
  if (entryScope === 'project') {
    scopeRoot = ctx.projectRoot ? path.resolve(ctx.projectRoot) : undefined;
  } else {
    const platformRoot = typeof svc.getPlatformRoot === 'function'
      ? svc.getPlatformRoot()
      : svc.roots?.platformRoot;
    scopeRoot = platformRoot ? path.resolve(platformRoot) : undefined;
  }

  let permissions = existingPermissions;
  let studioRoute = existingStudioRoute;

  if (scopeRoot) {
    let rawPackagePath = typeof entry.link === 'string' && entry.link.length > 0
      ? entry.link
      : (typeof entry.resolvedPath === 'string' && entry.resolvedPath.length > 0 ? entry.resolvedPath : undefined);
    if (!rawPackagePath && typeof svc.resolveEntryPath === 'function') {
      rawPackagePath = await svc.resolveEntryPath(scopeRoot, entry).catch(() => undefined);
    }
    if (rawPackagePath) {
      const candidateRoot = path.isAbsolute(rawPackagePath)
        ? rawPackagePath
        : path.resolve(scopeRoot, rawPackagePath);
      const discovered = await loadContainedPluginManifest(candidateRoot).catch(() => null);
      if (discovered?.kind === 'manifest') {
        if (!permissions) {
          const labels = extractPermissionLabels(discovered.manifest.permissions);
          if (labels.length > 0) { permissions = labels; }
        }
        if (!studioRoute) {
          studioRoute = extractFirstStudioRoute(discovered.manifest);
        }
      }
    }
    if ((!permissions || !studioRoute) && typeof entry.id === 'string') {
      const cache = await readManifestCache(scopeRoot, entryScope).catch(() => null);
      const cacheEntry = cache?.entries?.[entry.id];
      if (
        cacheEntry?.manifest
        && typeof entry.integrity === 'string'
        && entry.integrity.length > 0
        && cacheEntry.integrity === entry.integrity
      ) {
        if (!permissions) {
          const labels = extractPermissionLabels(cacheEntry.manifest.permissions);
          if (labels.length > 0) { permissions = labels; }
        }
        if (!studioRoute) {
          studioRoute = extractFirstStudioRoute(cacheEntry.manifest);
        }
      }
    }
  }

  return {
    ...entry,
    ...(permissions !== undefined ? { permissions } : {}),
    ...(studioRoute !== undefined ? { studioRoute } : {}),
  };
}

  // GET /packages — list installed packages
  app.get('/packages', {
    schema: {
      tags: ['Marketplace'],
      summary: 'List installed packages',
      querystring: {
        type: 'object',
        properties: {
          kind: { type: 'string', description: 'Filter by entity kind (plugin, adapter, …)' },
          ...queryScopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    if (!requireMarketplaceReadIdentity(request.headers, reply)) { return; }
    const query = request.query as Record<string, unknown>;
    const ctx = parseQueryScope(query);
    const kind = typeof query.kind === 'string' ? (query.kind as EntityKind) : undefined;
    const rawEntries = await app.observability.observeOperation(
      'marketplace.list',
      () => app.marketplace.list(ctx, kind ? { kind } : undefined),
    );
    const entries = await Promise.all(
      rawEntries.map((entry) => enrichInstalledEntryDetails(app.marketplace, ctx, entry)),
    );
    return reply.send({ entries, total: entries.length });
  });

  // POST /packages/install — install one or more packages
  app.post('/packages/install', {
    schema: {
      tags: ['Marketplace'],
      summary: 'Install package(s)',
      body: {
        type: 'object',
        required: ['specs'],
        properties: {
          specs: { type: 'array', items: { type: 'string' }, description: 'Package specs (name, name@version, local path, or .tgz)' },
          dev: { type: 'boolean', description: 'Install as dev dependency' },
          replace: { type: 'boolean', description: 'Replace an existing local or pinned entry with a local build in local topology' },
          token: { type: 'string', description: 'Share token for private kb: packages (kbrt_...)' },
          currentPermissions: {},
          nextPermissions: {},
          permissionApproval: permissionApprovalSchema,
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as {
      specs: string[];
      dev?: boolean;
      replace?: boolean;
      token?: string;
      kind?: string;
      currentPermissions?: unknown;
      nextPermissions?: unknown;
      permissionApproval?: PermissionApprovalPayload;
    } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    if (!await enforcePermissionDiffApproval(app, ctx, body.specs ?? [], {
      scope: ctx.scope,
      projectId: targetProjectId,
      nextPermissions: body.nextPermissions,
      permissionApproval: body.permissionApproval,
    }, reply)) { return; }
    if (body.kind === 'authProvider' && !requireOwnerReauthenticatedForAuthProvider(request.headers, reply)) {
      return;
    }
    if (ctx.scope === 'platform' && !isOwnerReauthenticatedHeaders(request.headers)) {
      for (const spec of body.specs ?? []) {
        const pkgId = extractPackageIdFromSpec(spec);
        if (await existingPlatformEntryProvidesAuthProvider(app, pkgId)) {
          requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
          return;
        }
      }
    }
    const result = await app.observability.observeOperation(
      'marketplace.install',
      () => app.marketplace.install(ctx, body.specs, { dev: body.dev, shareToken: body.token, replace: body.replace }),
    );
    if (!isOwnerReauthenticatedHeaders(request.headers) && Array.isArray(result?.installed)) {
      const authEntries: string[] = [];
      for (const entry of result.installed) {
        if (await installEntryProvidesAuthProvider(entry)) {
          authEntries.push(entry.id);
        }
      }
      if (authEntries.length > 0) {
        if (typeof app.marketplace.uninstall === 'function') {
          await app.marketplace.uninstall(ctx, authEntries).catch(() => undefined);
        }
        requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
        return;
      }
    }
    return reply.code(201).send(result);
  });

  app.post('/packages/adapters/install', {
    schema: {
      tags: ['Marketplace'],
      summary: 'Install an adapter from the configured Registry into platform scope',
      body: {
        type: 'object',
        required: ['spec'],
        additionalProperties: false,
        properties: { spec: { type: 'string', minLength: 1, description: 'Canonical Registry adapter identity and exact version' } },
      },
    },
  }, async (request, reply) => {
    if (!requirePlatformSettingsWrite(request.headers, reply)) { return; }
    const body = request.body as { spec: string };
    if (!isOwnerReauthenticatedHeaders(request.headers)) {
      const pkgId = extractPackageIdFromSpec(body.spec);
      if (await existingPlatformEntryProvidesAuthProvider(app, pkgId)) {
        requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
        return;
      }
    }
    const result = await app.observability.observeOperation(
      'marketplace.install.adapter',
      () => app.marketplace.installAdapter(body.spec),
    );
    if (!isOwnerReauthenticatedHeaders(request.headers) && Array.isArray(result?.installed)) {
      const authEntries: string[] = [];
      for (const entry of result.installed) {
        if (await installEntryProvidesAuthProvider(entry)) {
          authEntries.push(entry.id);
        }
      }
      if (authEntries.length > 0) {
        if (typeof app.marketplace.uninstall === 'function') {
          await app.marketplace.uninstall({ scope: 'platform' }, authEntries).catch(() => undefined);
        }
        requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
        return;
      }
    }
    return reply.code(201).send({ ok: true, data: result });
  });

  app.post('/packages/registry/install', {
    schema: {
      tags: ['Marketplace'],
      summary: 'Install a plugin from the configured Registry into the target scope',
      body: {
        type: 'object',
        required: ['spec'],
        properties: {
          spec: { type: 'string', minLength: 1, description: 'Canonical Registry plugin identity and exact version' },
          allowDowngrade: { type: 'boolean', default: false, description: 'Permit installing a lower valid non-yanked version' },
          replaceLink: { type: 'boolean', default: false, description: 'Atomically replace an active local link without deleting source files' },
          expectedCurrentVersion: { type: 'string', minLength: 1, description: 'Optimistic concurrency guard for current installed version' },
          expectedPinRevision: { type: 'string', minLength: 1, description: 'Optimistic concurrency fingerprint for current installed entry' },
          currentPermissions: {},
          nextPermissions: {},
          permissionApproval: permissionApprovalSchema,
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as {
      spec: string;
      allowDowngrade?: boolean;
      replaceLink?: boolean;
      expectedCurrentVersion?: string;
      expectedPinRevision?: string;
      currentPermissions?: unknown;
      nextPermissions?: unknown;
      permissionApproval?: PermissionApprovalPayload;
    } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    if (!await enforcePermissionDiffApproval(app, ctx, [body.spec], {
      scope: ctx.scope,
      projectId: targetProjectId,
      nextPermissions: body.nextPermissions,
      permissionApproval: body.permissionApproval,
      requireRegistryMetadata: true,
    }, reply)) { return; }
    const ownerReauthenticated = isOwnerReauthenticatedHeaders(request.headers);
    if (ctx.scope === 'platform' && !ownerReauthenticated) {
      const pkgId = extractPackageIdFromSpec(body.spec);
      if (await existingPlatformEntryProvidesAuthProvider(app, pkgId)) {
        requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
        return;
      }
    }
    const authProviderRejectedSymbol = Symbol('auth-provider-reauth-required');
    let result;
    try {
      result = await app.observability.observeOperation(
        'marketplace.install.registry',
        () => app.marketplace.installRegistryPackage(
          ctx,
          {
            spec: body.spec,
            allowDowngrade: body.allowDowngrade === true,
            replaceLink: body.replaceLink === true,
            ...(body.expectedCurrentVersion !== undefined ? { expectedCurrentVersion: body.expectedCurrentVersion } : {}),
            ...(body.expectedPinRevision !== undefined ? { expectedPinRevision: body.expectedPinRevision } : {}),
          },
          {
            preCommitGuard: async (guardCtx) => {
              if (ownerReauthenticated) {
                return;
              }
              const existingProvidesAuth = Boolean(
                guardCtx.existingEntry && (
                  ('primaryKind' in guardCtx.existingEntry && (guardCtx.existingEntry.primaryKind as string) === 'authProvider')
                  || ('provides' in guardCtx.existingEntry && Array.isArray(guardCtx.existingEntry.provides) && guardCtx.existingEntry.provides.includes('authProvider' as EntityKind))
                  || await packageRootProvidesAuthProvider(guardCtx.existingPackageRoot ?? undefined, guardCtx.canonicalId)
                ),
              );
              const targetProvidesAuth = (
                (guardCtx.targetPrimaryKind as string) === 'authProvider'
                || guardCtx.targetProvides.includes('authProvider' as EntityKind)
                || await packageRootProvidesAuthProvider(guardCtx.stagedPackageRoot ?? undefined, guardCtx.canonicalId)
              );
              if (existingProvidesAuth || targetProvidesAuth) {
                throw authProviderRejectedSymbol;
              }
            },
          },
        ),
      );
    } catch (error) {
      if (error === authProviderRejectedSymbol) {
        requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
        return;
      }
      throw error;
    }
    return reply.code(201).send(result);
  });

  // POST /packages/uninstall — uninstall one or more packages
  app.post('/packages/uninstall', {
    schema: {
      tags: ['Marketplace'],
      summary: 'Uninstall package(s)',
      body: {
        type: 'object',
        required: ['packageIds'],
        properties: {
          packageIds: { type: 'array', items: { type: 'string' } },
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as { packageIds: string[] } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    if (ctx.scope === 'platform' && !isOwnerReauthenticatedHeaders(request.headers)) {
      for (const pkgId of body.packageIds ?? []) {
        if (await existingPlatformEntryProvidesAuthProvider(app, pkgId)) {
          requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
          return;
        }
      }
    }
    await app.observability.observeOperation(
      'marketplace.uninstall',
      () => app.marketplace.uninstall(ctx, body.packageIds),
    );
    return reply.code(204).send();
  });

  // POST /packages/enable — enable a package
  app.post('/packages/enable', {
    schema: {
      tags: ['Marketplace'],
      summary: 'Enable a package',
      body: {
        type: 'object',
        required: ['packageId'],
        properties: {
          packageId: { type: 'string' },
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as { packageId: string } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    if (
      ctx.scope === 'platform' &&
      !isOwnerReauthenticatedHeaders(request.headers) &&
      await existingPlatformEntryProvidesAuthProvider(app, body.packageId)
    ) {
      requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
      return;
    }
    await app.observability.observeOperation(
      'marketplace.enable',
      () => app.marketplace.enable(ctx, body.packageId),
    );
    return reply.send({ id: body.packageId, enabled: true, scope: ctx.scope });
  });

  // POST /packages/disable — disable a package
  app.post('/packages/disable', {
    schema: {
      tags: ['Marketplace'],
      summary: 'Disable a package',
      body: {
        type: 'object',
        required: ['packageId'],
        properties: {
          packageId: { type: 'string' },
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as { packageId: string } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    if (
      ctx.scope === 'platform' &&
      !isOwnerReauthenticatedHeaders(request.headers) &&
      await existingPlatformEntryProvidesAuthProvider(app, body.packageId)
    ) {
      requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
      return;
    }
    await app.observability.observeOperation(
      'marketplace.disable',
      () => app.marketplace.disable(ctx, body.packageId),
    );
    return reply.send({ id: body.packageId, enabled: false, scope: ctx.scope });
  });

  // POST /packages/update — update package(s) to latest version
  app.post('/packages/update', {
    preValidation: async (request, reply) => {
      const raw = request.body;
      if (raw && typeof raw === 'object' && Object.hasOwn(raw, 'packageId') && !Object.hasOwn(raw, 'packageIds')) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'Field "packageId" is not supported on POST /packages/update; use "packageIds" (string[]).',
            hint: 'Send { "packageIds": ["<package-id>"] } to update a specific package, or omit "packageIds" to update all installed packages.',
          }),
        });
      }
    },
    schema: {
      tags: ['Marketplace'],
      summary: 'Update package(s) to latest version',
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          packageIds: { type: 'array', items: { type: 'string' }, description: 'Specific ids to update; omit for "all installed"' },
          currentPermissions: {},
          nextPermissions: {},
          permissionApproval: permissionApprovalSchema,
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = (request.body ?? {}) as {
      packageIds?: string[];
      currentPermissions?: unknown;
      nextPermissions?: unknown;
      permissionApproval?: PermissionApprovalPayload;
    } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    const updateTargets = body.packageIds && body.packageIds.length > 0
      ? body.packageIds
      : (await app.marketplace.list(ctx)).map((entry) => entry.id);
    if (!await enforcePermissionDiffApproval(app, ctx, updateTargets, {
      scope: ctx.scope,
      projectId: targetProjectId,
      nextPermissions: body.nextPermissions,
      permissionApproval: body.permissionApproval,
    }, reply)) { return; }
    if (ctx.scope === 'platform' && !isOwnerReauthenticatedHeaders(request.headers)) {
      for (const pkgId of body.packageIds ?? []) {
        if (await existingPlatformEntryProvidesAuthProvider(app, pkgId)) {
          requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
          return;
        }
      }
    }
    const result = await app.observability.observeOperation(
      'marketplace.update',
      () => app.marketplace.update(ctx, body.packageIds),
    );
    return reply.send(result);
  });

  // POST /packages/link — link a local path for development
  app.post('/packages/link', {
    schema: {
      tags: ['Marketplace'],
      summary: 'Link a local package path for development',
      body: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Local package path (relative to scope root, or absolute when external=true in local topology)' },
          external: { type: 'boolean', description: 'Allow linking an external path outside the scope root in local topology' },
          manifest: { type: 'object', description: 'Validated source manifest for packages generated before build' },
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as { path: string; external?: boolean; manifest?: unknown } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    if (
      !isOwnerReauthenticatedHeaders(request.headers) &&
      (manifestProvidesAuthProvider(body.manifest) || await packageRootProvidesAuthProvider(body.path))
    ) {
      requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
      return;
    }
    const result = await app.observability.observeOperation(
      'marketplace.link',
      () => app.marketplace.link(ctx, body.path, body.manifest, { external: body.external }),
    );
    return reply.send(result);
  });

  // POST /packages/unlink — unlink a local package
  app.post('/packages/unlink', {
    schema: {
      tags: ['Marketplace'],
      summary: 'Unlink a local package',
      body: {
        type: 'object',
        required: ['packageId'],
        properties: {
          packageId: { type: 'string' },
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as { packageId: string } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    if (
      ctx.scope === 'platform' &&
      !isOwnerReauthenticatedHeaders(request.headers) &&
      await existingPlatformEntryProvidesAuthProvider(app, body.packageId)
    ) {
      requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
      return;
    }
    await app.observability.observeOperation(
      'marketplace.unlink',
      () => app.marketplace.unlink(ctx, body.packageId),
    );
    return reply.code(204).send();
  });
}
