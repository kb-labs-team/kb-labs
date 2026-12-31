/**
 * Safe relative destination & MCP UI/surface payload validators (`S-478.1`, `S-478.3`, `S-478.5`, `S-478.7`).
 * Zero cross-plugin coupling: allows only Studio-owned relative prefixes.
 */

const ALLOWED_ROUTE_PREFIXES = ['/p/', '/observability/logs', '/account/', '/admin/', '/settings/'];

export const MAX_SURFACE_BYTES = 65_536;
export const MAX_SURFACE_DEPTH = 8;

export function isSafeStudioRelativePath(raw: unknown): raw is string {
  if (typeof raw !== 'string') { return false; }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) { return false; }
  // Reject schemes (`javascript:`, `https:`, etc.), protocol-relative (`//`), backslashes, and traversal.
  if (trimmed.startsWith('//') || trimmed.includes('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return false;
  }
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
  if (!pathOnly.startsWith('/')) { return false; }
  if (pathOnly.split('/').some((seg) => seg === '..')) { return false; }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return false;
  }
  if (decoded.includes('\\') || decoded.split('/').some((seg) => seg === '..')) {
    return false;
  }
  return ALLOWED_ROUTE_PREFIXES.some((prefix) => pathOnly === prefix || pathOnly.startsWith(prefix));
}

export function isWithinJsonBounds(value: unknown, maxBytes = MAX_SURFACE_BYTES, maxDepth = MAX_SURFACE_DEPTH): boolean {
  const seen = new WeakSet<object>();
  const check = (node: unknown, depth: number): boolean => {
    if (depth > maxDepth) { return false; }
    if (node === null || typeof node !== 'object') { return true; }
    if (seen.has(node as object)) { return false; }
    seen.add(node as object);
    if (Array.isArray(node)) {
      return node.every((item) => check(item, depth + 1));
    }
    return Object.values(node as Record<string, unknown>).every((item) => check(item, depth + 1));
  };
  if (!check(value, 0)) { return false; }
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') <= maxBytes;
  } catch {
    return false;
  }
}

export interface ValidatedSurfaceDescriptor {
  schema: 'kb.studio-surface/1';
  instanceId: string;
  provider: 'host' | 'plugin';
  ownerId: string;
  surfaceId: string;
  propsVersion: number;
  placement: 'inline' | 'inspector';
  props: Record<string, unknown>;
  fallback: {
    title: string;
    summary: string;
    destination?: string;
  };
}

/**
 * Fail-closed validation of an MCP `_meta.kbSurface` descriptor against the
 * trusted tool registration's producer identity (never shared `serverId`).
 */
export function validateToolSurfaceDescriptor(
  raw: unknown,
  trustedProducer: { provider: 'host' | 'plugin'; ownerId: string; allowedSurfaceIds?: readonly string[] },
): ValidatedSurfaceDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return null; }
  if (!isWithinJsonBounds(raw)) { return null; }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'kb.studio-surface/1') { return null; }
  if (typeof obj.instanceId !== 'string' || !obj.instanceId) { return null; }
  if (obj.provider !== trustedProducer.provider) { return null; }
  if (obj.ownerId !== trustedProducer.ownerId) { return null; }
  if (typeof obj.surfaceId !== 'string' || !obj.surfaceId) { return null; }
  if (trustedProducer.allowedSurfaceIds && !trustedProducer.allowedSurfaceIds.includes(obj.surfaceId)) {
    return null;
  }
  if (typeof obj.propsVersion !== 'number' || !Number.isInteger(obj.propsVersion) || obj.propsVersion < 1) {
    return null;
  }
  if (obj.placement !== 'inline' && obj.placement !== 'inspector') { return null; }
  if (!obj.props || typeof obj.props !== 'object' || Array.isArray(obj.props)) { return null; }
  const fb = obj.fallback;
  if (!fb || typeof fb !== 'object' || Array.isArray(fb)) { return null; }
  const fbObj = fb as Record<string, unknown>;
  if (typeof fbObj.title !== 'string' || typeof fbObj.summary !== 'string') { return null; }
  const safeDest = isSafeStudioRelativePath(fbObj.destination) ? fbObj.destination : undefined;
  return {
    schema: 'kb.studio-surface/1',
    instanceId: obj.instanceId,
    provider: trustedProducer.provider,
    ownerId: trustedProducer.ownerId,
    surfaceId: obj.surfaceId,
    propsVersion: obj.propsVersion,
    placement: obj.placement,
    props: obj.props as Record<string, unknown>,
    fallback: {
      title: fbObj.title,
      summary: fbObj.summary,
      ...(safeDest ? { destination: safeDest } : {}),
    },
  };
}
