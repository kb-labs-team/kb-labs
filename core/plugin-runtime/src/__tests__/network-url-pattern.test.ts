import { describe, it, expect, afterEach, vi } from 'vitest';
import { PermissionError } from '@kb-labs/plugin-contracts';
import {
  HTTP_FETCH_PROTOCOLS,
  WEBSOCKET_PROTOCOLS,
  matchesNetworkUrlPattern,
} from '../runtime/network-url-pattern.js';
import { createFetchShim } from '../runtime/fetch-shim.js';

describe('matchesNetworkUrlPattern', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // case: S-384.6
  it('matches legitimate HTTP, hostname, wildcard subdomain, and WebSocket patterns', () => {
    expect(matchesNetworkUrlPattern('https://api.github.com/repos', '*', HTTP_FETCH_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('https://api.github.com/repos', '**', HTTP_FETCH_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('https://api.github.com/repos', 'https://api.github.com/*', HTTP_FETCH_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('https://example.com/v1/health', 'https://example.com', HTTP_FETCH_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('https://api.github.com/repos', 'https://*.github.com/*', HTTP_FETCH_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('https://api.clickup.com/api/v2', 'api.clickup.com', HTTP_FETCH_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('https://sub.github.com/x', '*.github.com', HTTP_FETCH_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('http://localhost:3000/api/status', 'http://localhost:3000/*', HTTP_FETCH_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('wss://myteam.slack.com', 'wss://*.slack.com', WEBSOCKET_PROTOCOLS)).toBe(true);
    expect(matchesNetworkUrlPattern('wss://api.openai.com/v1/realtime', 'wss://api.openai.com', WEBSOCKET_PROTOCOLS)).toBe(true);
  });

  // case: S-384.6
  it('blocks substring, wildcard-greediness, suffix, userinfo, scheme, port, and path-traversal bypasses', () => {
    expect(matchesNetworkUrlPattern('https://evil.example/steal?u=https://api.github.com', 'https://api.github.com')).toBe(false);
    expect(matchesNetworkUrlPattern('https://evil.example/steal?u=https://api.github.com', 'https://api.github.com/*')).toBe(false);
    expect(matchesNetworkUrlPattern('https://evil.example/steal?.github.com/x', 'https://*.github.com/*')).toBe(false);
    expect(matchesNetworkUrlPattern('https://api.github.com.evil.example/repos', 'https://api.github.com')).toBe(false);
    expect(matchesNetworkUrlPattern('https://evilgithub.com/repos', 'https://*.github.com/*')).toBe(false);
    expect(matchesNetworkUrlPattern('https://evilgithub.com/repos', '*.github.com')).toBe(false);
    expect(matchesNetworkUrlPattern('https://github.com/repos', '*.github.com')).toBe(false);
    expect(matchesNetworkUrlPattern('https://api.github.com@evil.example/repos', 'https://api.github.com/*')).toBe(false);
    expect(matchesNetworkUrlPattern('http://api.github.com/repos', 'https://api.github.com/*')).toBe(false);
    expect(matchesNetworkUrlPattern('file:///etc/passwd', '*')).toBe(false);
    expect(matchesNetworkUrlPattern('https://api.github.com:8443/repos', 'https://api.github.com/*')).toBe(false);
    expect(matchesNetworkUrlPattern('https://example.com/api/../admin', 'https://example.com/api/*')).toBe(false);
    expect(matchesNetworkUrlPattern('wss://evil.slack.com.attacker.test/', 'wss://*.slack.com', WEBSOCKET_PROTOCOLS)).toBe(false);
    expect(matchesNetworkUrlPattern('ws://myteam.slack.com/', 'wss://*.slack.com', WEBSOCKET_PROTOCOLS)).toBe(false);
  });

  // case: S-384.6
  it('enforces component-based URL matching inside createFetchShim for string, URL, and Request inputs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const shim = createFetchShim({
      pluginId: 'test-plugin',
      permissions: { network: { fetch: ['https://*.github.com/*'] } },
    });

    await shim('https://api.github.com/repos');
    await shim(new URL('https://uploads.github.com/assets'));
    await shim(new Request('https://api.github.com/user'));
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    await expect(shim('https://evil.example/steal?.github.com/x')).rejects.toThrow(PermissionError);
    await expect(shim('https://api.github.com.evil.example/repos')).rejects.toThrow(PermissionError);
    await expect(shim('http://api.github.com/repos')).rejects.toThrow(PermissionError);
    await expect(shim('https://api.github.com:8443/repos')).rejects.toThrow(PermissionError);
    await expect(shim('file:///etc/passwd')).rejects.toThrow(PermissionError);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
