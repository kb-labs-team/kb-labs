import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  createConfiguredActivityService, type ActivityContext, type ActivityReference,
  type IDocumentDatabase, type IConfig, type IServiceTransport,
} from '@kb-labs/core-platform';

type Resolution = { available: boolean; href?: string; reason?: string };
type ReferenceManifest = {
  projectApi?: { serviceId: string };
  activityReferences?: readonly { kind: string; permission: string }[];
};
type ReferenceRequest = { reference: ActivityReference; context: ActivityContext };
const PROOF = 'x-kb-activity-reference-proof';
const unavailable = (): Resolution => ({ available: false, reason: 'No authorized reference handler is available.' });
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const permissionForContext = (permission: string) => permission.replace(':', '.');

function proof(body: unknown, secret: string): string {
  return createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');
}

/** Verify an internal, signed reference lookup at its owning project service. */
export function verifyActivityReferenceRequest(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  body: unknown,
  projectId: string | undefined,
  permission: string,
): ReferenceRequest | undefined {
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  const supplied = headers[PROOF];
  if (!secret || typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied) || !projectId || !record(body)) { return undefined; }
  const expected = Buffer.from(proof(body, secret), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(supplied, 'hex'))) { return undefined; }
  const { reference, context } = body;
  if (!record(reference) || typeof reference.label !== 'string' || !record(reference.entityRef) ||
      typeof reference.entityRef.kind !== 'string' || typeof reference.entityRef.id !== 'string' ||
      !record(context) || context.projectId !== projectId || typeof context.tenantId !== 'string' ||
      typeof context.actorId !== 'string' || !['human', 'machine', 'shared'].includes(String(context.actorType)) ||
      !Array.isArray(context.permissions) || !context.permissions.every(p => typeof p === 'string') ||
      (!context.permissions.includes('*') && !context.permissions.includes(permissionForContext(permission)))) { return undefined; }
  return body as ReferenceRequest;
}

/** Validate navigation targets without contacting them. */
function isActivityReferenceHref(href: string): boolean {
  if (/[\\\u0000-\u001f]/.test(href)) { return false; }
  if (/^\/(?!\/)/.test(href)) { return true; }
  try {
    const url = new URL(href);
    return /^https?:\/\//i.test(href) && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

/** Expand an authorized manifest template with a fixed origin. */
export function expandActivityReferenceHref(template: string, id: string): string | undefined {
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || !template.includes('{id}')) { return undefined; }
  const authority = /^https?:\/\/([^/?#]+)/i.exec(template)?.[1];
  if (authority && /[{}]/.test(authority)) { return undefined; }
  if (!authority && !/^\/p\/(?!\/)[a-zA-Z0-9/_-]+\?[^\\#]*\{id\}[^#]*$/.test(template)) { return undefined; }
  const href = template.replaceAll('{id}', encodeURIComponent(id));
  return isActivityReferenceHref(href) ? href : undefined;
}

function referenceDestination(baseUrl: string, prefix: string | undefined): URL | undefined {
  try {
    const base = new URL(baseUrl);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash || (prefix && !/^\/[A-Za-z0-9_-]+$/.test(prefix))) { return undefined; }
    const target = new URL((prefix ?? '') + '/api/v1/activity/references/resolve', base);
    return target.origin === base.origin ? target : undefined;
  } catch { return undefined; }
}

/** Resolve registered kinds through their owning project's service. */
export function createSurfaceActivityService(options: {
  docs: IDocumentDatabase;
  config?: IConfig;
  transport?: IServiceTransport;
  manifests?: readonly ReferenceManifest[];
}) {
  async function resolveReference(reference: ActivityReference, context: ActivityContext): Promise<Resolution> {
    const entity = reference.entityRef;
    if (!entity) { return unavailable(); }
    if (entity.kind === 'activity') {
      // The Activity service checks project access before invoking this resolver.
      return { available: true, href: '/p/activity?activityId=' + encodeURIComponent(entity.id) };
    }
    const declarations = (options.manifests ?? []).flatMap(manifest =>
      manifest.projectApi && manifest.activityReferences
        ? manifest.activityReferences.filter(item => item.kind === entity.kind)
          .map(item => ({ ...item, serviceId: manifest.projectApi!.serviceId }))
        : []);
    const handler = declarations.length === 1 ? declarations[0] : declarations.length === 0 ? { serviceId: 'rest', permission: undefined } : undefined;
    const secret = process.env.GATEWAY_INTERNAL_SECRET;
    if (!handler || !options.transport || !secret ||
      (handler.permission && !context.permissions?.includes('*') && !context.permissions?.includes(permissionForContext(handler.permission)))) {
      return unavailable();
    }
    try {
      const upstream = await options.transport.resolveProjectService(context.projectId, handler.serviceId);
      if (!upstream) { return unavailable(); }
      try {
        const destination = referenceDestination(upstream.baseUrl, upstream.pathPrefix);
        if (!destination || upstream.socketPath) { return unavailable(); }
        const body = { reference, context };
        const response = await fetch(destination, {
          method: 'POST', headers: { ...upstream.headers, 'content-type': 'application/json', [PROOF]: proof(body, secret) },
          body: JSON.stringify(body), signal: AbortSignal.timeout(3000), redirect: 'error',
        });
        if (!response.ok) { return unavailable(); }
        const result: unknown = await response.json();
        if (!record(result) || result.ok !== true || !record(result.data) || result.data.available !== true ||
          typeof result.data.href !== 'string' || !isActivityReferenceHref(result.data.href)) { return unavailable(); }
        return { available: true, href: result.data.href };
      } finally { upstream.release?.(); }
    } catch { return unavailable(); }
  }
  return createConfiguredActivityService(options.docs, options.config, { resolveReference });
}
