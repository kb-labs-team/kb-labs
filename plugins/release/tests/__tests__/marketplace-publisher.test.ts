import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  MarketplacePublishError,
  normalizeMarketplaceRegistryBaseUrl,
  parseMarketplaceTarget,
  publishToMarketplaceRegistry,
  signMarketplacePayload,
} from '../../src/core/marketplace-publisher.js';
import type { CompatibilityMatrix } from '../../src/contracts/schema/train.schema.js';

function makeEd25519KeyPair() {
  return generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

describe('Marketplace Registry publisher for independent plugin/adapter releases (S-408.3)', () => {
  it('parses plugin:<id> and adapter:<id> targets and ignores platform targets', () => {
    expect(parseMarketplaceTarget('plugin:@kb-labs/release')).toEqual({
      kind: 'plugin',
      id: '@kb-labs/release',
    });
    expect(parseMarketplaceTarget('adapter:redis-cache')).toEqual({
      kind: 'adapter',
      id: 'redis-cache',
    });
    expect(parseMarketplaceTarget('npm')).toBeNull();
    expect(parseMarketplaceTarget('kblabs')).toBeNull();
    expect(parseMarketplaceTarget(undefined)).toBeNull();
  });

  it('normalizes Marketplace Registry URLs with or without /api/v1 suffix', () => {
    expect(normalizeMarketplaceRegistryBaseUrl('https://hub.kblabs.ru/')).toBe('https://hub.kblabs.ru');
    expect(normalizeMarketplaceRegistryBaseUrl('https://hub.kblabs.ru/api/v1')).toBe('https://hub.kblabs.ru');
    expect(() => normalizeMarketplaceRegistryBaseUrl('ftp://hub.kblabs.ru')).toThrow(MarketplacePublishError);
  });

  it('signs tarball bytes with Ed25519 and verifies against the matching public key', () => {
    const { privateKey, publicKey } = makeEd25519KeyPair();
    const payload = Buffer.from('tarball-bytes-for-signing-test');
    const envelope = signMarketplacePayload(payload, privateKey, 'key-2026-12');

    expect(envelope.algorithm).toBe('ed25519');
    expect(envelope.keyId).toBe('key-2026-12');
    expect(
      cryptoVerify(null, payload, publicKey, Buffer.from(envelope.signature, 'base64')),
    ).toBe(true);
  });

  it('fails closed on incompatible matrix entry before calling fetch', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const matrix: CompatibilityMatrix = {
      platformVersion: '3.0.0',
      upgradeClass: 'breaking-migration',
      classification: 'breaking-migration',
      entries: [
        {
          target: 'my-plugin',
          kind: 'plugin',
          version: '1.0.0',
          platformRange: '^2.0.0',
          status: 'incompatible',
          breaking: true,
          migrationHint: 'Bump peerDependency to ^3.0.0',
        },
      ],
    };

    await expect(
      publishToMarketplaceRegistry({
        target: { kind: 'plugin', id: 'my-plugin' },
        version: '1.0.0',
        tarballBytes: Buffer.from('fake-tgz'),
        registryUrl: 'https://hub.example.com',
        token: 'tok-secret',
        compatibilityMatrix: matrix,
        allowBreaking: true,
        fetchFn,
      }),
    ).rejects.toMatchObject({ code: 'MARKETPLACE_COMPATIBILITY_INCOMPATIBLE' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('blocks unconfirmed breaking-migration publishes until allowBreaking=true', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const matrix: CompatibilityMatrix = {
      platformVersion: '3.0.0',
      upgradeClass: 'breaking-migration',
      classification: 'breaking-migration',
      entries: [
        {
          target: 'redis-adapter',
          kind: 'adapter',
          version: '2.0.0',
          platformRange: '>=3.0.0',
          status: 'requires-update',
          breaking: true,
        },
      ],
    };

    await expect(
      publishToMarketplaceRegistry({
        target: { kind: 'adapter', id: 'redis-adapter' },
        version: '2.0.0',
        tarballBytes: Buffer.from('fake-tgz'),
        registryUrl: 'https://hub.example.com',
        token: 'tok-secret',
        compatibilityMatrix: matrix,
        allowBreaking: false,
        fetchFn,
      }),
    ).rejects.toMatchObject({ code: 'MARKETPLACE_BREAKING_CONFIRMATION_REQUIRED' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('publishes signed plugin tarball to /api/v1/packages/publish with bearer token and author handle', async () => {
    const { privateKey, publicKey } = makeEd25519KeyPair();
    const tarballBytes = Buffer.from('signed-plugin-tarball-payload');
    const fetchFn = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          trust: 'trusted',
          pageUrl: 'https://hub.example.com/p/acme/my-plugin',
          installCommand: 'kb plugin install acme/my-plugin@1.2.3',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const matrix: CompatibilityMatrix = {
      platformVersion: '2.122.0',
      upgradeClass: 'drop-in',
      classification: 'compatible',
      entries: [
        {
          target: 'my-plugin',
          kind: 'plugin',
          version: '1.2.3',
          platformRange: '^2.122.0',
          status: 'compatible',
          breaking: false,
        },
      ],
    };

    const result = await publishToMarketplaceRegistry({
      target: { kind: 'plugin', id: 'my-plugin' },
      version: '1.2.3',
      packageName: '@acme/my-plugin',
      tarballBytes,
      registryUrl: 'https://hub.example.com/api/v1',
      token: 'registry-token-123',
      authorHandle: 'acme',
      channel: 'stable',
      signingKey: privateKey,
      signingKeyId: 'release-key-1',
      compatibilityMatrix: matrix,
      fetchFn,
    });

    expect(result.ok).toBe(true);
    expect(result.target).toBe('plugin:my-plugin');
    expect(result.classification).toBe('compatible');
    expect(result.signed).toBe(true);
    expect(result.trust).toBe('trusted');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://hub.example.com/api/v1/packages/publish');
    expect(init?.method).toBe('POST');
    const headers = init?.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer registry-token-123');
    expect(headers['X-Author-Handle']).toBe('acme');
    expect(headers['X-KB-Signature-Algorithm']).toBe('ed25519');
    expect(headers['X-KB-Signature-Key-Id']).toBe('release-key-1');
    expect(
      cryptoVerify(null, tarballBytes, publicKey, Buffer.from(headers['X-KB-Signature']!, 'base64')),
    ).toBe(true);
  });

  it('supports dry-run mode without invoking fetch', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const result = await publishToMarketplaceRegistry({
      target: { kind: 'adapter', id: 'my-adapter' },
      version: '0.5.0',
      tarballBytes: Buffer.from('adapter-bytes'),
      registryUrl: 'https://hub.example.com',
      token: 'tok',
      dryRun: true,
      fetchFn,
    });
    expect(result.dryRun).toBe(true);
    expect(result.ok).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
