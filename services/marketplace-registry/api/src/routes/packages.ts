import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RegistryService } from '@kb-labs/marketplace-registry-core';
import type { PublishRequest, PromoteChannelRequest, RegistryChannel } from '@kb-labs/marketplace-registry-contracts';
import {
  isAuthorizedOfficialPublisher,
  requireRegistryAuth,
  requireRegistryPublisher,
  resolveRegistryPrincipalId,
} from '../auth-middleware.js';
import { parseMultipart } from '../multipart.js';

const MAX_META_DESCRIPTION_LENGTH = 2000;
const MAX_META_README_LENGTH = 256_000;
const MAX_META_KEYWORDS_COUNT = 32;
const MAX_META_KEYWORD_LENGTH = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateMetaFieldValues(meta: Record<string, unknown>): string | null {
  if (meta.description !== undefined && (typeof meta.description !== 'string' || meta.description.length > MAX_META_DESCRIPTION_LENGTH)) {
    return `Metadata field description must be a string <= ${MAX_META_DESCRIPTION_LENGTH} chars`;
  }
  if (meta.readme !== undefined && (typeof meta.readme !== 'string' || meta.readme.length > MAX_META_README_LENGTH)) {
    return `Metadata field readme must be a string <= ${MAX_META_README_LENGTH} chars`;
  }
  if (meta.keywords !== undefined) {
    if (!Array.isArray(meta.keywords) || meta.keywords.length > MAX_META_KEYWORDS_COUNT) {
      return `Metadata field keywords must be an array of <= ${MAX_META_KEYWORDS_COUNT} strings`;
    }
    for (const kw of meta.keywords) {
      if (typeof kw !== 'string' || kw.length > MAX_META_KEYWORD_LENGTH) {
        return `Each keyword must be a string <= ${MAX_META_KEYWORD_LENGTH} chars`;
      }
    }
  }
  return null;
}

const VALID_CHANNELS = new Set<RegistryChannel>(['stable', 'canary', 'candidate']);

function isRegistryChannel(value: unknown): value is RegistryChannel {
  return typeof value === 'string' && VALID_CHANNELS.has(value as RegistryChannel);
}

export interface RegisterPackageRoutesOptions {
  /** Maximum upload bytes passed to multipart parser (default: 50 MB). */
  readonly maxUploadBytes?: number;
  /** Per-author mutation requests allowed per minute (0 disables; default: 20). */
  readonly maxMutationsPerAuthorPerMinute?: number;
}

class MutationRateLimiter {
  private readonly maxPerMinute: number;
  private readonly buckets = new Map<string, { bucket: number; count: number }>();

  constructor(maxPerMinute: number) {
    this.maxPerMinute = maxPerMinute;
  }

  check(publisherId: string, nowMs: number = Date.now()): void {
    if (this.maxPerMinute <= 0) {
      return;
    }
    const windowMs = 60_000;
    const bucket = Math.floor(nowMs / windowMs);
    const existing = this.buckets.get(publisherId);
    if (!existing || existing.bucket !== bucket) {
      // Opportunistic bound on memory if many distinct authors hit the server.
      if (this.buckets.size > 10_000) {
        for (const [key, entry] of this.buckets) {
          if (entry.bucket < bucket) {
            this.buckets.delete(key);
          }
        }
      }
      this.buckets.set(publisherId, { bucket, count: 1 });
      return;
    }
    if (existing.count >= this.maxPerMinute) {
      const retryAfter = Math.max(1, Math.ceil((windowMs - (nowMs % windowMs)) / 1000));
      throw Object.assign(
        new Error(`Mutation rate limit exceeded (${this.maxPerMinute}/minute).`),
        {
          code: 'RATE_LIMITED',
          statusCode: 429,
          retryAfter,
          hint: `Wait ${retryAfter}s before retrying package mutations.`,
        },
      );
    }
    existing.count += 1;
  }
}

export function registerPackageRoutes(
  app: FastifyInstance,
  registry: RegistryService,
  options: RegisterPackageRoutesOptions = {},
): void {
  const maxUploadBytes = options.maxUploadBytes ?? 50 * 1024 * 1024;
  const mutationLimiter = new MutationRateLimiter(options.maxMutationsPerAuthorPerMinute ?? 20);
  const enforceMutationLimit = (req: FastifyRequest): void => {
    const { authContext, registryPublisher } = requireRegistryPublisher(req);
    if (
      isAuthorizedOfficialPublisher(authContext, (candidate) =>
        Boolean(registry.isOfficialPublisherNamespace?.(candidate)),
      )
    ) {
      return;
    }
    mutationLimiter.check(registryPublisher.publisherId);
  };
  app.get<{ Querystring: { identity: string; version?: string; channel?: RegistryChannel; token?: string } }>(
    '/api/v1/resolve',
    {
      config: { registryAccess: 'public' },
      schema: {
        querystring: {
          type: 'object',
          required: ['identity'],
          properties: {
            identity: { type: 'string', minLength: 1, maxLength: 256 },
            version: { type: 'string', minLength: 1, maxLength: 128 },
            channel: { type: 'string', enum: ['stable', 'canary', 'candidate'] },
            token: { type: 'string', minLength: 1, maxLength: 256 },
          },
          additionalProperties: false,
        },
      },
      preValidation: async (req, reply) => {
        const queryIdx = req.raw.url?.indexOf('?') ?? -1;
        if (queryIdx !== -1) {
          const hashIdx = req.raw.url!.indexOf('#', queryIdx);
          const rawQuery = hashIdx === -1
            ? req.raw.url!.slice(queryIdx + 1)
            : req.raw.url!.slice(queryIdx + 1, hashIdx);
          const allowedParams = new Set(['identity', 'version', 'channel', 'token']);
          for (const key of new URLSearchParams(rawQuery).keys()) {
            if (!allowedParams.has(key)) {
              return reply.code(400).send({ error: `Unexpected query parameter: ${key}` });
            }
          }
        }
      },
    },
    async (req, reply) => {
      const identity = req.query.identity;
      const token = extractShareToken(req);
      const resolvedToken = token ? await registry.resolveShareToken(token) : null;
      const callerPrincipal = resolveRegistryPrincipalId(req.authContext);
      const result = req.query.channel !== undefined
        ? await registry.resolveIdentity(identity, callerPrincipal, resolvedToken, req.query.version, req.query.channel)
        : await registry.resolveIdentity(identity, callerPrincipal, resolvedToken, req.query.version);
      if (result.status !== 'found') { return reply.send(result); }
      const [handle, ...nameParts] = result.package.signatureSubject?.split('/') ?? [];
      const entry = handle && nameParts.length ? await registry.getEntry(handle, nameParts.join('/')) : null;
      if (!entry) { return reply.code(404).send({ status: 'not-found-owned' }); }
      if (!registry.canAccess(entry, callerPrincipal, resolvedToken, result.package.version)) {
        return reply.code(403).send({ error: 'Access denied' });
      }
      return reply.send(result);
    },
  );

  // ── Public: list or search public packages ───────────────────────────────
  app.get<{ Querystring: { q?: string } }>('/api/v1/packages', { config: { registryAccess: 'public' } }, async (req, reply) => {
    const rawQ = (req.query as { q?: unknown })?.q;
    if (rawQ !== undefined && typeof rawQ !== 'string') {
      return reply.code(400).send({ error: 'Invalid query parameter' });
    }
    if (typeof rawQ === 'string' && rawQ.length > 128) {
      return reply.code(400).send({ error: 'Search query exceeds 128 characters' });
    }
    const q = typeof rawQ === 'string' ? rawQ : undefined;
    const packages = q?.trim()
      ? await registry.searchPackages(q)
      : await registry.listPublicPackages();
    return reply.send(packages);
  });

  // ── Public: get package metadata ─────────────────────────────────────────
  app.get<{ Params: { handle: string; name: string } }>(
    '/api/v1/packages/:handle/:name',
    { config: { registryAccess: 'public' } },
    async (req, reply) => {
      const { handle, name } = req.params;
      const entry = await registry.getEntry(handle, name);
      if (!entry) { return reply.code(404).send({ error: 'Package not found' }); }

      const token = extractShareToken(req);
      const resolvedToken = token ? await registry.resolveShareToken(token) : null;
      const callerNs = resolveRegistryPrincipalId(req.authContext);

      if (!registry.canAccess(entry, callerNs, resolvedToken)) {
        return reply.code(403).send({ error: 'Access denied' });
      }

      const visibleEntry = registry.getVisibleEntry(entry, callerNs, resolvedToken);
      if (!visibleEntry) { return reply.code(403).send({ error: 'Access denied' }); }
      return reply.send(visibleEntry);
    },
  );

  // ── Public: package stats ─────────────────────────────────────────────────
  app.get<{ Params: { handle: string; name: string } }>(
    '/api/v1/packages/:handle/:name/stats',
    { config: { registryAccess: 'public' } },
    async (req, reply) => {
      const { handle, name } = req.params;
      const entry = await registry.getEntry(handle, name);
      if (!entry) { return reply.code(404).send({ error: 'Package not found' }); }
      const token = extractShareToken(req);
      const resolvedToken = token ? await registry.resolveShareToken(token) : null;
      const callerNs = resolveRegistryPrincipalId(req.authContext);
      if (!registry.canAccess(entry, callerNs, resolvedToken)) {
        return reply.code(403).send({ error: 'Access denied' });
      }
      return reply.send(await registry.getStats(handle, name, callerNs, resolvedToken));
    },
  );

  // ── Auth: list my packages ────────────────────────────────────────────────
  app.get('/api/v1/my/packages', { config: { registryAccess: 'user' } }, async (req, reply) => {
    const { publisherId } = requireRegistryAuth(req).registryPublisher;
    const packages = await registry.listByAuthor(publisherId);
    return reply.send(packages);
  });

  // ── Auth: publish (multipart: tarball + meta JSON) ───────────────────────
  app.post('/api/v1/packages/publish', { config: { registryAccess: 'publisher' } }, async (req, reply) => {
    const { authContext, registryPublisher } = requireRegistryPublisher(req);
    const { publisherId } = registryPublisher;
    const handle = req.headers['x-author-handle'] as string | undefined;
    if (!handle) {
      return reply.code(400).send({ error: 'Missing X-Author-Handle header' });
    }

    const { tarball, fields } = await parseMultipart(req, maxUploadBytes);
    if (!tarball) { return reply.code(400).send({ error: 'Missing tarball file' }); }
    if (!fields.meta) { return reply.code(400).send({ error: 'Missing meta field' }); }

    let parsedMeta: unknown;
    try {
      parsedMeta = JSON.parse(fields.meta);
    } catch {
      return reply.code(400).send({ error: 'Invalid meta JSON' });
    }

    if (!isPlainObject(parsedMeta)) {
      return reply.code(422).send({ error: 'UnprocessableEntity', code: 'INVALID_METADATA', message: 'Publish request must be a JSON object' });
    }
    if (parsedMeta.visibility !== 'public' && parsedMeta.visibility !== 'private') {
      return reply.code(422).send({ error: 'UnprocessableEntity', code: 'INVALID_METADATA', message: "Publish visibility must be 'public' or 'private'" });
    }
    if (!isPlainObject(parsedMeta.meta)) {
      return reply.code(422).send({ error: 'UnprocessableEntity', code: 'INVALID_METADATA', message: 'Publish request meta must be a JSON object' });
    }
    if (parsedMeta.channel !== undefined && !isRegistryChannel(parsedMeta.channel)) {
      return reply.code(422).send({
        error: 'UnprocessableEntity',
        code: 'INVALID_CHANNEL',
        message: `Invalid release channel '${String(parsedMeta.channel)}'`,
        hint: "Use one of: 'stable', 'canary', 'candidate'.",
      });
    }
    if (parsedMeta.releaseNotes !== undefined && (typeof parsedMeta.releaseNotes !== 'string' || parsedMeta.releaseNotes.length > 16_384)) {
      return reply.code(422).send({
        error: 'UnprocessableEntity',
        code: 'INVALID_METADATA',
        message: 'releaseNotes must be a string <= 16384 chars',
      });
    }
    const metaErr = validateMetaFieldValues(parsedMeta.meta);
    if (metaErr) {
      return reply.code(422).send({ error: 'UnprocessableEntity', code: 'INVALID_METADATA', message: metaErr });
    }

    const publishReq = parsedMeta as unknown as PublishRequest;
    const isOfficial = isAuthorizedOfficialPublisher(authContext, (candidate) =>
      Boolean(registry.isOfficialPublisherNamespace?.(candidate)),
    );
    const result = await registry.publish(tarball, publishReq, handle, publisherId, {
      officialPublisherAuthorized: isOfficial,
    });
    return reply.code(201).send(result);
  });

  // ── Public: get accessible package channel pointers ──────────────────────
  app.get<{ Params: { handle: string; name: string } }>(
    '/api/v1/packages/:handle/:name/channels',
    { config: { registryAccess: 'public' } },
    async (req, reply) => {
      const { handle, name } = req.params;
      const entry = await registry.getEntry(handle, name);
      if (!entry) { return reply.code(404).send({ error: 'Package not found' }); }

      const token = extractShareToken(req);
      const resolvedToken = token ? await registry.resolveShareToken(token) : null;
      const callerNs = resolveRegistryPrincipalId(req.authContext);

      if (!registry.canAccess(entry, callerNs, resolvedToken)) {
        return reply.code(403).send({ error: 'Access denied' });
      }
      const visibleEntry = registry.getVisibleEntry(entry, callerNs, resolvedToken);
      if (!visibleEntry) { return reply.code(403).send({ error: 'Access denied' }); }
      return reply.send(visibleEntry.channels ?? {});
    },
  );

  // ── Public: get visibility-filtered, semver-sorted version history ───────
  app.get<{ Params: { handle: string; name: string } }>(
    '/api/v1/packages/:handle/:name/versions',
    { config: { registryAccess: 'public' } },
    async (req, reply) => {
      const { handle, name } = req.params;
      const entry = await registry.getEntry(handle, name);
      if (!entry) { return reply.code(404).send({ error: 'Package not found' }); }

      const token = extractShareToken(req);
      const resolvedToken = token ? await registry.resolveShareToken(token) : null;
      const callerNs = resolveRegistryPrincipalId(req.authContext);

      if (!registry.canAccess(entry, callerNs, resolvedToken)) {
        return reply.code(403).send({ error: 'Access denied' });
      }
      const history = registry.getVersionHistoryView(entry, callerNs, resolvedToken);
      if (!history) { return reply.code(403).send({ error: 'Access denied' }); }
      return reply.send(history);
    },
  );

  // ── Auth: promote package channel pointer ────────────────────────────────
  app.post<{ Params: { handle: string; name: string; channel: string } }>(
    '/api/v1/packages/:handle/:name/channels/:channel/promote',
    { config: { registryAccess: 'publisher' } },
    async (req, reply) => {
      const { handle, name, channel } = req.params;
      const { publisherId } = requireRegistryPublisher(req).registryPublisher;
      enforceMutationLimit(req);
      await assertOwner(req, registry, handle, name);
      if (!isRegistryChannel(channel)) {
        return reply.code(422).send({
          error: 'UnprocessableEntity',
          code: 'INVALID_CHANNEL',
          message: `Invalid release channel '${channel}'`,
          hint: "Use one of: 'stable', 'canary', 'candidate'.",
        });
      }
      if (!isPlainObject(req.body) || typeof req.body.version !== 'string') {
        return reply.code(422).send({
          error: 'UnprocessableEntity',
          code: 'INVALID_CHANNEL',
          message: 'Promote request must include a version string',
        });
      }
      if (
        req.body.expectedIntegrity !== undefined &&
        (typeof req.body.expectedIntegrity !== 'string' || req.body.expectedIntegrity.trim().length === 0)
      ) {
        return reply.code(422).send({
          error: 'UnprocessableEntity',
          code: 'INVALID_CHANNEL',
          message: 'expectedIntegrity must be a non-empty string',
        });
      }
      const promoteReq: PromoteChannelRequest = {
        version: req.body.version,
        ...(req.body.expectedRevision !== undefined ? { expectedRevision: req.body.expectedRevision as number } : {}),
        ...(req.body.expectedIntegrity !== undefined ? { expectedIntegrity: req.body.expectedIntegrity } : {}),
      };
      try {
        const result = await registry.promoteChannel(handle, name, channel, promoteReq, publisherId, { callerPublisherId: publisherId });
        return reply.code(200).send(result);
      } catch (err: unknown) {
        const code = typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
        if (code === 'INTEGRITY_MISMATCH' || code === 'CHANNEL_REVISION_CONFLICT') {
          const message = err instanceof Error ? err.message : String(err);
          const hint = typeof err === 'object' && err !== null && 'hint' in err && typeof (err as { hint?: unknown }).hint === 'string'
            ? (err as { hint: string }).hint
            : undefined;
          return reply.code(409).send({
            error: 'Conflict',
            code,
            message,
            ...(hint ? { hint } : {}),
          });
        }
        throw err;
      }
    },
  );

  // ── Auth: publish metadata only ───────────────────────────────────────────
  app.patch<{ Params: { handle: string; name: string } }>(
    '/api/v1/packages/:handle/:name/meta',
    { config: { registryAccess: 'publisher' } },
    async (req, reply) => {
      const { handle, name } = req.params;
      enforceMutationLimit(req);
      await assertOwner(req, registry, handle, name);
      if (req.body !== undefined && !isPlainObject(req.body)) {
        return reply.code(422).send({ error: 'UnprocessableEntity', code: 'INVALID_METADATA', message: 'Metadata update body must be a JSON object' });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const metaErr = validateMetaFieldValues(body);
      if (metaErr) {
        return reply.code(422).send({ error: 'UnprocessableEntity', code: 'INVALID_METADATA', message: metaErr });
      }
      await registry.updateMeta(handle, name, body);
      return reply.code(204).send();
    },
  );

  // ── Auth: yank version ────────────────────────────────────────────────────
  app.post<{ Params: { handle: string; name: string; version: string } }>(
    '/api/v1/packages/:handle/:name/:version/yank',
    { config: { registryAccess: 'publisher' } },
    async (req, reply) => {
      const { handle, name, version } = req.params;
      enforceMutationLimit(req);
      await assertOwner(req, registry, handle, name);
      const { reason } = (req.body as any) ?? {};
      await registry.yank(handle, name, version, reason);
      return reply.code(204).send();
    },
  );

  // ── Auth: deprecate package ───────────────────────────────────────────────
  app.post<{ Params: { handle: string; name: string } }>(
    '/api/v1/packages/:handle/:name/deprecate',
    { config: { registryAccess: 'publisher' } },
    async (req, reply) => {
      const { handle, name } = req.params;
      enforceMutationLimit(req);
      await assertOwner(req, registry, handle, name);
      const { message } = (req.body as any) ?? {};
      await registry.deprecate(handle, name, message);
      return reply.code(204).send();
    },
  );

  // ── Auth: share — add to allowlist ────────────────────────────────────────
  app.post<{ Params: { handle: string; name: string } }>(
    '/api/v1/packages/:handle/:name/share/allowlist',
    { config: { registryAccess: 'publisher' } },
    async (req, reply) => {
      const { handle, name } = req.params;
      enforceMutationLimit(req);
      await assertOwner(req, registry, handle, name);
      const { namespaceId } = (req.body as any) ?? {};
      if (!namespaceId) { return reply.code(400).send({ error: 'Missing namespaceId' }); }
      await registry.addToAllowlist(handle, name, namespaceId);
      return reply.code(204).send();
    },
  );

  // ── Auth: share — create link token ──────────────────────────────────────
  app.post<{ Params: { handle: string; name: string } }>(
    '/api/v1/packages/:handle/:name/share/token',
    { config: { registryAccess: 'publisher' } },
    async (req, reply) => {
      const { handle, name } = req.params;
      enforceMutationLimit(req);
      await assertOwner(req, registry, handle, name);
      const body = isPlainObject(req.body) ? req.body : {};
      let ttlMs: number | undefined;
      if (body.ttlDays !== undefined) {
        if (typeof body.ttlDays !== 'number' || !Number.isInteger(body.ttlDays) || body.ttlDays < 1 || body.ttlDays > 365) {
          return reply.code(400).send({ error: 'Invalid ttlDays: must be an integer between 1 and 365' });
        }
        ttlMs = body.ttlDays * 24 * 60 * 60 * 1000;
      }
      const shareToken = await registry.createShareToken(handle, name, ttlMs);
      return reply.code(201).send(shareToken);
    },
  );

  // ── Public package download; Registry auth still verifies the Gateway boundary ──
  app.get<{ Params: { handle: string; name: string; version: string } }>(
    '/api/v1/packages/:handle/:name/:version/tarball',
    { config: { registryAccess: 'public' } },
    async (req, reply) => {
      const { handle, name, version } = req.params;
      const entry = await registry.getEntry(handle, name);
      if (!entry) { return reply.code(404).send({ error: 'Package not found' }); }

      const token = extractShareToken(req);
      const resolvedToken = token ? await registry.resolveShareToken(token) : null;
      const callerNs = resolveRegistryPrincipalId(req.authContext);

      const requestedVersion = entry.versions.find(candidate => candidate.version === version);
      if (!requestedVersion || !registry.canAccess(entry, callerNs, resolvedToken, version)) {
        return reply.code(404).send({
          error: 'NotFound', code: 'VERSION_NOT_FOUND', message: `Version ${version} not found`,
        });
      }

      const { tarball, signature } = await registry.getTarball(handle, name, version, {
        namespaceId: callerNs,
        shareToken: resolvedToken,
      });
      await registry.incrementInstalls(handle, name, version);

      const safeFilename = `${name}-${version}.tgz`.replace(/[^A-Za-z0-9._-]/g, '_');
      return reply
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Disposition', `attachment; filename="${safeFilename}"`)
        .header('X-Registry-Signature', signature ? JSON.stringify(signature) : '')
        .send(tarball);
    },
  );

  // ── Admin: feature/unfeature ──────────────────────────────────────────────
  app.post<{ Params: { handle: string; name: string } }>(
    '/api/v1/admin/packages/:handle/:name/feature',
    { config: { registryAccess: 'admin' } },
    async (req, reply) => {
      requireRegistryAuth(req);
      const { handle, name } = req.params;
      const { featured = true } = (req.body as any) ?? {};
      await registry.setFeatured(handle, name, featured);
      return reply.code(204).send();
    },
  );
}

async function assertOwner(req: FastifyRequest, registry: RegistryService, handle: string, name: string): Promise<void> {
  const { publisherId } = requireRegistryPublisher(req).registryPublisher;
  const entry = await registry.getEntry(handle, name);
  if (!entry) {
    throw Object.assign(new Error('Package not found'), { code: 'PACKAGE_NOT_FOUND', statusCode: 404 });
  }
  if (entry.authorNamespaceId !== publisherId) {
    throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', statusCode: 403 });
  }
}

function extractShareToken(req: FastifyRequest): string | undefined {
  const query = req.query as { token?: unknown } | undefined;
  if (typeof query?.token === 'string') {
    return query.token;
  }
  const header = req.headers['x-share-token'];
  return typeof header === 'string' ? header : undefined;
}
