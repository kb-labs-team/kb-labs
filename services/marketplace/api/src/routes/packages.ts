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
import type { InstallResultEntry } from '@kb-labs/marketplace-contracts';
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
  approved?: boolean;
}

function enforcePermissionDiffApproval(
  body: {
    currentPermissions?: unknown;
    nextPermissions?: unknown;
    permissionApproval?: PermissionApprovalPayload;
  },
  reply: { code: (status: number) => { send: (payload: unknown) => unknown } },
): boolean {
  if (body.nextPermissions === undefined) {
    return true;
  }
  const current = extractPermissionLabels(body.currentPermissions);
  const next = extractPermissionLabels(body.nextPermissions);
  const currentSet = new Set(current);
  const nextSet = new Set(next);
  const addedPermissions = next.filter((perm) => !currentSet.has(perm));
  const removedPermissions = current.filter((perm) => !nextSet.has(perm));
  if (addedPermissions.length === 0) {
    return true;
  }
  const permissionsFingerprint = computePermissionsFingerprint(next);
  const approval = body.permissionApproval;
  if (
    approval?.approved === true
    && approval.permissionsFingerprint === permissionsFingerprint
  ) {
    return true;
  }
  reply.code(409).send({
    ok: false,
    error: {
      code: 'KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED',
      message: 'This install or update expands plugin permissions and requires explicit approval.',
      details: {
        addedPermissions,
        removedPermissions,
        permissionsFingerprint,
        ...(approval?.targetDigest ? { targetDigest: approval.targetDigest } : {}),
      },
    },
  });
  return false;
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
    return adapterManifestProvidesSlot(manifest as AdapterManifest, 'authProvider');
  } catch {
    const impl = (manifest as { implements?: unknown }).implements;
    if (typeof impl === 'string') {
      return impl === 'IAuthAdapter' || impl === 'IIdentityProvider' || impl === 'authProvider';
    }
    if (Array.isArray(impl)) {
      return impl.some(
        (v) => v === 'IAuthAdapter' || v === 'IIdentityProvider' || v === 'authProvider',
      );
    }
    return false;
  }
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
    const entries = await app.observability.observeOperation(
      'marketplace.list',
      () => app.marketplace.list(ctx, kind ? { kind } : undefined),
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
          permissionApproval: {
            type: 'object',
            properties: {
              targetDigest: { type: 'string' },
              permissionsFingerprint: { type: 'string' },
              approved: { type: 'boolean' },
            },
            additionalProperties: false,
          },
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
    if (!enforcePermissionDiffApproval(body, reply)) { return; }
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
          currentPermissions: {},
          nextPermissions: {},
          permissionApproval: {
            type: 'object',
            properties: {
              targetDigest: { type: 'string' },
              permissionsFingerprint: { type: 'string' },
              approved: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          ...scopeBodySchemaFragment,
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as {
      spec: string;
      currentPermissions?: unknown;
      nextPermissions?: unknown;
      permissionApproval?: PermissionApprovalPayload;
    } & Record<string, unknown>;
    const ctx = parseMutatingScope(body);
    const targetProjectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!requireMutatingScopeIdentity(ctx.scope, request.headers, reply, targetProjectId)) { return; }
    if (!enforcePermissionDiffApproval(body, reply)) { return; }
    if (ctx.scope === 'platform' && !isOwnerReauthenticatedHeaders(request.headers)) {
      const pkgId = extractPackageIdFromSpec(body.spec);
      if (await existingPlatformEntryProvidesAuthProvider(app, pkgId)) {
        requireOwnerReauthenticatedForAuthProvider(request.headers, reply);
        return;
      }
    }
    const result = await app.observability.observeOperation(
      'marketplace.install.registry',
      () => app.marketplace.installRegistryPackage(ctx, body.spec),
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
    schema: {
      tags: ['Marketplace'],
      summary: 'Update package(s) to latest version',
      body: {
        type: 'object',
        properties: {
          packageIds: { type: 'array', items: { type: 'string' }, description: 'Specific ids to update; omit for "all installed"' },
          currentPermissions: {},
          nextPermissions: {},
          permissionApproval: {
            type: 'object',
            properties: {
              targetDigest: { type: 'string' },
              permissionsFingerprint: { type: 'string' },
              approved: { type: 'boolean' },
            },
            additionalProperties: false,
          },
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
    if (!enforcePermissionDiffApproval(body, reply)) { return; }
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
