import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { gatewayApiFetch, loadToken, sessionLoad, credentialsLoad, MockGatewayApiError } = vi.hoisted(() => {
  class MockGatewayApiError extends Error {
    readonly code: string;
    constructor(envelope: { code: string; message: string }) {
      super(envelope.message);
      this.name = 'GatewayApiError';
      this.code = envelope.code;
    }
  }
  return {
    gatewayApiFetch: vi.fn(),
    loadToken: vi.fn(),
    sessionLoad: vi.fn(),
    credentialsLoad: vi.fn(),
    MockGatewayApiError,
  };
});

vi.mock('@kb-labs/sdk/gateway', () => ({
  gatewayApiFetch,
  loadToken,
  GatewayApiError: MockGatewayApiError,
  normalizeGatewayOrigin: (raw: string) => new URL(raw).origin,
  authRequiredForGateway: (origin: string) => new MockGatewayApiError({ code: 'KB_AUTH_REQUIRED', message: `Auth required for ${origin}` }),
  SessionManager: class { load = sessionLoad; },
  CredentialsManager: class { load = credentialsLoad; },
}));
vi.mock('@kb-labs/sdk', () => ({
  useEnv: (key: string) => process.env[key],
  createErrorEnvelope: (code: string, opts: { message: string }) => ({ code, message: opts.message }),
}));

import { registryPatch, registryPost, registryPostMultipart, resolveRegistryHandle } from '../../src/registry-http.js';

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  vi.restoreAllMocks();
  gatewayApiFetch.mockReset();
  loadToken.mockReset();
  sessionLoad.mockReset();
  credentialsLoad.mockReset();
  delete process.env.KB_REGISTRY_URL;
  delete process.env.KB_REGISTRY_TOKEN;
  delete process.env.KB_GATEWAY_URL;
  delete process.env.KB_REGISTRY_AUTHOR_HANDLE;
});

beforeEach(() => {
  process.env.KB_GATEWAY_URL = 'http://127.0.0.1:4000';
  loadToken.mockResolvedValue(undefined);
  sessionLoad.mockResolvedValue(undefined);
  credentialsLoad.mockResolvedValue(undefined);
});

describe('registry HTTP uses origin-scoped fetch and shared gateway client', () => {
  it('fails closed when only KB_GATEWAY_URL is set and sends explicit token JSON requests directly via fetch', async () => {
    await expect(registryPost('/packages/test', { name: 'test' })).rejects.toMatchObject({ code: 'KB_CONFIG_INVALID' });
    expect(gatewayApiFetch).not.toHaveBeenCalled();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok({ ok: true }));
    process.env.KB_REGISTRY_URL = 'https://registry.example.test/api/v1/registry/';
    process.env.KB_REGISTRY_TOKEN = 'tok-123';
    await registryPatch('/packages/test/meta', { version: '1.0.0' });
    expect(gatewayApiFetch).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenLastCalledWith(
      'https://registry.example.test/api/v1/registry/packages/test/meta',
      expect.objectContaining({ method: 'PATCH' }),
    );
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok-123');
  });

  it('sends explicit token multipart publishing directly via fetch with handle header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok({ published: true }));
    process.env.KB_REGISTRY_URL = 'https://registry.example.test';
    process.env.KB_REGISTRY_TOKEN = 'tok-456';
    await registryPostMultipart('/packages/publish', Buffer.from('package'), { meta: '{}' }, 'author');
    expect(gatewayApiFetch).not.toHaveBeenCalled();
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://registry.example.test/api/v1/registry/packages/publish');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    expect(new Headers(init.headers).get('X-Author-Handle')).toBe('author');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok-456');
  });

  it('uses gatewayApiFetch when authenticating via an existing origin session credential', async () => {
    process.env.KB_REGISTRY_URL = 'https://registry.example.test';
    sessionLoad.mockResolvedValue({ accessToken: 'sess-a', refreshToken: 'ref-a', expiresAt: Date.now() + 60_000 });
    gatewayApiFetch.mockResolvedValue(ok({ ok: true }));
    await registryPost('/packages/check', { ping: true });
    expect(gatewayApiFetch).toHaveBeenCalledWith(
      'https://registry.example.test/api/v1/registry/packages/check',
      expect.objectContaining({ method: 'POST' }),
      { gatewayUrl: 'https://registry.example.test' },
    );
  });

  it('resolves the configured author handle and gives the exact setup instructions when missing', async () => {
    process.env.KB_REGISTRY_AUTHOR_HANDLE = 'configured';
    await expect(resolveRegistryHandle()).resolves.toBe('configured');
    expect(gatewayApiFetch).not.toHaveBeenCalled();
    delete process.env.KB_REGISTRY_AUTHOR_HANDLE;
    await expect(resolveRegistryHandle()).rejects.toThrow('kb hub auth login --registry <url> --handle <handle>');
    expect(gatewayApiFetch).not.toHaveBeenCalled();
  });
});
