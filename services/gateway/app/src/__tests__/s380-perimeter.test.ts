import { describe, it, expect } from 'vitest';
import { isPlatformPublicRoute } from '../auth/middleware.js';
import { resolveTrustProxy } from '../server.js';

describe('S-380.1 / S-402.9 — widget public route allowance restricted to local GET/HEAD and authenticated in secured mode', () => {
  // case: S-380.1
  it('allows GET and HEAD for widget assets in local mode and requires auth in secured mode', () => {
    expect(isPlatformPublicRoute('GET', '/plugins/foo/widgets/bar.js', { authEnabled: false })).toBe(true);
    expect(isPlatformPublicRoute('HEAD', '/plugins/foo/widgets/bar.js', { authEnabled: false })).toBe(true);
    // S-402.9: secured mode requires authentication on all plugin widget assets
    expect(isPlatformPublicRoute('GET', '/plugins/foo/widgets/bar.js')).toBe(false);
    expect(isPlatformPublicRoute('HEAD', '/plugins/foo/widgets/bar.js')).toBe(false);
  });

  // case: S-380.1
  it('rejects non-read methods on widget asset paths even in local mode', () => {
    expect(isPlatformPublicRoute('POST', '/plugins/foo/widgets/bar.js', { authEnabled: false })).toBe(false);
    expect(isPlatformPublicRoute('PUT', '/plugins/foo/widgets/bar.js', { authEnabled: false })).toBe(false);
    expect(isPlatformPublicRoute('DELETE', '/plugins/foo/widgets/bar.js', { authEnabled: false })).toBe(false);
    expect(isPlatformPublicRoute('PATCH', '/plugins/foo/widgets/bar.js', { authEnabled: false })).toBe(false);
  });
});

describe('S-380.3 — Gateway trustProxy defaults to loopback', () => {
  // case: S-380.3
  it('defaults to loopback when GATEWAY_TRUST_PROXY is unset or empty', () => {
    expect(resolveTrustProxy(undefined)).toBe('loopback');
    expect(resolveTrustProxy('')).toBe('loopback');
    expect(resolveTrustProxy('   ')).toBe('loopback');
  });

  // case: S-380.3
  it('supports explicit boolean and CIDR list overrides', () => {
    expect(resolveTrustProxy('true')).toBe(true);
    expect(resolveTrustProxy('false')).toBe(false);
    expect(resolveTrustProxy('127.0.0.1,10.0.0.0/8')).toEqual(['127.0.0.1', '10.0.0.0/8']);
    expect(resolveTrustProxy('loopback')).toBe('loopback');
  });
});
