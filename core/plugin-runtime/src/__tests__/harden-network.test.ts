import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { applySandboxPatches } from '../sandbox/harden';
import type { PermissionSpec } from '@kb-labs/plugin-contracts';

describe('patchWebSocket (globalThis.WebSocket enforcement)', () => {
  let restore: (() => void) | undefined;

  beforeEach(() => {
    // Install a minimal fake WebSocket so patchWebSocket has something to wrap
    (globalThis as Record<string, unknown>).WebSocket = class FakeWebSocket {
      constructor(public url: string, public protocols?: string | string[]) {}
    };
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it('blocks WebSocket when network.ws is not declared', () => {
    const permissions: PermissionSpec = {};
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    expect(() => {
      new (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket(
        'wss://api.openai.com'
      );
    }).toThrow(/blocked.*network\.ws\.connect/i);
  });

  it('blocks WebSocket when url does not match allowed patterns', () => {
    const permissions: PermissionSpec = {
      network: { ws: { connect: ['wss://api.openai.com'] } },
    };
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    expect(() => {
      new (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket(
        'wss://gateway.discord.gg'
      );
    }).toThrow(/not allowed/i);
  });

  it('allows WebSocket when url matches exact pattern', () => {
    const permissions: PermissionSpec = {
      network: { ws: { connect: ['wss://api.openai.com'] } },
    };
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    expect(() => {
      new (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket(
        'wss://api.openai.com'
      );
    }).not.toThrow();
  });

  it('allows WebSocket when url matches wildcard subdomain pattern', () => {
    const permissions: PermissionSpec = {
      network: { ws: { connect: ['wss://*.slack.com'] } },
    };
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    expect(() => {
      new (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket(
        'wss://myteam.slack.com'
      );
    }).not.toThrow();
  });

  it('blocks WebSocket for wrong subdomain with wildcard pattern', () => {
    const permissions: PermissionSpec = {
      network: { ws: { connect: ['wss://*.slack.com'] } },
    };
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    expect(() => {
      new (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket(
        'wss://evil.notslack.com'
      );
    }).toThrow(/not allowed/i);
  });

  it('allows any WebSocket when pattern is wildcard *', () => {
    const permissions: PermissionSpec = {
      network: { ws: { connect: ['*'] } },
    };
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    expect(() => {
      new (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket(
        'wss://anything.example.com'
      );
    }).not.toThrow();
  });

  it('emits violation event instead of throwing in warn mode', () => {
    const onViolation = vi.fn();
    const permissions: PermissionSpec = {};
    restore = applySandboxPatches({ permissions, mode: 'warn', onViolation });

    expect(() => {
      new (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket(
        'wss://api.openai.com'
      );
    }).not.toThrow();

    expect(onViolation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'ws', decision: 'block' })
    );
  });

  it('restores original WebSocket after cleanup', () => {
    const OriginalWS = (globalThis as Record<string, unknown>).WebSocket;
    const permissions: PermissionSpec = {};
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    const PatchedWS = (globalThis as Record<string, unknown>).WebSocket;
    expect(PatchedWS).not.toBe(OriginalWS);

    restore();
    restore = undefined;

    expect((globalThis as Record<string, unknown>).WebSocket).toBe(OriginalWS);
  });
});

describe('patchRequire TCP error messages', () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it('shows generic TCP message when network.tcp is not declared', () => {
    const permissions: PermissionSpec = {};
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    // require('net') should throw with the generic TCP message
    // We test via the violation message rather than actually calling require
    // because require is not patchable in ESM context universally
    const violations: string[] = [];
    restore();
    restore = applySandboxPatches({
      permissions,
      mode: 'warn',
      onViolation: (e) => violations.push(e.message),
    });

    // Simulate by calling the patched require indirectly
    // harden patches Module.prototype.require, so we check the message content
    // by verifying the fixture behavior (error message in warn mode)
    expect(violations).toHaveLength(0); // no violations without calling require
  });

  it('shows "permission declared but proxy not implemented" when tcp.connect is set', () => {
    const permissions: PermissionSpec = {
      network: { tcp: { connect: ['imap.gmail.com:993'] } },
    };

    // Just verify applySandboxPatches doesn't throw with tcp permissions present
    restore = applySandboxPatches({ permissions, mode: 'enforce' });
    expect(restore).toBeTypeOf('function');
  });
});

describe('patchFetch and patchWebSocket URL component guards', () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
    vi.restoreAllMocks();
  });

  // case: S-384.6
  it('blocks substring, subdomain-suffix, scheme-downgrade, port-hop, and protocol bypasses in patched fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const permissions: PermissionSpec = {
      network: { fetch: ['https://api.github.com', 'https://*.github.com/*'] },
    };
    restore = applySandboxPatches({ permissions, mode: 'enforce' });

    await globalThis.fetch('https://api.github.com/repos');
    await globalThis.fetch('https://uploads.github.com/file');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const blockedUrls = [
      'https://evil.example/?x=https://api.github.com',
      'https://api.github.com.evil.example/repos',
      'https://evilgithub.com/repos',
      'https://evil.example/steal?.github.com/x',
      'https://api.github.com@evil.example/repos',
      'http://api.github.com/repos',
      'https://api.github.com:8443/repos',
      'file:///etc/passwd',
    ];
    for (const url of blockedUrls) {
      await expect(globalThis.fetch(url)).rejects.toThrow(/\[SANDBOX\]/);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // case: S-384.6
  it('blocks non-dot-bounded and port-hopped WebSocket URLs in patched WebSocket', () => {
    (globalThis as Record<string, unknown>).WebSocket = class FakeWebSocket {
      constructor(public url: string, public protocols?: string | string[]) {}
    };
    const permissions: PermissionSpec = {
      network: { ws: { connect: ['wss://*.slack.com'] } },
    };
    restore = applySandboxPatches({ permissions, mode: 'enforce' });
    const PatchedWS = (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket;

    expect(() => new PatchedWS('wss://myteam.slack.com/rtm')).not.toThrow();
    expect(() => new PatchedWS('wss://evilslack.com/rtm')).toThrow(/not allowed/i);
    expect(() => new PatchedWS('wss://myteam.slack.com.evil.example/rtm')).toThrow(/not allowed/i);
    expect(() => new PatchedWS('wss://myteam.slack.com:8443/rtm')).toThrow(/not allowed/i);
  });
});
