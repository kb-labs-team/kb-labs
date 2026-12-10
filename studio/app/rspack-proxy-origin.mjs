/**
 * Rspack's dev proxy is the same-origin boundary for Studio API calls. Point
 * browser Origin at the Gateway it proxies to so Gateway can recognize and
 * suppress that trusted same-origin value before forwarding to project APIs.
 */
export function createGatewayOriginRewriter(target) {
  const gatewayOrigin = new URL(target).origin;

  return (proxyRequest, request) => {
    const origin = request.headers.origin;
    const host = request.headers.host;
    if (typeof origin !== 'string' || origin === 'null' || typeof host !== 'string' || host.trim() !== host) return;

    // Rspack's dev server is the TLS endpoint in this mode. Do not infer the
    // browser scheme from forwarded headers, which an untrusted caller can set.
    const scheme = request.socket?.encrypted ? 'https:' : 'http:';
    try {
      const requestUrl = new URL(`${scheme}//${host}`);
      const originUrl = new URL(origin);
      if (
        requestUrl.pathname !== '/' || requestUrl.search || requestUrl.hash ||
        requestUrl.username || requestUrl.password ||
        originUrl.pathname !== '/' || originUrl.search || originUrl.hash ||
        originUrl.username || originUrl.password ||
        !['http:', 'https:'].includes(originUrl.protocol) || originUrl.origin !== origin
      ) return;
      if (originUrl.origin === requestUrl.origin) {
        proxyRequest.setHeader('origin', gatewayOrigin);
      }
    } catch {
      return;
    }
  };
}
