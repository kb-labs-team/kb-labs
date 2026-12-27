import type { FastifyReply } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireMarketplaceTrustIdentity } from './auth-guard.js';

const INTERNAL_SECRET = ['marketplace', 'trust', 'test', 'secret'].join('-');

function makeReplyStub() {
  let statusCode = 200;
  let body: unknown;
  const reply = {
    code(code: number) {
      statusCode = code;
      return reply;
    },
    send(payload: unknown) {
      body = payload;
      return reply;
    },
  } as unknown as FastifyReply;
  return {
    reply,
    getStatusCode: () => statusCode,
    getBody: () => body,
  };
}

describe('requireMarketplaceTrustIdentity attribution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns local-admin only in unauthenticated non-secured local mode', () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_SECURED_MODE', '');
    vi.stubEnv('KB_TOPOLOGY', '');
    const stub = makeReplyStub();
    expect(requireMarketplaceTrustIdentity({}, stub.reply)).toEqual({
      ok: true,
      grantedBy: 'local-admin',
    });
  });

  it('attributes PAT callers to pat:<tokenId>:<userId> and never local-admin', () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const stub = makeReplyStub();
    const headers = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: 'usr-trust-owner',
        tokenId: 'pat-trust-1',
        source: 'api-token',
        namespaceId: 'tenant-1',
        tier: 'pro',
        permissions: [PERMISSIONS.MARKETPLACE_TRUST],
      },
      INTERNAL_SECRET,
    );
    expect(requireMarketplaceTrustIdentity(headers, stub.reply)).toEqual({
      ok: true,
      grantedBy: 'pat:pat-trust-1:usr-trust-owner',
    });
  });

  it('attributes secured machine local-admin callers as machine:local-admin instead of local-admin', () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const stub = makeReplyStub();
    const headers = forwardedIdentityHeaders(
      {
        type: 'machine',
        userId: 'local-admin',
        namespaceId: 'local',
        tier: 'enterprise',
        permissions: [PERMISSIONS.MARKETPLACE_TRUST],
      },
      INTERNAL_SECRET,
    );
    expect(requireMarketplaceTrustIdentity(headers, stub.reply)).toEqual({
      ok: true,
      grantedBy: 'machine:local-admin',
    });
  });

  it('fails closed with 401 when authenticated caller identifier is empty', () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const stub = makeReplyStub();
    const headers = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: '   ',
        namespaceId: 'tenant-1',
        tier: 'pro',
        permissions: [PERMISSIONS.MARKETPLACE_TRUST],
      },
      INTERNAL_SECRET,
    );
    expect(requireMarketplaceTrustIdentity(headers, stub.reply)).toEqual({ ok: false });
    expect(stub.getStatusCode()).toBe(401);
  });
});
