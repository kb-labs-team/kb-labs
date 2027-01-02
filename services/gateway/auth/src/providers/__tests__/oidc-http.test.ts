import { describe, expect, it } from 'vitest';
import {
  assertSafeOutboundUrl,
  isBlockedOutboundHostname,
  isBlockedOutboundIp,
  readBoundedJson,
  validateCaCertPem,
} from '../oidc-http.js';

describe('oidc-http SSRF, CA validation, and bounded response guards', () => {
  it('blocks cloud metadata, link-local, unspecified, and mapped IPv6 targets while allowing RFC 1918 and loopback', () => {
    expect(isBlockedOutboundIp('169.254.169.254')).toBe(true);
    expect(isBlockedOutboundIp('::ffff:169.254.169.254')).toBe(true);
    expect(isBlockedOutboundIp('fe80::1')).toBe(true);
    expect(isBlockedOutboundIp('fd00:ec2::254')).toBe(true);
    expect(isBlockedOutboundIp('0.0.0.0')).toBe(true);
    expect(isBlockedOutboundHostname('metadata.google.internal.')).toBe(true);

    expect(isBlockedOutboundIp('127.0.0.1')).toBe(false);
    expect(isBlockedOutboundIp('10.20.30.40')).toBe(false);
    expect(isBlockedOutboundIp('::1')).toBe(false);

    expect(() => assertSafeOutboundUrl('http://idp.acme.test/.well-known/openid-configuration')).toThrow();
    expect(
      assertSafeOutboundUrl('http://keycloak.internal:8080/realms/acme', { allowHttp: true }).hostname,
    ).toBe('keycloak.internal');
    expect(() => assertSafeOutboundUrl('https://169.254.169.254/latest/meta-data')).toThrow();
  });

  it('rejects malformed or empty CA PEM bundles and enforces response byte bounds', async () => {
    expect(() => validateCaCertPem('   ')).toThrow();
    expect(() => validateCaCertPem('-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----')).toThrow();

    const okRes = new Response(JSON.stringify({ issuer: 'https://idp.acme.test' }), { status: 200 });
    await expect(readBoundedJson(okRes, 1024)).resolves.toEqual({ issuer: 'https://idp.acme.test' });

    const oversizedRes = new Response(JSON.stringify({ pad: 'x'.repeat(256) }), { status: 200 });
    await expect(readBoundedJson(oversizedRes, 32)).rejects.toThrow(/exceeded maximum allowed size/);
  });
});
