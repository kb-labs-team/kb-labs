import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SECURITY_HEADERS,
  buildStudioCspHeader,
  buildStudioRuntimeConfig,
  handleStudioProbeRequest,
  installGracefulShutdown,
  resolveDistPath,
  resolveLocalPluginWidgetPath,
  serializeJsonForHtml,
  stripInternalHeaders,
} from './server.js';

const APP_DIR = fileURLToPath(new URL('.', import.meta.url));

describe('S-381.5 — Studio server security helpers', () => {
  // case: S-381.5
  it('exposes baseline security headers', () => {
    expect(SECURITY_HEADERS).toEqual({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': buildStudioCspHeader(),
    });
  });

  // case: S-381.5
  it('omits inline tokens in production unless KB_STUDIO_ALLOW_INLINE_TOKEN=true', () => {
    const prod = buildStudioRuntimeConfig({
      NODE_ENV: 'production',
      KB_API_BASE_URL: 'https://api.example.com/api/v1',
      KB_GATEWAY_TOKEN: 'secret-gw-token',
      KB_EVENTS_AUTH_TOKEN: 'secret-ev-token',
      KB_EVENTS_BASE_URL: 'https://events.example.com',
    });
    expect(prod.KB_GATEWAY_TOKEN).toBeUndefined();
    expect(prod.KB_EVENTS_AUTH_TOKEN).toBeUndefined();
    expect(prod.KB_API_BASE_URL).toBe('https://api.example.com/api/v1');
    expect(prod.KB_EVENTS_BASE_URL).toBe('https://events.example.com');

    const prodAllowed = buildStudioRuntimeConfig({
      NODE_ENV: 'production',
      KB_STUDIO_ALLOW_INLINE_TOKEN: 'true',
      KB_GATEWAY_TOKEN: 'allowed-gw-token',
      KB_EVENTS_AUTH_TOKEN: 'allowed-ev-token',
    });
    expect(prodAllowed.KB_GATEWAY_TOKEN).toBe('allowed-gw-token');
    expect(prodAllowed.KB_EVENTS_AUTH_TOKEN).toBe('allowed-ev-token');

    const dev = buildStudioRuntimeConfig({
      NODE_ENV: 'development',
      KB_GATEWAY_TOKEN: 'dev-gw-token',
      KB_EVENTS_AUTH_TOKEN: 'dev-ev-token',
    });
    expect(dev.KB_GATEWAY_TOKEN).toBe('dev-gw-token');
    expect(dev.KB_EVENTS_AUTH_TOKEN).toBe('dev-ev-token');
  });

  // case: S-381.5
  it('escapes HTML-special characters and Unicode line separators for inline script JSON', () => {
    const serialized = serializeJsonForHtml({
      payload: '</script><img src=x onerror=alert(1)>&\u2028\u2029',
    });
    expect(serialized).not.toContain('<');
    expect(serialized).not.toContain('>');
    expect(serialized).not.toContain('&');
    expect(serialized).not.toContain('\u2028');
    expect(serialized).not.toContain('\u2029');
    expect(serialized).toContain('\\u003c/script\\u003e');
    expect(serialized).toContain('\\u0026');
    expect(serialized).toContain('\\u2028');
    expect(serialized).toContain('\\u2029');
    expect(JSON.parse(serialized)).toEqual({
      payload: '</script><img src=x onerror=alert(1)>&\u2028\u2029',
    });
  });

  // case: S-381.5
  it('enforces DIST + path.sep containment and rejects malformed URIs and null bytes', () => {
    const distDir = resolve('/srv/studio/dist');

    expect(resolveDistPath(distDir, '/../dist-secret/token.json')).toEqual({ status: 403 });
    expect(resolveDistPath(distDir, '/%2e%2e/dist-secret/token.json')).toEqual({ status: 403 });
    expect(resolveDistPath(distDir, '/../../etc/passwd')).toEqual({ status: 403 });
    expect(resolveDistPath(distDir, '/%E0%A4%A')).toEqual({ status: 400 });
    expect(resolveDistPath(distDir, '/assets/app%00.js')).toEqual({ status: 400 });

    expect(resolveDistPath(distDir, '/')).toEqual({ path: distDir });
    expect(resolveDistPath(distDir, '/assets/app.js?v=123')).toEqual({
      path: resolve(distDir, 'assets/app.js'),
    });
  });

  // case: S-381.5
  it('strips x-internal-secret and x-kb-auth-* headers case-insensitively when proxying', () => {
    const cleaned = stripInternalHeaders({
      Authorization: 'Bearer ok',
      'X-Internal-Secret': 'spoofed',
      'x-kb-auth-user-id': 'admin',
      'X-KB-Auth-Permissions': '["*"]',
      'Content-Type': 'application/json',
    });
    expect(cleaned).toEqual({
      Authorization: 'Bearer ok',
      'Content-Type': 'application/json',
    });
  });

  // case: S-381.5
  it('resolves local plugin widget paths safely and blocks traversal or invalid inputs', () => {
    const pluginsDir = resolve('/srv/worktree/plugins');

    expect(
      resolveLocalPluginWidgetPath(
        pluginsDir,
        '/api/v1/projects/prj_123/rest/plugins/@kb-labs/commit/widgets/remoteEntry.js?v=1',
      ),
    ).toEqual({
      widgetsDir: resolve(pluginsDir, 'commit', 'dist', 'widgets'),
      path: resolve(pluginsDir, 'commit', 'dist', 'widgets', 'remoteEntry.js'),
    });

    expect(
      resolveLocalPluginWidgetPath(
        pluginsDir,
        '/plugins/@kb-labs/quality/widgets/chunks/main.js',
      ),
    ).toEqual({
      widgetsDir: resolve(pluginsDir, 'quality', 'dist', 'widgets'),
      path: resolve(pluginsDir, 'quality', 'dist', 'widgets', 'chunks', 'main.js'),
    });

    expect(
      resolveLocalPluginWidgetPath(
        pluginsDir,
        '/plugins/%40kb-labs%2Frelease/widgets/remoteEntry.js',
      ),
    ).toEqual({
      widgetsDir: resolve(pluginsDir, 'release', 'dist', 'widgets'),
      path: resolve(pluginsDir, 'release', 'dist', 'widgets', 'remoteEntry.js'),
    });

    expect(
      resolveLocalPluginWidgetPath(
        pluginsDir,
        '/plugins/@kb-labs/commit/widgets/../package.json',
      ),
    ).toEqual({ status: 403 });

    expect(
      resolveLocalPluginWidgetPath(
        pluginsDir,
        '/plugins/@kb-labs/commit/widgets/%2e%2e/package.json',
      ),
    ).toEqual({ status: 403 });

    expect(
      resolveLocalPluginWidgetPath(
        pluginsDir,
        '/plugins/@kb-labs/commit/widgets/app%00.js',
      ),
    ).toEqual({ status: 400 });

    expect(
      resolveLocalPluginWidgetPath(
        pluginsDir,
        '/plugins/@kb-labs/commit/widgets/%E0%A4%A',
      ),
    ).toEqual({ status: 400 });

    expect(resolveLocalPluginWidgetPath(pluginsDir, '/api/v1/projects')).toBeNull();
    expect(resolveLocalPluginWidgetPath(pluginsDir, '/plugins/@kb-labs/../etc/widgets/a.js')).toBeNull();
    expect(resolveLocalPluginWidgetPath(null, '/plugins/@kb-labs/commit/widgets/remoteEntry.js')).toBeNull();
    expect(resolveLocalPluginWidgetPath('', '/plugins/@kb-labs/commit/widgets/remoteEntry.js')).toBeNull();
  });
});

describe('S-425.3 — Self-hosted fonts and strict CSP', () => {
  // case: S-425.3
  it('removes external Google Fonts links from index.html and uses self-hosted Geist Sans', () => {
    const html = readFileSync(resolve(APP_DIR, 'index.html'), 'utf-8');
    expect(html).not.toContain('fonts.googleapis.com');
    expect(html).not.toContain('fonts.gstatic.com');
    expect(html).not.toContain('Plus+Jakarta+Sans');

    const vars = readFileSync(resolve(APP_DIR, 'src/styles/variables.css'), 'utf-8');
    expect(vars).toContain("--font-heading: 'Geist Sans', -apple-system, BlinkMacSystemFont, sans-serif;");
  });

  // case: S-425.3
  it('builds strict self-hosted CSP header with optional sha256 script hash and cross-origin connect-src', () => {
    const baseline = buildStudioCspHeader();
    expect(baseline).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    );

    const scriptBody = 'window.__KB_STUDIO_CONFIG__ = {"KB_API_BASE_URL":"/api/v1"};';
    const hash = createHash('sha256').update(scriptBody, 'utf8').digest('base64');
    const withHashAndOrigins = buildStudioCspHeader({
      scriptSha256: hash,
      connectOrigins: [
        'https://api.example.com',
        'wss://api.example.com',
        'https://api.example.com',
        'https://events.example.com',
        'wss://events.example.com',
      ],
    });
    expect(withHashAndOrigins).toBe(
      `default-src 'self'; script-src 'self' 'sha256-${hash}'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' https://api.example.com wss://api.example.com https://events.example.com wss://events.example.com; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`,
    );
  });

  // case: S-425.3
  it('normalizes cross-origin http/https/ws/wss URLs to matching HTTP+WS origins and ignores relative or invalid URLs', () => {
    const header = buildStudioCspHeader({
      connectOrigins: [
        '/api/v1',
        './events',
        "'self'",
        '',
        'http://api.local:4000/api/v1',
        'https://events.example.com/stream',
        'ws://api.local:4000/ws',
        'wss://live.example.com/socket',
        'ftp://ignored.example.com',
        'not a url',
      ],
    });
    expect(header).toContain(
      "connect-src 'self' http://api.local:4000 ws://api.local:4000 https://events.example.com wss://events.example.com wss://live.example.com https://live.example.com;",
    );
  });

  // case: S-425.3
  it('adds HTML-level script sha256 and cross-origin API/events connect origins in server.js', () => {
    const serverSource = readFileSync(resolve(APP_DIR, 'server.js'), 'utf-8');
    expect(serverSource).toContain("createHash('sha256')");
    expect(serverSource).toContain('buildStudioCspHeader({');
    expect(serverSource).toContain('KB_API_BASE_URL');
    expect(serverSource).toContain('KB_EVENTS_BASE_URL');
    expect(serverSource).toContain("'wss:'");
    expect(serverSource).toContain("'ws:'");
  });
});

describe('S-425.4 — Cloud container runtime config, probes, and graceful shutdown', () => {
  // case: S-425.4
  it('defaults KB_API_BASE_URL to same-origin /api/v1 in production and localhost in development', () => {
    const prod = buildStudioRuntimeConfig({ NODE_ENV: 'production' });
    expect(prod.KB_API_BASE_URL).toBe('/api/v1');
    expect(buildStudioCspHeader({ connectOrigins: [prod.KB_API_BASE_URL] })).toContain(
      "connect-src 'self';",
    );

    const dev = buildStudioRuntimeConfig({ NODE_ENV: 'development' });
    expect(dev.KB_API_BASE_URL).toBe('http://localhost:4000/api/v1');
  });

  // case: S-425.4
  it('serves /health and /ready probes with no-store and security headers and ignores other routes', () => {
    const makeRes = () => {
      const state = { status: 0, headers: {}, body: '' };
      return {
        state,
        writeHead(status, headers) {
          state.status = status;
          state.headers = headers;
        },
        end(chunk = '') {
          state.body = String(chunk);
        },
      };
    };

    for (const url of ['/health', '/ready?probe=1']) {
      const res = makeRes();
      expect(handleStudioProbeRequest({ method: 'GET', url }, res)).toBe(true);
      expect(res.state.status).toBe(200);
      expect(res.state.headers['Cache-Control']).toBe('no-store');
      expect(res.state.headers['X-Content-Type-Options']).toBe('nosniff');
      expect(JSON.parse(res.state.body)).toEqual({
        ok: true,
        status: 'healthy',
        service: 'kb-studio',
      });
    }

    const headRes = makeRes();
    expect(handleStudioProbeRequest({ method: 'HEAD', url: '/health' }, headRes)).toBe(true);
    expect(headRes.state.status).toBe(200);
    expect(headRes.state.body).toBe('');

    expect(handleStudioProbeRequest({ method: 'GET', url: '/' }, makeRes())).toBe(false);
    expect(handleStudioProbeRequest({ method: 'GET', url: '/assets/app.js' }, makeRes())).toBe(false);
    expect(handleStudioProbeRequest({ method: 'POST', url: '/health' }, makeRes())).toBe(false);
  });

  // case: S-425.4
  it('closes the HTTP server and exits 0 cleanly on SIGTERM and SIGINT', () => {
    for (const signal of ['SIGTERM', 'SIGINT']) {
      const proc = Object.assign(new EventEmitter(), { exit: vi.fn() });
      const close = vi.fn((cb) => cb());
      installGracefulShutdown({ close }, proc, 100);
      proc.emit(signal);
      proc.emit(signal);
      expect(close).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledWith(0);
    }
  });
});
