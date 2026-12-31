import { afterEach, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { DiagnosticCollector, readMarketplaceLock } from '@kb-labs/core-discovery';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { InstalledPackage, MarketplaceSource, ResolvedPackage } from '@kb-labs/marketplace-contracts';
import { MarketplaceService } from '../marketplace-service.js';

const validKeys = generateKeyPairSync('ed25519');
const wrongKeys = generateKeyPairSync('ed25519');
const validPublicKey = validKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

async function writePlugin(dir: string, id: string, version: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: id,
    version,
    type: 'module',
    kb: { manifest: './dist/manifest.json' },
  }));
  await fs.writeFile(path.join(dir, 'dist', 'manifest.json'), JSON.stringify({
    schema: 'kb.plugin/3',
    id,
    version,
    display: { name: id, description: 'Trust policy test plugin' },
    cli: { commands: [] },
  }));
}

function makePackage(
  id: string,
  version: string,
  opts: { signedBy?: typeof validKeys | 'none'; corruptIntegrity?: boolean },
): { resolved: ResolvedPackage; sha256: string } {
  const bytes = Buffer.from(`${id}@${version}`, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const integrity = `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
  const [handle, name] = id.slice(1).split('/');
  const signatureSubject = `${handle}/${name}`;
  const resolved: ResolvedPackage = {
    id,
    canonicalIdentity: id,
    version,
    integrity: opts.corruptIntegrity ? '' : integrity,
    primaryKind: 'plugin',
    source: 'marketplace',
    ...(opts.signedBy && opts.signedBy !== 'none'
      ? {
          signatureSubject,
          signature: {
            algorithm: 'ed25519',
            value: sign(
              null,
              Buffer.from(JSON.stringify({ integrity, pkg: `${signatureSubject}@${version}` })),
              opts.signedBy.privateKey,
            ).toString('base64'),
            signer: 'hub-test',
            signedAt: new Date(0).toISOString(),
            verifiedChecks: [],
          },
        }
      : {}),
  };
  return { resolved, sha256 };
}

function makeService(platformRoot: string, releases: Map<string, { resolved: ResolvedPackage; sha256: string }>): MarketplaceService {
  const source: MarketplaceSource = {
    kind: 'registry',
    registrySourceUrl: 'https://hub.example.test',
    sourceUrl: 'https://hub.example.test',
    verificationKey: validPublicKey,
    resolveIdentity: async (spec: string) => {
      const rel = releases.get(spec);
      return rel ? { status: 'found', package: rel.resolved } : { status: 'not-found-unowned' };
    },
    resolve: async (spec: string) => releases.get(spec)!.resolved,
    install: async (pkg: ResolvedPackage, installRoot: string): Promise<InstalledPackage> => {
      const rel = releases.get(`${pkg.id}@${pkg.version}`)!;
      const pkgDir = path.join(installRoot, 'node_modules', pkg.id);
      await writePlugin(pkgDir, pkg.id, pkg.version);
      return {
        id: pkg.id,
        version: pkg.version,
        packageRoot: pkgDir,
        integrity: pkg.integrity!,
        artifactSha256: rel.sha256,
      };
    },
    commitInstall: async () => undefined,
    rollbackInstall: async () => undefined,
    remove: async () => undefined,
  };

  return new MarketplaceService({
    platformRoot,
    sources: [source],
    registryCatalog: {
      registryUrl: 'https://hub.example.test',
      listPackages: async () => [],
      getPackage: async () => null,
    },
    logger: new NoOpLogger(),
    resolveSelectedAdapterSlot: async () => null,
  });
}

describe('U8 — Registry signature & official namespace trust policy (S-478.5)', () => {
  const roots: string[] = [];

  afterEach(async () => {
    while (roots.length > 0) {
      await fs.rm(roots.pop()!, { recursive: true, force: true });
    }
  });

  async function setupProject(): Promise<{ platformRoot: string; projectRoot: string }> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-u8-trust-'));
    roots.push(base);
    const platformRoot = path.join(base, 'platform');
    const projectRoot = path.join(base, 'project');
    await fs.mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
    await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), JSON.stringify({ schema: 'kb.config/1' }));
    return { platformRoot, projectRoot };
  }

  // case: S-478.5
  it('installs valid signed official @kb-labs/* packages as verified/trusted and rejects unsigned or forged official packages', async () => {
    const { platformRoot, projectRoot } = await setupProject();
    const releases = new Map([
      ['@kb-labs/official-ok@1.0.0', makePackage('@kb-labs/official-ok', '1.0.0', { signedBy: validKeys })],
      ['@kb-labs/official-unsigned@1.0.0', makePackage('@kb-labs/official-unsigned', '1.0.0', { signedBy: 'none' })],
      ['@kb-labs/official-forged@1.0.0', makePackage('@kb-labs/official-forged', '1.0.0', { signedBy: wrongKeys })],
    ]);
    const service = makeService(platformRoot, releases);
    const ctx = { scope: 'project' as const, projectRoot };

    const ok = await service.installRegistryPackage(ctx, '@kb-labs/official-ok@1.0.0');
    expect(ok.installed[0]).toMatchObject({ signatureStatus: 'verified' });
    const lock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
    expect(lock?.plugins['@kb-labs/official-ok']).toMatchObject({
      signatureStatus: 'verified',
      trust: 'trusted',
    });

    await expect(service.installRegistryPackage(ctx, '@kb-labs/official-unsigned@1.0.0'))
      .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_SIGNATURE_INVALID' } });
    await expect(service.installRegistryPackage(ctx, '@kb-labs/official-forged@1.0.0'))
      .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_SIGNATURE_INVALID' } });
  });

  // case: S-478.5
  it('installs unsigned third-party packages with SHA integrity as untrusted and fails closed on invalid signature or missing integrity', async () => {
    const { platformRoot, projectRoot } = await setupProject();
    const releases = new Map([
      ['@alice/community@1.0.0', makePackage('@alice/community', '1.0.0', { signedBy: 'none' })],
      ['@alice/forged@1.0.0', makePackage('@alice/forged', '1.0.0', { signedBy: wrongKeys })],
      ['@alice/no-integrity@1.0.0', makePackage('@alice/no-integrity', '1.0.0', { signedBy: 'none', corruptIntegrity: true })],
    ]);
    const service = makeService(platformRoot, releases);
    const ctx = { scope: 'project' as const, projectRoot };

    const unsigned = await service.installRegistryPackage(ctx, '@alice/community@1.0.0');
    expect(unsigned.installed[0]).toMatchObject({ signatureStatus: 'unsigned' });
    const lock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
    expect(lock?.plugins['@alice/community']).toMatchObject({
      signatureStatus: 'unsigned',
      trust: 'untrusted',
    });

    await expect(service.installRegistryPackage(ctx, '@alice/forged@1.0.0'))
      .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_SIGNATURE_INVALID' } });
    await expect(service.installRegistryPackage(ctx, '@alice/no-integrity@1.0.0'))
      .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH' } });
  });
});
