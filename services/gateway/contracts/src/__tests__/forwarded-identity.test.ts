import { describe, expect, it } from 'vitest';
import {
  forwardedIdentityHeaders,
  readForwardedIdentity,
  stripForwardedIdentityHeaders,
} from '../forwarded-identity.js';
import { AuthContextSchema } from '../auth.js';

const secret = 'test-internal-secret';
const auth = {
  type: 'user' as const,
  userId: 'user-7',
  tokenId: 'token-9',
  namespaceId: 'tenant-4',
  tier: 'pro' as const,
  permissions: ['projects:read', 'users:write'],
};

describe('forwarded gateway identity codec', () => {
  it('round trips gateway-resolved identity and permissions', () => {
    const headers = forwardedIdentityHeaders(auth, secret);
    expect(readForwardedIdentity(headers, secret)).toEqual({ kind: 'identity', auth });
  });

  it('recognizes a valid internal service request without identity', () => {
    expect(readForwardedIdentity(forwardedIdentityHeaders(undefined, secret), secret))
      .toEqual({ kind: 'service' });
  });

  it('rejects a tampered or missing secret', () => {
    const headers = forwardedIdentityHeaders(auth, secret);
    expect(readForwardedIdentity(headers, 'different-secret')).toEqual({ kind: 'rejected' });
    expect(readForwardedIdentity(headers, undefined)).toEqual({ kind: 'rejected' });
    expect(readForwardedIdentity({ ...headers, 'x-internal-secret': 'wrong' }, secret))
      .toEqual({ kind: 'rejected' });
  });

  it('rejects partial identity headers and non-array permissions', () => {
    expect(readForwardedIdentity({
      'x-internal-secret': secret,
      'x-kb-auth-user-id': auth.userId,
    }, secret)).toEqual({ kind: 'rejected' });
    expect(readForwardedIdentity({
      ...forwardedIdentityHeaders(auth, secret),
      'x-kb-auth-permissions': '{"permission":"users:write"}',
    }, secret)).toEqual({ kind: 'rejected' });
  });

  it('round trips the API token identifier as part of the forwarded identity', () => {
    const headers = forwardedIdentityHeaders(auth, secret);
    expect(headers['x-kb-auth-token-id']).toBe('token-9');
    expect(readForwardedIdentity(headers, secret)).toEqual({ kind: 'identity', auth });
  });

  it('strips client-supplied secret and identity headers including case-insensitive x-kb-auth-* variants', () => {
    const headers: Record<string, unknown> = {
      ...forwardedIdentityHeaders(auth, secret),
      'X-KB-Auth-Permissions': '["*"]',
      'X-Internal-Secret': 'spoofed',
      authorization: 'Bearer user-token',
    };
    stripForwardedIdentityHeaders(headers);
    expect(headers).toEqual({ authorization: 'Bearer user-token' });
  });

  it('forwards and strips the verified browser session source', () => {
    const browser = { ...auth, source: 'browser-session' as const };
    const headers = forwardedIdentityHeaders(browser, secret);
    expect(readForwardedIdentity(headers, secret)).toEqual({ kind: 'identity', auth: browser });
    expect(readForwardedIdentity(headers, 'wrong')).toEqual({ kind: 'rejected' });
    stripForwardedIdentityHeaders(headers);
    expect(headers).toEqual({});
  });

  // case: S-400.4
  // case: S-401.6
  // case: S-403.7
  it('round trips ADR-0063 assurance, policyRevision, authorityValidUntil, PAT constraints, and new sources', () => {
    for (const source of [
      'cli-session',
      'proxy-session',
      'recovery-session',
      'automation',
    ] as const) {
      expect(AuthContextSchema.parse({ ...auth, source }).source).toBe(source);
    }

    const enriched = {
      ...auth,
      source: 'api-token' as const,
      assurance: 'none' as const,
      projectId: 'project-open-a',
      policyRevision: 12,
      authorityValidUntil: 1_900_000_000_000,
      patAllowedProjectIds: ['project-open-a'],
      patAllowedPermissions: ['workflows:read'],
      automationId: 'auto_nightly',
    };

    const headers = forwardedIdentityHeaders(enriched, secret);
    expect(headers['x-kb-auth-assurance']).toBe('none');
    expect(headers['x-kb-auth-policy-revision']).toBe('12');
    expect(headers['x-kb-auth-valid-until']).toBe('1900000000000');
    expect(headers['x-kb-auth-pat-projects']).toBe('["project-open-a"]');
    expect(headers['x-kb-auth-pat-permissions']).toBe('["workflows:read"]');
    expect(headers['x-kb-auth-automation-id']).toBe('auto_nightly');

    expect(readForwardedIdentity(headers, secret)).toEqual({
      kind: 'identity',
      auth: enriched,
    });

    // Empty PAT constraint arrays (`[]` = zero authority) must survive round-trip distinct from `undefined`
    const zeroPat = {
      ...auth,
      source: 'api-token' as const,
      policyRevision: 0,
      patAllowedProjectIds: [],
      patAllowedPermissions: [],
    };
    expect(readForwardedIdentity(forwardedIdentityHeaders(zeroPat, secret), secret)).toEqual({
      kind: 'identity',
      auth: zeroPat,
    });

    // Malformed numeric or JSON headers fail closed (`rejected`)
    expect(
      readForwardedIdentity({ ...headers, 'x-kb-auth-policy-revision': '-1' }, secret),
    ).toEqual({ kind: 'rejected' });
    expect(
      readForwardedIdentity({ ...headers, 'x-kb-auth-policy-revision': 'abc' }, secret),
    ).toEqual({ kind: 'rejected' });
    expect(
      readForwardedIdentity({ ...headers, 'x-kb-auth-valid-until': '' }, secret),
    ).toEqual({ kind: 'rejected' });
    expect(
      readForwardedIdentity({ ...headers, 'x-kb-auth-pat-projects': '{not-an-array}' }, secret),
    ).toEqual({ kind: 'rejected' });

    const mutableHeaders: Record<string, unknown> = { ...headers };
    stripForwardedIdentityHeaders(mutableHeaders);
    expect(mutableHeaders).toEqual({});
  });
});
