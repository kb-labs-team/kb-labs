/**
 * Shared URL-component matcher for plugin runtime fetch and WebSocket egress permissions.
 */

export const HTTP_FETCH_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);
export const WEBSOCKET_PROTOCOLS: ReadonlySet<string> = new Set(['ws:', 'wss:']);

const CONTROL_OR_BACKSLASH = /[\u0000-\u001f\u007f\\]/;

function defaultPortForProtocol(protocol: string): string {
  if (protocol === 'http:' || protocol === 'ws:') {
    return '80';
  }
  if (protocol === 'https:' || protocol === 'wss:') {
    return '443';
  }
  return '';
}

function splitAuthority(authority: string): { hostPattern: string; portPattern?: string } | undefined {
  if (!authority) {
    return undefined;
  }

  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) {
      return undefined;
    }
    const hostPattern = authority.slice(0, closeIdx + 1);
    const tail = authority.slice(closeIdx + 1);
    if (!tail) {
      return { hostPattern };
    }
    if (!tail.startsWith(':')) {
      return undefined;
    }
    return { hostPattern, portPattern: tail.slice(1) };
  }

  const colonIdx = authority.indexOf(':');
  if (colonIdx === -1) {
    return { hostPattern: authority };
  }
  if (authority.indexOf(':', colonIdx + 1) !== -1) {
    return undefined;
  }
  const hostPattern = authority.slice(0, colonIdx);
  const portPattern = authority.slice(colonIdx + 1);
  if (!hostPattern || !portPattern) {
    return undefined;
  }
  return { hostPattern, portPattern };
}

function matchesHostPattern(hostname: string, hostPattern: string): boolean {
  const host = hostname.toLowerCase();
  const hp = hostPattern.toLowerCase();

  if (!hp || hp.endsWith('.')) {
    return false;
  }
  if (hp === '*') {
    return true;
  }

  // Strictly dot-bounded wildcard subdomain (e.g. '*.github.com')
  if (hp.startsWith('*.') && !hp.slice(2).includes('*') && !hp.slice(2).includes('?')) {
    const suffix = hp.slice(1);
    return suffix.length > 1 && host.endsWith(suffix) && host.length > suffix.length;
  }

  if (!hp.includes('*') && !hp.includes('?')) {
    return host === hp;
  }

  // Label-bounded glob: '*' and '?' never cross '.' boundaries
  const escaped = hp
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^.]+')
    .replace(/\?/g, '[^.]');
  return new RegExp(`^${escaped}$`).test(host);
}

function matchesPathPattern(target: URL, pathPattern: string): boolean {
  if (!pathPattern.startsWith('/')) {
    return false;
  }
  const candidate = pathPattern.includes('?')
    ? `${target.pathname}${target.search}`
    : target.pathname;
  const escaped = pathPattern
    .replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(candidate);
}

export function matchesNetworkUrlPattern(
  rawUrl: string,
  rawPattern: string,
  allowedProtocols: ReadonlySet<string> = HTTP_FETCH_PROTOCOLS,
): boolean {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return false;
  }

  const protocol = target.protocol.toLowerCase();
  if (!allowedProtocols.has(protocol)) {
    return false;
  }
  if (!target.hostname || target.hostname.endsWith('.')) {
    return false;
  }

  const pattern = rawPattern.trim();
  if (!pattern || CONTROL_OR_BACKSLASH.test(pattern)) {
    return false;
  }
  if (pattern === '*' || pattern === '**') {
    return true;
  }

  let rest = pattern;
  let hasExplicitScheme = false;
  const schemeSepIdx = pattern.indexOf('://');
  if (schemeSepIdx !== -1) {
    const schemePattern = pattern.slice(0, schemeSepIdx).toLowerCase();
    if (!schemePattern || (schemePattern !== '*' && `${schemePattern}:` !== protocol)) {
      return false;
    }
    rest = pattern.slice(schemeSepIdx + 3);
    hasExplicitScheme = schemePattern !== '*';
  }

  if (!rest || rest.startsWith('/') || rest.includes('@')) {
    return false;
  }

  let pathStartIdx = -1;
  for (const ch of ['/', '?', '#']) {
    const idx = rest.indexOf(ch);
    if (idx !== -1 && (pathStartIdx === -1 || idx < pathStartIdx)) {
      pathStartIdx = idx;
    }
  }

  const authority = pathStartIdx === -1 ? rest : rest.slice(0, pathStartIdx);
  const pathPattern = pathStartIdx === -1 ? undefined : rest.slice(pathStartIdx);

  const parsedAuthority = splitAuthority(authority);
  if (!parsedAuthority) {
    return false;
  }

  if (!matchesHostPattern(target.hostname, parsedAuthority.hostPattern)) {
    return false;
  }

  const defaultPort = defaultPortForProtocol(protocol);
  const effectiveTargetPort = target.port || defaultPort;
  if (parsedAuthority.portPattern !== undefined) {
    if (parsedAuthority.portPattern !== '*' && !/^\d+$/.test(parsedAuthority.portPattern)) {
      return false;
    }
    if (parsedAuthority.portPattern !== '*' && effectiveTargetPort !== parsedAuthority.portPattern) {
      return false;
    }
  } else if (hasExplicitScheme && defaultPort && effectiveTargetPort !== defaultPort) {
    return false;
  }

  if (pathPattern !== undefined) {
    return matchesPathPattern(target, pathPattern);
  }

  return true;
}
