import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { noopUI, noopTraceContext } from '@kb-labs/plugin-contracts';
import type { PluginContextV3 } from '@kb-labs/plugin-contracts';
import { GatewayApiError } from '@kb-labs/sdk/gateway';

const gatewayApiFetch = vi.hoisted(() => vi.fn());
const resolveActiveGateway = vi.hoisted(() => vi.fn());
vi.mock('@kb-labs/sdk/gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk/gateway')>()),
  gatewayApiFetch,
}));
vi.mock('@kb-labs/cli-runtime/gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/cli-runtime/gateway')>()),
  resolveActiveGateway,
}));

import { authTokens } from '../commands/system/auth/auth-tokens.js';

function makeContext(output: string[], errors: string[], json: unknown[]): PluginContextV3 {
  return {
    host: 'cli', requestId: 'test', pluginId: '@kb-labs/system', pluginVersion: '1.0.0', cwd: process.cwd(),
    ui: { ...noopUI, write: (value: string) => output.push(value), error: (value: string) => errors.push(value), json: (value: unknown) => json.push(value) },
    platform: {}, runtime: { fs: {}, fetch: vi.fn(), env: vi.fn() }, api: {},
    hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} }, trace: noopTraceContext,
  } as unknown as PluginContextV3;
}

beforeEach(() => {
  gatewayApiFetch.mockReset();
  resolveActiveGateway.mockReset().mockResolvedValue({ gatewayUrl: 'http://gateway-root-b.test', platformRoot: '/platform-root' });
});

describe('kb auth tokens', () => {
  it('lists tokens through the shared gateway client', async () => {
    const output: string[] = [];
    gatewayApiFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { tokens: [{ tokenId: 'tok-1', name: 'CI', issuedAt: 1, expiresAt: 2 }] } }), { status: 200 }));
    const code = await authTokens.run(makeContext(output, [], []), [], {});
    expect(code).toBe(0);
    expect(resolveActiveGateway).toHaveBeenCalledWith({ cwd: process.cwd(), env: process.env });
    expect(gatewayApiFetch).toHaveBeenCalledWith('http://gateway-root-b.test/auth/tokens', expect.objectContaining({ method: 'GET' }), { gatewayUrl: 'http://gateway-root-b.test', platformRoot: '/platform-root' });
    expect(output.join('')).toContain('tok-1');
  });

  // case: S-216.6
  it('targets --gateway-url directly without calling resolveActiveGateway', async () => {
    const output: string[] = [];
    gatewayApiFetch.mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: { token: 'kb_tok_secret', tokenRecord: { tokenId: 'tok-2', name: 'Hub CI', issuedAt: 10 } },
    }), { status: 200 }));

    const code = await authTokens.run(makeContext(output, [], []), [], {
      'gateway-url': 'https://registry-b.example.test/api/v1/registry',
      name: 'Hub CI',
    });

    expect(code).toBe(0);
    expect(resolveActiveGateway).not.toHaveBeenCalled();
    expect(gatewayApiFetch).toHaveBeenCalledWith(
      'https://registry-b.example.test/auth/tokens',
      expect.objectContaining({ method: 'POST' }),
      { gatewayUrl: 'https://registry-b.example.test' },
    );
    expect(output.join('')).toContain('kb_tok_secret');
  });

  // case: S-103.6
  it('surfaces KB_AUTH_FORBIDDEN with its hint when called with an API token', async () => {
    const errors: string[] = [];
    const forbidden = createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission: 'human user session' },
      cause: 'API tokens cannot manage account tokens, sessions, or passwords.',
      hint: 'Sign in with a human user session (Studio browser login or `kb auth login`) to manage API tokens, sessions, or passwords.',
    });
    gatewayApiFetch.mockRejectedValueOnce(new GatewayApiError(forbidden));

    const code = await authTokens.run(makeContext([], errors, []), [], {});

    expect(code).toBe(1);
    const rendered = errors.join(' ');
    expect(rendered).toContain('KB_AUTH_FORBIDDEN');
    expect(rendered).toMatch(/human user session/i);
  });

});
