import { describe, it, expect, afterEach } from 'vitest';
import {
  PageLoadError,
  loadPageComponent,
  loadPluginModule,
  resolveEntryUrl,
} from '../widget-loader';

describe('PageLoadError', () => {
  it('stores remote name and exposed module', () => {
    const err = new PageLoadError('failed', 'commitPlugin', './CommitOverview');
    expect(err.remoteName).toBe('commitPlugin');
    expect(err.exposedModule).toBe('./CommitOverview');
    expect(err.message).toBe('failed');
    expect(err.name).toBe('PageLoadError');
  });

  it('stores cause error', () => {
    const cause = new Error('network error');
    const err = new PageLoadError('failed', 'p', './M', cause);
    expect(err.cause).toBe(cause);
  });

  it('is instanceof Error', () => {
    const err = new PageLoadError('msg', 'p', './M');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(PageLoadError);
  });
});

describe('S-381.5 — federation remote validation and origin allowlist', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  // case: S-381.5
  it('rejects invalid remoteName and exposedModule in loadPageComponent and loadPluginModule', async () => {
    await expect(loadPageComponent('../bad', './Page')).rejects.toThrow(PageLoadError);
    await expect(loadPageComponent('goodName', 'Page')).rejects.toThrow(PageLoadError);
    await expect(loadPageComponent('goodName', './../Secret')).rejects.toThrow(PageLoadError);
    await expect(loadPluginModule('../bad', './Page', '/plugins/a/remoteEntry.js')).rejects.toThrow(PageLoadError);
    await expect(loadPluginModule('goodName', 'Page', '/plugins/a/remoteEntry.js')).rejects.toThrow(PageLoadError);
    await expect(loadPluginModule('goodName', './a/../b', '/plugins/a/remoteEntry.js')).rejects.toThrow(PageLoadError);
  });

  // case: S-381.5
  it('rejects protocol-relative URLs, non-http(s) schemes, relative paths, and untrusted origins', () => {
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'https://studio.example.com' },
      __KB_STUDIO_CONFIG__: {
        KB_API_BASE_URL: 'https://api.example.com/api/v1',
        KB_ALLOWED_REMOTE_ORIGINS: 'https://cdn.example.com, https://plugins.example.com',
      },
    };

    expect(() => resolveEntryUrl('//evil.example.com/remoteEntry.js')).toThrow();
    expect(() => resolveEntryUrl('javascript:alert(1)')).toThrow();
    expect(() => resolveEntryUrl('data:text/javascript,alert(1)')).toThrow();
    expect(() => resolveEntryUrl('ftp://api.example.com/remoteEntry.js')).toThrow();
    expect(() => resolveEntryUrl('relative/remoteEntry.js')).toThrow();
    expect(() => resolveEntryUrl('https://evil.example.com/remoteEntry.js')).toThrow(
      'Untrusted remoteEntryUrl origin: https://evil.example.com',
    );
  });

  // case: S-381.5
  it('allows root-relative paths, same origin, API origin, and configured allowlist origins', () => {
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'https://studio.example.com' },
      __KB_STUDIO_CONFIG__: {
        KB_API_BASE_URL: 'https://api.example.com/api/v1',
        KB_ALLOWED_REMOTE_ORIGINS: 'https://cdn.example.com, https://plugins.example.com',
      },
    };

    expect(resolveEntryUrl('/plugins/demo/remoteEntry.js?v=1')).toBe(
      'https://api.example.com/plugins/demo/remoteEntry.js?v=1',
    );
    expect(resolveEntryUrl('https://studio.example.com/plugins/demo/remoteEntry.js')).toBe(
      'https://studio.example.com/plugins/demo/remoteEntry.js',
    );
    expect(resolveEntryUrl('https://api.example.com/plugins/demo/remoteEntry.js')).toBe(
      'https://api.example.com/plugins/demo/remoteEntry.js',
    );
    expect(resolveEntryUrl('https://cdn.example.com/plugins/demo/remoteEntry.js')).toBe(
      'https://cdn.example.com/plugins/demo/remoteEntry.js',
    );
  });

  // case: S-381.5
  it('keeps root-relative remoteEntryUrl same-origin when KB_API_BASE_URL is relative', () => {
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:4000' },
      __KB_STUDIO_CONFIG__: {
        KB_API_BASE_URL: '/api/v1',
      },
    };

    const resolved = resolveEntryUrl('/api/v1/projects/p1/plugins/demo/remoteEntry.js?v=1');
    expect(resolved).toBe('/api/v1/projects/p1/plugins/demo/remoteEntry.js?v=1');
    expect(resolved).not.toContain('http://localhost');
    expect(
      resolveEntryUrl('/api/v1/projects/p1/rest/plugins/@kb-labs/agents/widgets/remoteEntry.js?v=1'),
    ).toBe('/api/v1/projects/p1/rest/plugins/@kb-labs/agents/widgets/remoteEntry.js?v=1');

    expect(() => resolveEntryUrl('//evil.com/remoteEntry.js')).toThrow();
    expect(() => resolveEntryUrl('https://evil.com/remoteEntry.js')).toThrow(
      'Untrusted remoteEntryUrl origin: https://evil.com',
    );
    expect(() => resolveEntryUrl('/\\evil.com/remoteEntry.js')).toThrow();
    expect(resolveEntryUrl('http://127.0.0.1:4000/api/v1/projects/p1/plugins/demo/remoteEntry.js')).toBe(
      'http://127.0.0.1:4000/api/v1/projects/p1/plugins/demo/remoteEntry.js',
    );
  });

  // case: S-381.5
  it('preserves cross-origin KB_API_BASE_URL and ignores non-http(s) configured bases', () => {
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:3000' },
      __KB_STUDIO_CONFIG__: {
        KB_API_BASE_URL: 'http://127.0.0.1:4000/api/v1',
      },
    };

    expect(resolveEntryUrl('/api/v1/projects/p1/plugins/demo/remoteEntry.js')).toBe(
      'http://127.0.0.1:4000/api/v1/projects/p1/plugins/demo/remoteEntry.js',
    );

    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:4000' },
      __KB_STUDIO_CONFIG__: {
        KB_API_BASE_URL: 'ftp://evil.com/api/v1',
        KB_ALLOWED_REMOTE_ORIGINS: 'javascript:alert(1), https://cdn.example.com',
      },
    };

    expect(resolveEntryUrl('/api/v1/projects/p1/plugins/demo/remoteEntry.js')).toBe(
      '/api/v1/projects/p1/plugins/demo/remoteEntry.js',
    );
    expect(() => resolveEntryUrl('ftp://evil.com/remoteEntry.js')).toThrow(
      'Unsupported remoteEntryUrl scheme: ftp:',
    );
    expect(resolveEntryUrl('https://cdn.example.com/plugins/demo/remoteEntry.js')).toBe(
      'https://cdn.example.com/plugins/demo/remoteEntry.js',
    );
  });
});
