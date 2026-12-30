import { describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MarketplaceBootstrapRequest, MarketplaceSource } from '@kb-labs/marketplace-contracts';
import type { MarketplaceEntry } from '@kb-labs/plugin-contracts';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { errorEnvelopeFrom, ErrorEnvelopeError, toErrorEnvelope, validateErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { createInstallOwnedRelativePath, DiagnosticCollector, readMarketplaceLock } from '@kb-labs/core-discovery';
import {
  canonicalizeEd25519PublicKeyPem,
  keyFingerprint,
  keyFingerprintMatches,
  MarketplaceService,
  redactDiagnosticText,
  redactSourceUrlForDiagnostic,
} from '../marketplace-service.js';

// Exact golden Ed25519 public key from tools/kb-create/config/platform-release.jsonc
const GOLDEN_ED25519_PUBLIC_KEY_PEM =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n-----END PUBLIC KEY-----\n';
const GOLDEN_CANONICAL_FINGERPRINT =
  'sha256-218d6e5fdae4ff8ee9fb949cf7df7dcdf420f1c72d41e753953ac39d2296c33e';

const MUTATION_TOKEN = 'fixture-marketplace-mutation-token-pem';

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function makeRegistryFixture(opts: {
  publicKeyPem: string;
  privateKey: crypto.KeyObject;
  regUrl: string;
  pkgName: string;
  version: string;
  subject?: string;
  kind?: 'adapter' | 'plugin';
}) {
  const archive = Buffer.from(`signed-archive-${opts.pkgName}@${opts.version}`);
  const integrity = `sha256-${crypto.createHash('sha256').update(archive).digest('base64')}`;
  const sha256 = sha256Hex(archive);
  const subject = opts.subject ?? opts.pkgName;
  const payload = Buffer.from(JSON.stringify({ integrity, pkg: `${subject}@${opts.version}` }));
  const signature = {
    algorithm: 'ed25519' as const,
    value: crypto.sign(null, payload, opts.privateKey).toString('base64'),
    signer: 'kb-labs-platform',
    signedAt: '2026-12-29T00:00:00.000Z',
    verifiedChecks: ['integrity'],
  };
  return { archive, integrity, sha256, subject, signature };
}

async function setupPlatformRoot(pkgName: string, version: string, kind: 'adapter' | 'plugin' = 'plugin') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-pem-diag-'));
  const guardPath = path.join(root, '.kb', 'v2', 'marketplace.lock.guard');
  await fs.mkdir(path.dirname(guardPath), { recursive: true });
  await fs.writeFile(
    guardPath,
    JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: MUTATION_TOKEN, pid: process.pid }),
    { mode: 0o600 },
  );
  const packageRoot = path.join(root, 'source-packages', pkgName);
  await fs.mkdir(packageRoot, { recursive: true });
  if (kind === 'plugin') {
    await fs.writeFile(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({ name: pkgName, version, kb: { manifest: './kb.plugin.json' } }),
    );
    await fs.writeFile(
      path.join(packageRoot, 'kb.plugin.json'),
      JSON.stringify({ schema: 'kb.plugin/3', id: pkgName, version }),
    );
  } else {
    await fs.mkdir(path.join(packageRoot, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({ name: pkgName, version, kb: { adapter: { manifest: './dist/adapter-manifest.js' } } }),
    );
    await fs.writeFile(
      path.join(packageRoot, 'dist', 'adapter-manifest.js'),
      `export const manifest = ${JSON.stringify({
        schema: 'kb.adapter/1',
        manifestVersion: '1.0.0',
        id: pkgName,
        name: pkgName,
        version,
        type: 'core',
        implements: 'ITestAdapter',
        networkRequired: false,
      })};`,
    );
  }
  return { root, guardPath, packageRoot };
}

function makeStubbedRegistrySource(opts: {
  sourceUrl?: string;
  registrySourceUrl?: string;
  verificationKey?: string;
  packageRoot: string;
  sha256: string;
  offlineHit?: boolean;
  resolveResult?: MarketplaceSource['resolveIdentity'];
}): MarketplaceSource {
  return {
    kind: 'registry',
    sourceUrl: opts.sourceUrl,
    registrySourceUrl: opts.registrySourceUrl ?? opts.sourceUrl,
    verificationKey: opts.verificationKey,
    resolveIdentity: opts.resolveResult ?? (async () => ({ status: 'not-found-unowned' })),
    verifyArtifact: async (_pkg, expectedSha256, options) => {
      if (options?.offline && opts.offlineHit === false) {
        throw Object.assign(new Error('offline cache miss'), { code: 'ENOENT' });
      }
      if (expectedSha256 !== opts.sha256) {
        throw new Error('sha256 mismatch');
      }
    },
    verifyBootstrapStage: async () => {},
    resolve: async () => { throw new Error('unused'); },
    install: async (pkg) => ({
      id: pkg.id,
      version: pkg.version,
      packageRoot: opts.packageRoot,
      integrity: pkg.integrity,
      artifactSha256: opts.sha256,
    }),
    ...({ supportsMixedOfflineBatch: true } as object),
    installBatch: async (items) => items.map(({ pkg }) => ({
      id: pkg.id,
      version: pkg.version,
      packageRoot: opts.packageRoot,
      integrity: pkg.integrity,
      artifactSha256: opts.sha256,
    })),
    commitInstall: async () => {},
    rollbackInstall: async () => {},
    remove: async () => {},
  };
}

function makeBootstrapRequest(
  guardPath: string,
  overrides: Partial<MarketplaceBootstrapRequest>,
): MarketplaceBootstrapRequest {
  return {
    schema: 'kb.marketplace.bootstrap/v1',
    adapters: [],
    sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.125.0', sha256: '1'.repeat(64) }],
    platformRuntimeArtifacts: [],
    platformRuntimeCacheRoot: path.join(path.dirname(guardPath), 'cache'),
    pnpm: {
      node: '/runtime/node',
      script: '/runtime/pnpm.cjs',
      corepackHome: '/runtime/corepack',
      offline: false,
      cacheDir: '/runtime/cache',
      storeDir: '/runtime/store',
    },
    mutationLock: { path: guardPath, token: MUTATION_TOKEN },
    ...overrides,
  };
}

describe('Ed25519 SPKI PEM canonicalization and legacy fingerprint matching', () => {
  // case: S-343.4
  it('canonicalizes the golden platform release Ed25519 public key and accepts all 4 historical encodings', () => {
    const lfWithNewline = GOLDEN_ED25519_PUBLIC_KEY_PEM;
    const lfWithoutNewline = lfWithNewline.slice(0, -1);
    const crlfWithNewline = lfWithNewline.replace(/\n/g, '\r\n');
    const crlfWithoutNewline = lfWithoutNewline.replace(/\n/g, '\r\n');

    expect(Buffer.byteLength(lfWithNewline, 'utf8')).toBe(113);
    for (const variant of [lfWithNewline, lfWithoutNewline, crlfWithNewline, crlfWithoutNewline]) {
      const canonical = canonicalizeEd25519PublicKeyPem(variant);
      expect(canonical).toBe(lfWithNewline);
      expect(Buffer.byteLength(canonical, 'utf8')).toBe(113);
      expect(keyFingerprint(variant)).toBe(GOLDEN_CANONICAL_FINGERPRINT);
      expect(keyFingerprintMatches(variant, GOLDEN_CANONICAL_FINGERPRINT)).toBe(true);
    }

    // Legacy lock fingerprints computed over any of the 4 encodings match the canonical key.
    for (const legacyEncoding of [lfWithNewline, lfWithoutNewline, crlfWithNewline, crlfWithoutNewline]) {
      const legacyFp = `sha256-${sha256Hex(legacyEncoding)}`;
      expect(keyFingerprintMatches(lfWithNewline, legacyFp)).toBe(true);
      expect(keyFingerprintMatches(crlfWithoutNewline, legacyFp)).toBe(true);
    }

    // Different valid Ed25519 key does not match the golden fingerprint.
    const otherPem = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(keyFingerprintMatches(otherPem, GOLDEN_CANONICAL_FINGERPRINT)).toBe(false);
    expect(keyFingerprint(otherPem)).not.toBe(GOLDEN_CANONICAL_FINGERPRINT);
  });

  // case: S-343.4
  it('rejects non-string, empty, RSA, EC, private key, certificate, multi-block, and corrupt PEMs without raw hash fallback', () => {
    const ed25519Pair = crypto.generateKeyPairSync('ed25519');
    const ed25519Pub = ed25519Pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const ed25519Priv = ed25519Pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const rsaPub = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const ecPub = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const fakeCert = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----\n';
    const multiBlock = `${ed25519Pub}${ed25519Pub}`;
    const strayCr = ed25519Pub.replace('\n', '\r');
    const trailingGarbage = `${ed25519Pub}extra-junk`;
    const doubleTrailingLf = `${ed25519Pub}\n`;
    const leadingSpace = ` ${ed25519Pub}`;
    const trailingSpace = `${ed25519Pub} `;
    const blankLineInside = ed25519Pub.replace('\n', '\n\n');
    const bodyLines = ed25519Pub.trim().split('\n');
    const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const lastBodyLine = bodyLines[bodyLines.length - 1]!;
    const prePadChar = lastBodyLine[lastBodyLine.length - 2]!;
    const flippedChar = b64Alphabet[b64Alphabet.indexOf(prePadChar) ^ 1]!;
    const nonCanonicalPadding = `${bodyLines[0]}\n${lastBodyLine.slice(0, -2)}${flippedChar}=\n${bodyLines[2]}\n`;
    const corruptBase64 = '-----BEGIN PUBLIC KEY-----\nnot-valid-base64!!!\n-----END PUBLIC KEY-----\n';
    // Valid Base64 encoding of 45 bytes (wrong DER length for Ed25519 SPKI)
    const wrongDerLen = `-----BEGIN PUBLIC KEY-----\n${Buffer.concat([Buffer.from(bodyLines[1]!, 'base64'), Buffer.from([0])]).toString('base64')}\n-----END PUBLIC KEY-----\n`;

    const invalidInputs: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['number', 42],
      ['object', { key: ed25519Pub }],
      ['empty string', ''],
      ['whitespace only', '   \n\t  '],
      ['RSA public key', rsaPub],
      ['EC public key', ecPub],
      ['Ed25519 private key', ed25519Priv],
      ['certificate', fakeCert],
      ['multi-PEM block', multiBlock],
      ['stray CR', strayCr],
      ['trailing garbage', trailingGarbage],
      ['double trailing LF', doubleTrailingLf],
      ['leading space', leadingSpace],
      ['trailing space', trailingSpace],
      ['blank line inside body', blankLineInside],
      ['non-canonical Base64 padding bits', nonCanonicalPadding],
      ['corrupt base64', corruptBase64],
      ['wrong DER length (45 bytes)', wrongDerLen],
    ];

    for (const [label, input] of invalidInputs) {
      expect(() => canonicalizeEd25519PublicKeyPem(input), label).toThrow();
      if (typeof input === 'string') {
        expect(() => keyFingerprint(input), label).toThrow();
        const rawHash = `sha256-${sha256Hex(input)}`;
        expect(keyFingerprintMatches(input, rawHash), `${label} must not fall back to raw sha256`).toBe(false);
        expect(keyFingerprintMatches(input, GOLDEN_CANONICAL_FINGERPRINT), label).toBe(false);
      }
    }

    expect(keyFingerprint(undefined)).toBeUndefined();
    expect(keyFingerprintMatches(ed25519Pub, 'sha1-deadbeef')).toBe(false);
    expect(keyFingerprintMatches(ed25519Pub, 'sha256-nothex')).toBe(false);
  });
});

describe('MarketplaceService provenance compatibility, rollback safety, and redacted diagnostics', () => {
  // case: S-343.4
  it('accepts legacy line-ending lock fingerprints during bootstrap and emits canonical fingerprint on write', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const canonicalPub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const canonicalFp = `sha256-${sha256Hex(canonicalPub)}`;
    const legacyEncodings = [
      canonicalPub,
      canonicalPub.slice(0, -1),
      canonicalPub.replace(/\n/g, '\r\n'),
      canonicalPub.slice(0, -1).replace(/\n/g, '\r\n'),
    ];
    const regUrl = 'https://registry.example.test/api/v1/registry';
    const pkgName = '@kb-labs/legacy-fp-plugin';
    const version = '1.2.3';
    const fixture = makeRegistryFixture({ publicKeyPem: canonicalPub, privateKey, regUrl, pkgName, version });
    const { root, guardPath, packageRoot } = await setupPlatformRoot(pkgName, version, 'plugin');

    try {
      for (const legacyPem of legacyEncodings) {
        const legacyFp = `sha256-${sha256Hex(legacyPem)}`;
        const service = new MarketplaceService({
          platformRoot: root,
          sources: [makeStubbedRegistrySource({ sourceUrl: regUrl, verificationKey: canonicalPub, packageRoot, sha256: fixture.sha256 })],
          logger: new NoOpLogger(),
          resolveSelectedAdapterSlot: async () => null,
        });
        const result = await service.bootstrapAdapters(makeBootstrapRequest(guardPath, {
          preservedEntries: [{
            id: pkgName,
            kind: 'plugin',
            entry: {
              source: 'marketplace',
              package: pkgName,
              version,
              integrity: fixture.integrity,
              artifactSha256: fixture.sha256,
              primaryKind: 'plugin',
              provides: ['plugin'],
              resolvedPath: createInstallOwnedRelativePath(`node_modules/${pkgName}`),
              enabled: true,
              marketplaceSource: 'registry',
              marketplaceSourceUrl: regUrl,
              marketplaceSourceChannel: 'ordered',
              marketplaceSourceKeyFingerprint: legacyFp,
              marketplaceSignatureSubject: fixture.subject,
              signature: fixture.signature,
              signatureStatus: 'verified',
            } as MarketplaceEntry,
          }],
        }));
        expect(result.installed).toMatchObject([{ id: pkgName, signatureStatus: 'verified' }]);
        const lock = await readMarketplaceLock(root, new DiagnosticCollector(), 'platform');
        expect(lock?.plugins[pkgName]).toMatchObject({
          marketplaceSourceKeyFingerprint: canonicalFp,
          signatureStatus: 'verified',
        });
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-343.5
  it('returns structured reason codes and leaves marketplace.lock untouched on key mismatch, missing source, and ambiguous source', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const canonicalPub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const otherPub = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const rsaPub = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const regUrl = 'https://registry.example.test/registry/private';
    const prefixTrapUrl = 'https://registry.example.test/registry/private-other';
    const pkgName = '@kb-labs/diag-plugin';
    const version = '2.0.0';
    const fixture = makeRegistryFixture({ publicKeyPem: canonicalPub, privateKey, regUrl, pkgName, version });
    const { root, guardPath, packageRoot } = await setupPlatformRoot(pkgName, version, 'plugin');
    const lockPath = path.join(root, '.kb', 'v2', 'marketplace.lock');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    const initialLockContent = JSON.stringify({ schema: 'kb.marketplace/3', plugins: {}, adapters: {} }, null, 2);
    await fs.writeFile(lockPath, initialLockContent);

    const preservedEntry = [{
      id: pkgName,
      kind: 'plugin' as const,
      entry: {
        source: 'marketplace',
        package: pkgName,
        version,
        integrity: fixture.integrity,
        artifactSha256: fixture.sha256,
        primaryKind: 'plugin',
        provides: ['plugin'],
        resolvedPath: createInstallOwnedRelativePath(`node_modules/${pkgName}`),
        enabled: true,
        marketplaceSource: 'registry',
        marketplaceSourceUrl: regUrl,
        marketplaceSourceChannel: 'ordered',
        marketplaceSourceKeyFingerprint: `sha256-${sha256Hex(canonicalPub)}`,
        marketplaceSignatureSubject: fixture.subject,
        signature: fixture.signature,
        signatureStatus: 'verified',
      } as MarketplaceEntry,
    }];

    const captureBootstrapError = async (service: MarketplaceService, req: MarketplaceBootstrapRequest) => {
      try {
        await service.bootstrapAdapters(req);
      } catch (error) {
        expect(error).toBeInstanceOf(ErrorEnvelopeError);
        const envelopeError = error as ErrorEnvelopeError;
        expect(validateErrorEnvelope(envelopeError.envelope)).toEqual([]);
        const roundTripped = toErrorEnvelope(envelopeError);
        const extracted = errorEnvelopeFrom(new ErrorEnvelopeError(roundTripped));
        expect(validateErrorEnvelope(roundTripped)).toEqual([]);
        expect(roundTripped.code).toBe('KB_RUNTIME_INPUT_INVALID');
        expect(roundTripped.code).not.toBe('KB_PLUGIN_CONTRACT_VIOLATION');
        expect(roundTripped.code).not.toBe('KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE');
        expect(extracted?.details).toEqual(envelopeError.envelope.details);
        return envelopeError;
      }
      throw new Error('Expected bootstrapAdapters to fail');
    };

    try {
      // 1. Wrong Ed25519 key -> REGISTRY_KEY_MISMATCH BEFORE any archive or network operation
      let verifyCalled = false;
      let resolveCalled = false;
      const wrongKeySource = makeStubbedRegistrySource({
        sourceUrl: regUrl,
        verificationKey: otherPub,
        packageRoot,
        sha256: fixture.sha256,
        resolveResult: async () => {
          resolveCalled = true;
          return { status: 'not-found-unowned' };
        },
      });
      const origVerify = wrongKeySource.verifyArtifact!;
      wrongKeySource.verifyArtifact = async (...args) => {
        verifyCalled = true;
        return origVerify(...args);
      };
      const wrongKeyErr = await captureBootstrapError(
        new MarketplaceService({
          platformRoot: root,
          sources: [wrongKeySource],
          logger: new NoOpLogger(),
          resolveSelectedAdapterSlot: async () => null,
        }),
        makeBootstrapRequest(guardPath, { preservedEntries: preservedEntry }),
      );
      expect(verifyCalled).toBe(false);
      expect(resolveCalled).toBe(false);
      expect(wrongKeyErr.envelope.details).toMatchObject({
        reason: 'REGISTRY_KEY_MISMATCH',
        packageId: pkgName,
        version,
        expectedSource: { kind: 'registry', url: regUrl },
        configuredSources: [{ kind: 'registry', url: regUrl }],
      });

      // 2. Non-Ed25519 RSA key -> REGISTRY_KEY_MISMATCH (no fallback)
      const rsaKeyErr = await captureBootstrapError(
        new MarketplaceService({
          platformRoot: root,
          sources: [makeStubbedRegistrySource({ sourceUrl: regUrl, verificationKey: rsaPub, packageRoot, sha256: fixture.sha256 })],
          logger: new NoOpLogger(),
          resolveSelectedAdapterSlot: async () => null,
        }),
        makeBootstrapRequest(guardPath, { preservedEntries: preservedEntry }),
      );
      expect(rsaKeyErr.envelope.details).toMatchObject({ reason: 'REGISTRY_KEY_MISMATCH' });

      // 3. Missing source (and prefix trap /registry/private-other does not match /registry/private) -> REGISTRY_SOURCE_MISSING
      const missingErr = await captureBootstrapError(
        new MarketplaceService({
          platformRoot: root,
          sources: [{
            kind: 'npm',
            sourceUrl: prefixTrapUrl,
            resolveIdentity: async () => ({ status: 'not-found-unowned' }),
            verifyArtifact: async () => {},
            resolve: async () => { throw new Error('unused'); },
            install: async () => { throw new Error('unused'); },
            commitInstall: async () => {},
            rollbackInstall: async () => {},
            remove: async () => {},
          }],
          logger: new NoOpLogger(),
          resolveSelectedAdapterSlot: async () => null,
        }),
        makeBootstrapRequest(guardPath, { preservedEntries: preservedEntry }),
      );
      expect(missingErr.envelope.details).toMatchObject({
        reason: 'REGISTRY_SOURCE_MISSING',
        packageId: pkgName,
        version,
        expectedSource: { kind: 'registry', url: regUrl },
        configuredSources: [{ kind: 'npm', url: prefixTrapUrl }],
      });
      expect(missingErr.message).toContain(pkgName);
      expect(missingErr.message).toContain(version);
      expect(missingErr.message).toContain(regUrl);
      expect(missingErr.message).toContain(prefixTrapUrl);

      // 4. Ambiguous duplicate sources -> REGISTRY_SOURCE_AMBIGUOUS
      const ambiguousErr = await captureBootstrapError(
        new MarketplaceService({
          platformRoot: root,
          sources: [
            makeStubbedRegistrySource({ sourceUrl: regUrl, verificationKey: canonicalPub, packageRoot, sha256: fixture.sha256 }),
            makeStubbedRegistrySource({ sourceUrl: `${regUrl}/`, verificationKey: canonicalPub, packageRoot, sha256: fixture.sha256 }),
          ],
          logger: new NoOpLogger(),
          resolveSelectedAdapterSlot: async () => null,
        }),
        makeBootstrapRequest(guardPath, { preservedEntries: preservedEntry }),
      );
      expect(ambiguousErr.envelope.details).toMatchObject({
        reason: 'REGISTRY_SOURCE_AMBIGUOUS',
        packageId: pkgName,
        version,
        expectedSource: { kind: 'registry', url: regUrl },
      });

      // 5. Offline missing archive for unpreserved adapter -> REGISTRY_ARCHIVE_UNAVAILABLE
      const adapterId = '@kb-labs/offline-adapter';
      const offlineErr = await captureBootstrapError(
        new MarketplaceService({
          platformRoot: root,
          sources: [makeStubbedRegistrySource({ sourceUrl: regUrl, verificationKey: canonicalPub, packageRoot, sha256: fixture.sha256 })],
          logger: new NoOpLogger(),
          resolveSelectedAdapterSlot: async () => null,
        }),
        makeBootstrapRequest(guardPath, {
          pnpm: {
            node: '/runtime/node',
            script: '/runtime/pnpm.cjs',
            corepackHome: '/runtime/corepack',
            offline: true,
            cacheDir: '/runtime/cache',
            storeDir: '/runtime/store',
          },
          adapters: [{
            id: adapterId,
            package: adapterId,
            version,
            sha256: fixture.sha256,
            integrity: fixture.integrity,
            source: { kind: 'registry', url: regUrl },
          }],
        }),
      );
      expect(offlineErr.envelope.details).toMatchObject({
        reason: 'REGISTRY_ARCHIVE_UNAVAILABLE',
        packageId: adapterId,
        version,
      });

      // 6. Unsigned third-party registry adapter pin -> REGISTRY_PROVENANCE_UNSUPPORTED
      const unsignedAdapterId = '@vendor/unsigned-adapter';
      const { root: adapterRoot, guardPath: adapterGuard, packageRoot: adapterPkgRoot } = await setupPlatformRoot(unsignedAdapterId, version, 'adapter');
      try {
        const unsignedErr = await captureBootstrapError(
          new MarketplaceService({
            platformRoot: adapterRoot,
            sources: [makeStubbedRegistrySource({
              sourceUrl: regUrl,
              verificationKey: canonicalPub,
              packageRoot: adapterPkgRoot,
              sha256: fixture.sha256,
              resolveResult: async () => ({
                status: 'found',
                package: {
                  id: unsignedAdapterId,
                  canonicalIdentity: unsignedAdapterId,
                  version,
                  integrity: fixture.integrity,
                  primaryKind: 'adapter',
                },
              }),
            })],
            logger: new NoOpLogger(),
            resolveSelectedAdapterSlot: async () => null,
          }),
          makeBootstrapRequest(adapterGuard, {
            adapters: [{
              id: unsignedAdapterId,
              package: unsignedAdapterId,
              version,
              sha256: fixture.sha256,
              integrity: fixture.integrity,
              source: { kind: 'registry', url: regUrl },
            }],
          }),
        );
        expect(unsignedErr.envelope.details).toMatchObject({ reason: 'REGISTRY_PROVENANCE_UNSUPPORTED' });

        // 7. Invalid Ed25519 signature bytes -> REGISTRY_KEY_MISMATCH
        const badSigErr = await captureBootstrapError(
          new MarketplaceService({
            platformRoot: adapterRoot,
            sources: [makeStubbedRegistrySource({
              sourceUrl: regUrl,
              verificationKey: canonicalPub,
              packageRoot: adapterPkgRoot,
              sha256: fixture.sha256,
              resolveResult: async () => ({
                status: 'found',
                package: {
                  id: unsignedAdapterId,
                  canonicalIdentity: unsignedAdapterId,
                  version,
                  integrity: fixture.integrity,
                  primaryKind: 'adapter',
                  signatureSubject: unsignedAdapterId,
                  signature: {
                    algorithm: 'ed25519',
                    value: Buffer.alloc(64, 0xaa).toString('base64'),
                    signer: 'kb-labs-platform',
                    signedAt: '2026-12-29T00:00:00.000Z',
                    verifiedChecks: ['integrity'],
                  },
                },
              }),
            })],
            logger: new NoOpLogger(),
            resolveSelectedAdapterSlot: async () => null,
          }),
          makeBootstrapRequest(adapterGuard, {
            adapters: [{
              id: unsignedAdapterId,
              package: unsignedAdapterId,
              version,
              sha256: fixture.sha256,
              integrity: fixture.integrity,
              source: { kind: 'registry', url: regUrl },
            }],
          }),
        );
        expect(badSigErr.envelope.details).toMatchObject({ reason: 'REGISTRY_KEY_MISMATCH' });

        // 8. Resolved metadata mismatch -> REGISTRY_PROVENANCE_UNSUPPORTED
        const mismatchErr = await captureBootstrapError(
          new MarketplaceService({
            platformRoot: adapterRoot,
            sources: [makeStubbedRegistrySource({
              sourceUrl: regUrl,
              verificationKey: canonicalPub,
              packageRoot: adapterPkgRoot,
              sha256: fixture.sha256,
              resolveResult: async () => ({
                status: 'found',
                package: {
                  id: unsignedAdapterId,
                  canonicalIdentity: unsignedAdapterId,
                  version: '9.9.9',
                  integrity: fixture.integrity,
                  primaryKind: 'adapter',
                },
              }),
            })],
            logger: new NoOpLogger(),
            resolveSelectedAdapterSlot: async () => null,
          }),
          makeBootstrapRequest(adapterGuard, {
            adapters: [{
              id: unsignedAdapterId,
              package: unsignedAdapterId,
              version,
              sha256: fixture.sha256,
              integrity: fixture.integrity,
              source: { kind: 'registry', url: regUrl },
            }],
          }),
        );
        expect(mismatchErr.envelope.details).toMatchObject({ reason: 'REGISTRY_PROVENANCE_UNSUPPORTED' });

        // 9. Transport/network errors propagate untouched (not misclassified as Registry provenance errors)
        const networkError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' });
        await expect(new MarketplaceService({
          platformRoot: adapterRoot,
          sources: [makeStubbedRegistrySource({
            sourceUrl: regUrl,
            verificationKey: canonicalPub,
            packageRoot: adapterPkgRoot,
            sha256: fixture.sha256,
            resolveResult: async () => { throw networkError; },
          })],
          logger: new NoOpLogger(),
          resolveSelectedAdapterSlot: async () => null,
        }).bootstrapAdapters(makeBootstrapRequest(adapterGuard, {
          adapters: [{
            id: unsignedAdapterId,
            package: unsignedAdapterId,
            version,
            sha256: fixture.sha256,
            integrity: fixture.integrity,
            source: { kind: 'registry', url: regUrl },
          }],
        }))).rejects.toBe(networkError);
      } finally {
        await fs.rm(adapterRoot, { recursive: true, force: true });
      }

      // 10. Two distinct Ed25519 keys at the same Registry URL are disambiguated by fingerprint
      const dualKeyService = new MarketplaceService({
        platformRoot: root,
        sources: [
          makeStubbedRegistrySource({ sourceUrl: regUrl, verificationKey: otherPub, packageRoot, sha256: fixture.sha256 }),
          makeStubbedRegistrySource({ sourceUrl: regUrl, verificationKey: canonicalPub, packageRoot, sha256: fixture.sha256 }),
        ],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });
      const dualResult = await dualKeyService.bootstrapAdapters(makeBootstrapRequest(guardPath, { preservedEntries: preservedEntry }));
      expect(dualResult.installed).toMatchObject([{ id: pkgName, signatureStatus: 'verified' }]);
      await fs.writeFile(lockPath, initialLockContent);

      // 11. NO cross-URL Registry cache fallback even when key matches and archive is cached
      const crossUrlErr = await captureBootstrapError(
        new MarketplaceService({
          platformRoot: root,
          sources: [makeStubbedRegistrySource({
            sourceUrl: 'https://mirror-registry.example.test/registry/private',
            verificationKey: canonicalPub,
            packageRoot,
            sha256: fixture.sha256,
            offlineHit: true,
          })],
          logger: new NoOpLogger(),
          resolveSelectedAdapterSlot: async () => null,
        }),
        makeBootstrapRequest(guardPath, { preservedEntries: preservedEntry }),
      );
      expect(crossUrlErr.envelope.details).toMatchObject({ reason: 'REGISTRY_SOURCE_MISSING' });

      // Read-only rejection checks must never mutate marketplace.lock.
      expect(await fs.readFile(lockPath, 'utf8')).toBe(initialLockContent);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-468.2
  // case: S-468.5
  // case: S-468.6
  it('redacts unique userinfo, query, fragment, bearer, .npmrc, and control/ANSI sentinels from error messages and details', async () => {
    const userSentinel = 'SENTINEL_USER_9f81a2';
    const passSentinel = 'SENTINEL_PASS_7c44b1';
    const querySentinel = 'SENTINEL_QUERY_3d20e5';
    const fragSentinel = 'SENTINEL_FRAG_6a19c8';
    const bearerSentinel = 'SENTINEL_BEARER_8b55d0';
    const npmrcSentinel = 'SENTINEL_NPMRC_4e77f2';
    const kbrtSentinel = 'kb' + 'rt_SENTINEL_SHARE_11aa22';
    const ansiSequence = '\x1b[31m';
    const ctrlChars = '\x00\x07\x7f\r\n';

    const authTokenEqSentinel = 'SENTINEL_AUTHTOKEN_EQ_55cc11';
    const boundarySecretSentinel = 'SENTINEL_BOUNDARY_' + '22dd99';
    const dirtyUrl =
      `${ansiSequence}https://${userSentinel}:${passSentinel}@registry.example.test/api/v1/reg` +
      `?token=${querySentinel}&share_token=${kbrtSentinel}#${fragSentinel}${ctrlChars}`;
    const dirtyText =
      `${ansiSequence}Auth failed Authorization: Bearer ${bearerSentinel}; ` +
      `//registry.example.test/:_authToken=${npmrcSentinel}; ` +
      `prefix\x00authToken=${authTokenEqSentinel}\x1b[31mapi_key:${boundarySecretSentinel} ` +
      `url=${dirtyUrl}${ctrlChars}`;

    const redactedUrl = redactSourceUrlForDiagnostic(dirtyUrl);
    const redactedText = redactDiagnosticText(dirtyText);
    for (const secret of [userSentinel, passSentinel, querySentinel, fragSentinel, kbrtSentinel, authTokenEqSentinel, boundarySecretSentinel]) {
      expect(redactedUrl).not.toContain(secret);
      expect(redactedText).not.toContain(secret);
    }
    expect(redactedText).not.toContain(bearerSentinel);
    expect(redactedText).not.toContain(npmrcSentinel);
    // Path segments outside allowlist are redacted in free-form diagnostic text
    expect(redactedText).not.toContain('/api/v1/reg');
    expect(redactedText).toContain('https://registry.example.test/<redacted>');
    // Encoded path traversal / delimiter URLs are rejected in diagnostic URL formatting
    expect(redactSourceUrlForDiagnostic('https://registry.example.test/a%2fb')).toBe('<invalid-url>');
    expect(redactSourceUrlForDiagnostic('https://registry.example.test/a/%2e%2e/b')).toBe('<invalid-url>');
    expect(redactSourceUrlForDiagnostic('https://registry.example.test/a%5cb')).toBe('<invalid-url>');
    expect(redactedUrl).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(redactedText).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(redactedUrl).toBe('https://registry.example.test/api/v1/reg');

    // Verify end-to-end through MarketplaceService.bootstrapAdapters error message and details.
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const canonicalPub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pkgName = '@kb-labs/sentinel-plugin';
    const version = '3.1.0';
    const fixture = makeRegistryFixture({ publicKeyPem: canonicalPub, privateKey, regUrl: dirtyUrl, pkgName, version });
    const { root, guardPath, packageRoot } = await setupPlatformRoot(pkgName, version, 'plugin');

    try {
      const service = new MarketplaceService({
        platformRoot: root,
        sources: [{
          kind: 'npm',
          sourceUrl: `https://${userSentinel}:${passSentinel}@other.example.test/npm?token=${querySentinel}#${fragSentinel}`,
          resolveIdentity: async () => ({ status: 'not-found-unowned' }),
          verifyArtifact: async () => {},
          resolve: async () => { throw new Error('unused'); },
          install: async () => { throw new Error('unused'); },
          commitInstall: async () => {},
          rollbackInstall: async () => {},
          remove: async () => {},
        }],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });

      let caught: ErrorEnvelopeError | undefined;
      try {
        await service.bootstrapAdapters(makeBootstrapRequest(guardPath, {
          adapters: [{
            id: `${pkgName}-Authorization:Bearer ${bearerSentinel}`,
            package: pkgName,
            version,
            sha256: fixture.sha256,
            integrity: fixture.integrity,
            source: { kind: 'registry', url: `https://${userSentinel}:${passSentinel}@registry.example.test/api/v1?token=${querySentinel}#${fragSentinel}` },
          }],
        }));
      } catch (error) {
        caught = error as ErrorEnvelopeError;
      }

      expect(caught).toBeInstanceOf(ErrorEnvelopeError);
      const serialized = JSON.stringify({ message: caught!.message, details: caught!.envelope.details });
      for (const secret of [userSentinel, passSentinel, querySentinel, fragSentinel, bearerSentinel, kbrtSentinel, npmrcSentinel]) {
        expect(serialized).not.toContain(secret);
      }
      expect(caught!.message).not.toMatch(/[\x00-\x1f\x7f]/);
      expect(caught!.envelope.details).toMatchObject({
        reason: 'REGISTRY_SOURCE_MISSING',
        expectedSource: { kind: 'registry', url: 'https://registry.example.test/api/v1' },
        configuredSources: [{ kind: 'npm', url: 'https://other.example.test/npm' }],
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      void packageRoot;
    }
  });
});
