/** Recover the platform's own project MCP address after a stale loopback port fails. */
export function resolveBuiltinMcpEndpoint(
  server: { id: string; url?: string; headerRefs?: Record<string, string>; envRefs?: Record<string, string> },
  projectId: string, gatewayUrl: string,
): string | undefined {
  const original = server.url;
  if (!original || server.id !== 'kb-labs' || Object.keys(server.headerRefs ?? {}).length ||
      Object.keys(server.envRefs ?? {}).length) { return original; }
  try {
    const source = new URL(original);
    const gateway = new URL(gatewayUrl);
    const path = '/api/v1/projects/' + projectId + '/mcp';
    if (!['http:', 'https:'].includes(source.protocol) ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname) ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(gateway.hostname) ||
        (source.protocol === 'https:' && gateway.protocol !== 'https:') ||
        source.pathname !== path || source.search || source.hash || source.username || source.password ||
        !['http:', 'https:'].includes(gateway.protocol) || gateway.username || gateway.password ||
        gateway.search || gateway.hash || gateway.pathname !== '/') { return original; }
    return new URL(path, gateway).toString();
  } catch { return original; }
}

export function isConnectionRefused(error: unknown): boolean {
  if (!error || typeof error !== 'object') { return false; }
  const value = error as { code?: unknown; cause?: unknown; errors?: unknown[] };
  return value.code === 'ECONNREFUSED' || (value.cause !== error && isConnectionRefused(value.cause)) ||
    Boolean(value.errors?.some(isConnectionRefused));
}
