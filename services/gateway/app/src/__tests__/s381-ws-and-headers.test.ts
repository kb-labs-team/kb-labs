import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { IServiceTransport } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { AuthService, signUserAccessToken, type JwtConfig } from '@kb-labs/gateway-auth';
import { GatewayConfigSchema, readForwardedIdentity } from '@kb-labs/gateway-contracts';
import { attachGatewayWs, forwardWsHeaders } from '../ws/gateway-ws.js';
import { createServer } from '../server.js';

const makeCache = () => new InMemoryCache();

const noopLogger = new NoOpLogger();

const stubTransport: IServiceTransport = mockServiceTransport({
  call: async () => ({ ok: true, statusCode: 200, payload: null }),
  stream: async () => { throw new Error('not used'); },
});

const jwtConfig: JwtConfig = { secret: 's381-test-secret-at-least-32-chars!' };
const internalSecret = 's381-internal-secret-value';

function makeMockSocket() {
  let ended = '';
  const socket = {
    destroyed: false,
    remoteAddress: '203.0.113.10',
    localPort: 443,
    end: vi.fn((chunk?: string) => {
      if (chunk) { ended += chunk; }
      socket.destroyed = true;
    }),
    getResponse: () => ended,
  };
  return socket as unknown as Duplex & { end: ReturnType<typeof vi.fn>; getResponse: () => string; destroyed: boolean };
}

function makeUpgradeReq(url: string, headers: Record<string, string>): IncomingMessage {
  return {
    url,
    headers: { ...headers },
    socket: { remoteAddress: '203.0.113.10', localPort: 443 },
  } as unknown as IncomingMessage;
}

function waitForCall(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 25); });
}

describe('S-381.4 — Gateway WS upgrade hardening', () => {
  // case: S-381.4
  it('forwardWsHeaders never forwards x-internal-secret or x-kb-auth-* headers', () => {
    const req = makeUpgradeReq('/api/v1/ws', {
      authorization: 'Bearer tok',
      cookie: 'kb_access=abc',
      'x-request-id': 'req-1',
      'x-trace-id': 'tr-1',
      'sec-websocket-protocol': 'v1',
      'x-internal-secret': 'spoofed',
      'x-kb-auth-user-id': 'admin',
      'x-kb-auth-permissions': '["*"]',
    });
    const forwarded = forwardWsHeaders(req);
    expect(forwarded).toEqual({
      authorization: 'Bearer tok',
      cookie: 'kb_access=abc',
      'x-request-id': 'req-1',
      'x-trace-id': 'tr-1',
      'sec-websocket-protocol': 'v1',
    });
    expect(forwarded['x-internal-secret']).toBeUndefined();
    expect(forwarded['x-kb-auth-user-id']).toBeUndefined();
    expect(forwarded['x-kb-auth-permissions']).toBeUndefined();
  });

  // case: S-381.4
  it('strips spoofed internal identity headers on every upgrade in local mode', () => {
    const server = new EventEmitter() as unknown as Server;
    const upstreamListener = vi.fn();
    server.on('upgrade', upstreamListener);

    attachGatewayWs(server, makeCache(), jwtConfig, noopLogger, undefined, [], undefined, { authEnabled: false });

    const req = makeUpgradeReq('/api/v1/stream', {
      'x-internal-secret': 'spoofed-secret',
      'x-kb-auth-type': 'machine',
      'x-kb-auth-user-id': 'spoofed-admin',
      'x-kb-auth-namespace-id': 'root',
      'x-kb-auth-tier': 'enterprise',
      'x-kb-auth-permissions': '["*"]',
    });
    const socket = makeMockSocket();
    server.emit('upgrade', req, socket, Buffer.alloc(0));

    expect(upstreamListener).toHaveBeenCalledOnce();
    expect(req.headers['x-internal-secret']).toBeUndefined();
    expect(req.headers['x-kb-auth-type']).toBeUndefined();
    expect(req.headers['x-kb-auth-user-id']).toBeUndefined();
    expect(req.headers['x-kb-auth-namespace-id']).toBeUndefined();
    expect(req.headers['x-kb-auth-tier']).toBeUndefined();
    expect(req.headers['x-kb-auth-permissions']).toBeUndefined();
  });

  // case: S-381.4
  it('rejects untrusted browser Origin with 403 in secured mode', async () => {
    const server = new EventEmitter() as unknown as Server;
    const upstreamListener = vi.fn();
    server.on('upgrade', upstreamListener);

    attachGatewayWs(server, makeCache(), jwtConfig, noopLogger, undefined, [], undefined, {
      authEnabled: true,
      publicUrl: 'https://gw.example.com',
      internalSecret,
    });

    const req = makeUpgradeReq('/api/v1/stream', {
      origin: 'https://evil.example.com',
      host: 'gw.example.com',
      'x-internal-secret': 'spoofed',
      'x-kb-auth-user-id': 'spoofed',
    });
    const socket = makeMockSocket();
    server.emit('upgrade', req, socket, Buffer.alloc(0));
    await waitForCall();

    expect(upstreamListener).not.toHaveBeenCalled();
    expect(socket.getResponse()).toContain('HTTP/1.1 403 Forbidden');
    expect(req.headers['x-internal-secret']).toBeUndefined();
    expect(req.headers['x-kb-auth-user-id']).toBeUndefined();
  });

  // case: S-381.4
  it('rejects unauthenticated non-public WS relay with 401 in secured mode', async () => {
    const server = new EventEmitter() as unknown as Server;
    const upstreamListener = vi.fn();
    server.on('upgrade', upstreamListener);

    attachGatewayWs(server, makeCache(), jwtConfig, noopLogger, undefined, [], undefined, {
      authEnabled: true,
      publicUrl: 'https://gw.example.com',
      internalSecret,
    });

    const req = makeUpgradeReq('/api/v1/stream', { host: 'gw.example.com' });
    const socket = makeMockSocket();
    server.emit('upgrade', req, socket, Buffer.alloc(0));
    await waitForCall();

    expect(upstreamListener).not.toHaveBeenCalled();
    expect(socket.getResponse()).toContain('HTTP/1.1 401 Unauthorized');
  });

  // case: S-381.4
  it('rejects kbl_host_ bearer tokens and invalid kb_access cookies with 401 in secured mode', async () => {
    const server = new EventEmitter() as unknown as Server;
    const upstreamListener = vi.fn();
    server.on('upgrade', upstreamListener);

    attachGatewayWs(server, makeCache(), jwtConfig, noopLogger, undefined, [], undefined, {
      authEnabled: true,
      publicUrl: 'https://gw.example.com',
      internalSecret,
    });

    const hostReq = makeUpgradeReq('/api/v1/stream', {
      host: 'gw.example.com',
      authorization: 'Bearer kbl_host_secret123',
    });
    const hostSocket = makeMockSocket();
    server.emit('upgrade', hostReq, hostSocket, Buffer.alloc(0));

    const badCookieReq = makeUpgradeReq('/api/v1/stream', {
      origin: 'https://gw.example.com',
      host: 'gw.example.com',
      cookie: 'kb_access=not-a-valid-jwt',
    });
    const badCookieSocket = makeMockSocket();
    server.emit('upgrade', badCookieReq, badCookieSocket, Buffer.alloc(0));

    await waitForCall();

    expect(upstreamListener).not.toHaveBeenCalled();
    expect(hostSocket.getResponse()).toContain('HTTP/1.1 403 Forbidden');
    expect(badCookieSocket.getResponse()).toContain('HTTP/1.1 401 Unauthorized');
  });

  // case: S-381.4
  it('forwards verified machine JWT identity headers on trusted WS relay in secured mode', async () => {
    const cache = makeCache();
    const authService = new AuthService(cache, jwtConfig);
    const reg = await authService.register({ name: 'ws-test', capabilities: [] });
    const tokens = await authService.issueTokens(reg.clientId, reg.clientSecret);
    expect(tokens).not.toBeNull();

    const server = new EventEmitter() as unknown as Server;
    const upstreamListener = vi.fn();
    server.on('upgrade', upstreamListener);

    attachGatewayWs(server, cache, jwtConfig, noopLogger, undefined, [], undefined, {
      authEnabled: true,
      publicUrl: 'https://gw.example.com',
      internalSecret,
    });

    const req = makeUpgradeReq('/api/v1/stream', {
      host: 'gw.example.com',
      authorization: `Bearer ${tokens!.accessToken}`,
      'x-internal-secret': 'spoofed',
      'x-kb-auth-user-id': 'spoofed',
    });
    const socket = makeMockSocket();
    server.emit('upgrade', req, socket, Buffer.alloc(0));
    await waitForCall();

    expect(upstreamListener).toHaveBeenCalledOnce();
    const identity = readForwardedIdentity(req.headers, internalSecret);
    expect(identity.kind).toBe('identity');
    if (identity.kind === 'identity') {
      expect(identity.auth.type).toBe('machine');
      expect(identity.auth.userId).toBe(reg.hostId);
      expect(identity.auth.namespaceId).toBe(reg.namespaceId);
    }
  });

  // case: S-381.4
  it('forwards verified user identity from kb_access cookie on trusted-origin WS relay in secured mode', async () => {
    const signed = await signUserAccessToken(
      { userId: 'user-42', tenantId: 'tenant-a', familyId: 'fam-1', ttlSec: 300 },
      jwtConfig,
    );

    const server = new EventEmitter() as unknown as Server;
    const upstreamListener = vi.fn();
    server.on('upgrade', upstreamListener);

    attachGatewayWs(server, makeCache(), jwtConfig, noopLogger, undefined, [], undefined, {
      authEnabled: true,
      publicUrl: 'https://gw.example.com',
      internalSecret,
      userAuth: {
        users: { getById: vi.fn(async () => ({ userId: 'user-42', email: 'u@tenant-a.test', tenantId: 'tenant-a', status: 'active' as const, createdAt: 0, updatedAt: 0 })) },
        sessions: { hasActiveFamily: vi.fn(async () => true) },
        pdp: { enumeratePermissions: vi.fn(async () => ['projects:read']) },
        tenantResolver: { resolve: vi.fn(() => 'tenant-a') },
      },
    });

    const req = makeUpgradeReq('/api/v1/stream', {
      origin: 'https://gw.example.com',
      host: 'gw.example.com',
      cookie: `other=1; kb_access=${encodeURIComponent(signed.token)}`,
      'x-kb-auth-permissions': '["*"]',
    });
    const socket = makeMockSocket();
    server.emit('upgrade', req, socket, Buffer.alloc(0));
    await waitForCall();

    expect(upstreamListener).toHaveBeenCalledOnce();
    const identity = readForwardedIdentity(req.headers, internalSecret);
    expect(identity.kind).toBe('identity');
    if (identity.kind === 'identity') {
      expect(identity.auth).toMatchObject({
        type: 'user',
        userId: 'user-42',
        namespaceId: 'tenant-a',
        tier: 'free',
        permissions: ['projects:read'],
      });
    }
  });

  // case: S-381.4
  it('rejects cookie WS upgrades missing Origin (403) and revoked session families (401)', async () => {
    const signed = await signUserAccessToken(
      { userId: 'user-42', tenantId: 'tenant-a', familyId: 'fam-revoked', ttlSec: 300 },
      jwtConfig,
    );

    const server = new EventEmitter() as unknown as Server;
    const upstreamListener = vi.fn();
    server.on('upgrade', upstreamListener);

    attachGatewayWs(server, makeCache(), jwtConfig, noopLogger, undefined, [], undefined, {
      authEnabled: true,
      publicUrl: 'https://gw.example.com',
      internalSecret,
      userAuth: {
        users: { getById: vi.fn(async () => ({ userId: 'user-42', email: 'u@tenant-a.test', tenantId: 'tenant-a', status: 'active' as const, createdAt: 0, updatedAt: 0 })) },
        sessions: { hasActiveFamily: vi.fn(async () => false) },
        pdp: { enumeratePermissions: vi.fn(async () => ['projects:read']) },
        tenantResolver: { resolve: vi.fn(() => 'tenant-a') },
      },
    });

    const missingOriginReq = makeUpgradeReq('/api/v1/stream', {
      host: 'gw.example.com',
      cookie: `kb_access=${encodeURIComponent(signed.token)}`,
    });
    const missingOriginSocket = makeMockSocket();
    server.emit('upgrade', missingOriginReq, missingOriginSocket, Buffer.alloc(0));

    const revokedReq = makeUpgradeReq('/api/v1/stream', {
      origin: 'https://gw.example.com',
      host: 'gw.example.com',
      cookie: `kb_access=${encodeURIComponent(signed.token)}`,
    });
    const revokedSocket = makeMockSocket();
    server.emit('upgrade', revokedReq, revokedSocket, Buffer.alloc(0));

    await waitForCall();
    expect(upstreamListener).not.toHaveBeenCalled();
    expect(missingOriginSocket.getResponse()).toContain('HTTP/1.1 403 Forbidden');
    expect(revokedSocket.getResponse()).toContain('HTTP/1.1 401 Unauthorized');
  });

  // audit: F-GW-05 — pre-101 upgrade auth on /clients/connect in secured mode
  it('rejects unauthenticated, invalid, and forbidden-source /clients/connect upgrades before HTTP 101 in secured mode', async () => {
    const server = new EventEmitter() as unknown as Server;
    attachGatewayWs(server, makeCache(), jwtConfig, noopLogger, undefined, [], undefined, {
      authEnabled: true,
      publicUrl: 'https://gw.example.com',
      internalSecret,
    });

    const missingSocket = makeMockSocket();
    server.emit('upgrade', makeUpgradeReq('/clients/connect', {}), missingSocket, Buffer.alloc(0));

    const invalidSocket = makeMockSocket();
    server.emit(
      'upgrade',
      makeUpgradeReq('/clients/connect', { authorization: 'Bearer invalid-token' }),
      invalidSocket,
      Buffer.alloc(0),
    );

    const syntheticHostToken = ['kbl', 'host', 'fixture', 'tok'].join('_');
    const hostTokenSocket = makeMockSocket();
    server.emit(
      'upgrade',
      makeUpgradeReq('/clients/connect', { authorization: `Bearer ${syntheticHostToken}` }),
      hostTokenSocket,
      Buffer.alloc(0),
    );

    const badOriginSocket = makeMockSocket();
    server.emit(
      'upgrade',
      makeUpgradeReq('/clients/connect', { origin: 'https://evil.example.com' }),
      badOriginSocket,
      Buffer.alloc(0),
    );

    await waitForCall();
    expect(missingSocket.getResponse()).toContain('HTTP/1.1 401 Unauthorized');
    expect(missingSocket.getResponse()).not.toContain('101 Switching Protocols');
    expect(invalidSocket.getResponse()).toContain('HTTP/1.1 401 Unauthorized');
    expect(invalidSocket.getResponse()).not.toContain('101 Switching Protocols');
    expect(hostTokenSocket.getResponse()).toContain('HTTP/1.1 403 Forbidden');
    expect(hostTokenSocket.getResponse()).not.toContain('101 Switching Protocols');
    expect(badOriginSocket.getResponse()).toContain('HTTP/1.1 403 Forbidden');
    expect(badOriginSocket.getResponse()).not.toContain('101 Switching Protocols');
  });
});

describe('S-381.4 — Gateway baseline HTTP security headers', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createServer(
      GatewayConfigSchema.parse({ port: 4098, upstreams: {}, staticTokens: {} }),
      makeCache(),
      noopLogger,
      jwtConfig,
      undefined,
      stubTransport,
    );
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  // case: S-381.4
  it('sets X-Content-Type-Options, X-Frame-Options, and Referrer-Policy on HTTP responses', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  });
});
