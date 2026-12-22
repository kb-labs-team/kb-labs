import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import {
  SECURITY_HEADERS,
  buildStudioRuntimeConfig,
  resolveDistPath,
  resolveLocalPluginWidgetPath,
  serializeJsonForHtml,
  stripInternalHeaders,
} from './server.js';

describe('S-381.5 — Studio server security helpers', () => {
  // case: S-381.5
  it('exposes baseline security headers', () => {
    expect(SECURITY_HEADERS).toEqual({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': "object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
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
