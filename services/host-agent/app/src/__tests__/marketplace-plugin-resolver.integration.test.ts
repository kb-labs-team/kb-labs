import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canonicalizeProjectPath, deriveProjectId } from '@kb-labs/core-project-registry';
import { createExtensionStore, PnpmInstaller, resolveEntryDir } from '@kb-labs/core-extension-store';
import { LocalPluginResolver } from '../handlers/local-plugin-resolver.js';
import {
  cleanupImmutableStagedDir,
  computeStorePluginRuntimeIntegrity,
  signMarketplaceLockEntry,
  signPluginRuntimeProvenance,
} from '../provenance.js';

const FIXTURE_ARTIFACT_SHA256 = 'a'.repeat(64);

async function writeProjectLock(projectRoot: string, lock: unknown): Promise<void> {
  const lockDir = path.join(projectRoot, '.kb');
  await mkdir(lockDir, { recursive: true });
  await writeFile(path.join(lockDir, 'marketplace.lock'), JSON.stringify(lock, null, 2) + '\n');
}

describe('Host Agent Marketplace command resolver', () => {
  let root: string | undefined;
  const previousKbHome = process.env.KB_HOME;

  afterEach(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
    root = undefined;
    if (previousKbHome === undefined) {
      delete process.env.KB_HOME;
    } else {
      process.env.KB_HOME = previousKbHome;
    }
  });

  it('resolves only the exact approved store pin and manifest-declared handler', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'kb-marketplace-resolver-'));
    const kbHome = path.join(root, 'home', '.kb');
    const projectRoot = path.join(root, 'project');
    const packageRoot = path.join(root, 'package');
    const pluginId = '@journey/registry-canonical';
    const version = '1.0.2';
    const manifest = {
      schema: 'kb.plugin/3',
      id: pluginId,
      version,
      permissions: { fs: { read: ['.'], write: [] } },
      cli: { commands: [{ path: 'journey-smoke run', describe: 'Run fixture', handler: 'dist/commands/show-plan.js#showPlan' }] },
    };
    await mkdir(projectRoot, { recursive: true });
    await mkdir(path.join(packageRoot, 'dist', 'commands'), { recursive: true });
    await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: pluginId, version }));
    await writeFile(path.join(packageRoot, 'dist', 'manifest.json'), JSON.stringify(manifest));
    await writeFile(path.join(packageRoot, 'dist', 'commands', 'show-plan.js'), `export const showPlan = { async execute() { return { source: 'store' }; } };`);

    process.env.KB_HOME = kbHome;
    const store = createExtensionStore({ root: kbHome, installer: new PnpmInstaller() });
    const installed = await store.resolve({ name: pluginId, version, kind: 'plugin', spec: `file:${packageRoot}` });
    const otherPackageRoot = path.join(root, 'other-package');
    await mkdir(path.join(otherPackageRoot, 'dist', 'commands'), { recursive: true });
    await writeFile(path.join(otherPackageRoot, 'package.json'), JSON.stringify({ name: pluginId, version: '1.0.3' }));
    await writeFile(path.join(otherPackageRoot, 'dist', 'manifest.json'), JSON.stringify({ ...manifest, version: '1.0.3' }));
    await writeFile(path.join(otherPackageRoot, 'dist', 'commands', 'show-plan.js'), `export const showPlan = { async execute() { return { source: 'other-version' }; } };`);
    const installedOtherVersion = await store.resolve({
      name: pluginId,
      version: '1.0.3',
      kind: 'plugin',
      spec: `file:${otherPackageRoot}`,
    });
    const lock = {
      schema: 'kb.marketplace/3' as const,
      plugins: {
        [pluginId]: {
          version,
          integrity: installed.entry.integrity,
          artifactSha256: installed.entry.artifactSha256 ?? FIXTURE_ARTIFACT_SHA256,
          source: 'marketplace' as const,
          package: pluginId,
          primaryKind: 'plugin' as const,
          provides: ['plugin', 'cli-command'] as const,
          marketplaceSource: 'npm' as const,
          signatureStatus: 'unsigned' as const,
          trust: 'untrusted' as const,
          enabled: true,
        },
      },
    };
    await writeProjectLock(projectRoot, lock);

    const request = {
      projectId: deriveProjectId(await canonicalizeProjectPath(projectRoot)),
      pluginId,
      commandPath: 'journey-smoke run',
      requestId: 'resolver-request-1',
      executionId: 'resolver-execution-1',
      input: { argv: ['run'], flags: { json: true } },
    };

    const policy = { approvedPins: [{ package: pluginId, version, integrity: installed.entry.integrity }] };
    const resolver = new LocalPluginResolver([projectRoot], policy);
    const resolved = await resolver.resolveMarketplace(request);
    expect(resolved.pluginRoot).toBe(await realpath(installed.packageRoot));
    expect(resolved.handlerPath).toBe(`${path.join(resolved.pluginRoot, 'dist', 'commands', 'show-plan.js')}#showPlan`);
    expect(resolved.projectRoot).toBe(await canonicalizeProjectPath(projectRoot));
    expect(resolved.descriptor.permissions).toEqual({ fs: { read: ['.'], write: [] } });
    expect(resolved.descriptor.hostContext).toMatchObject({ host: 'cli', argv: ['run'], flags: { json: true } });

    await expect(new LocalPluginResolver([projectRoot], {
      approvedPins: [{ package: pluginId, version: '9.9.9', integrity: installed.entry.integrity }],
    }).resolveMarketplace(request)).rejects.toThrow(/not approved by Host Agent policy/);
    await expect(new LocalPluginResolver([projectRoot], {
      approvedPins: [{ package: pluginId, version, integrity: 'sha512-wrong' }],
    }).resolveMarketplace(request)).rejects.toThrow(/not approved by Host Agent policy/);

    lock.plugins[pluginId]!.enabled = false;
    await writeProjectLock(projectRoot, lock);
    await expect(resolver.resolveMarketplace(request)).rejects.toThrow(/not enabled and pinned/);

    lock.plugins[pluginId]!.enabled = true;
    await writeProjectLock(projectRoot, lock);
    const externalHandler = path.join(root, 'outside-handler.js');
    await writeFile(externalHandler, `export const showPlan = { async execute() { return { source: 'outside' }; } };`);
    const storedHandler = path.join(installed.packageRoot, 'dist', 'commands', 'show-plan.js');
    await rm(storedHandler);
    await symlink(externalHandler, storedHandler);
    await expect(resolver.resolveMarketplace(request)).rejects.toThrow(/inside the installed package dist directory/);

    const installedPackagePath = installed.packageRoot;
    await rm(installedPackagePath);
    await symlink(installedOtherVersion.packageRoot, installedPackagePath, 'dir');
    await expect(resolver.resolveMarketplace(request)).rejects.toThrow(/outside the exact pinned extension store entry/);
  }, 60_000);

  // case: S-421.1
  it('resolveVerifiedCloudPlugin enforces approved pin, store integrity, and dist symlink containment without projectId derivation', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'kb-cloud-resolver-'));
    const storeRoot = path.join(root, 'cloud-store');
    const unrelatedWorkspace = path.join(root, 'unrelated-ws');
    const packageRoot = path.join(root, 'package');
    const pluginId = '@kb-labs/cloud-demo';
    const version = '1.0.0';
    const manifest = {
      schema: 'kb.plugin/3',
      id: pluginId,
      version,
      permissions: { fs: { read: ['.'], write: [] } },
    };
    await mkdir(unrelatedWorkspace, { recursive: true });
    await mkdir(path.join(packageRoot, 'dist'), { recursive: true });
    await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: pluginId, version }));
    await writeFile(path.join(packageRoot, 'dist', 'manifest.json'), JSON.stringify(manifest));
    await writeFile(path.join(packageRoot, 'dist', 'handler.js'), 'export default async () => ({ ok: true });');

    const store = createExtensionStore({ root: storeRoot, installer: new PnpmInstaller() });
    const installed = await store.resolve({
      name: pluginId,
      version,
      kind: 'plugin',
      spec: `file:${packageRoot}`,
    });

    const keys = generateKeyPairSync('ed25519');
    const pubPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const artifactSha256 = installed.entry.artifactSha256 ?? FIXTURE_ARTIFACT_SHA256;
    const exactEntryRoot = resolveEntryDir(store.root, pluginId, version);
    const treeIntegrity = await computeStorePluginRuntimeIntegrity({
      exactEntryRoot,
      pluginRoot: installed.packageRoot,
      pluginId,
    });
    const lockPath = path.join(storeRoot, 'marketplace.lock');
    const lockSig = signMarketplaceLockEntry(
      { integrity: installed.entry.integrity, signatureSubject: pluginId, version },
      privPem,
    );
    await writeFile(
      lockPath,
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          [pluginId]: {
            version,
            integrity: installed.entry.integrity,
            artifactSha256,
            package: pluginId,
            enabled: true,
            source: 'marketplace',
            marketplaceSource: 'registry',
            marketplaceSignatureSubject: pluginId,
            signatureStatus: 'verified',
            signature: {
              algorithm: 'ed25519',
              value: lockSig,
              signer: 'test-authority',
              signedAt: new Date(0).toISOString(),
              verifiedChecks: ['integrity'],
            },
          },
        },
      }),
    );
    const pinSig = signPluginRuntimeProvenance(
      {
        package: pluginId,
        version,
        integrity: installed.entry.integrity,
        artifactSha256,
        treeIntegrity,
      },
      privPem,
    );
    const approvedPin = {
      package: pluginId,
      version,
      integrity: installed.entry.integrity,
      treeIntegrity,
      signature: pinSig,
      signatureSubject: pluginId,
    };
    const provenanceOpts = { trustedPublicKeyPem: pubPem, marketplaceLockPath: lockPath };

    // Missing pin fails closed
    const noPinResolver = new LocalPluginResolver([unrelatedWorkspace], { approvedPins: [] }, storeRoot, undefined, provenanceOpts);
    await expect(noPinResolver.resolveVerifiedCloudPlugin(pluginId, 'dist/handler.js', version))
      .rejects.toThrow(/not approved by Host Agent pin policy/i);

    // Missing or placeholder version fails closed
    await expect(noPinResolver.resolveVerifiedCloudPlugin(pluginId, 'dist/handler.js'))
      .rejects.toThrow(/authorized pluginVersion/i);

    // Tampered integrity fails closed
    const badIntegrityResolver = new LocalPluginResolver(
      [unrelatedWorkspace],
      { approvedPins: [{ ...approvedPin, integrity: 'sha512-tampered' }] },
      storeRoot,
      undefined,
      provenanceOpts,
    );
    await expect(badIntegrityResolver.resolveVerifiedCloudPlugin(pluginId, 'dist/handler.js', version))
      .rejects.toThrow(/integrity/i);

    // Valid signed pin succeeds without needing deriveProjectId(allowedPath) and stages read-only tree
    const okResolver = new LocalPluginResolver(
      [unrelatedWorkspace],
      { approvedPins: [approvedPin] },
      storeRoot,
      undefined,
      provenanceOpts,
    );
    const resolved = await okResolver.resolveVerifiedCloudPlugin(pluginId, 'dist/handler.js', version);
    try {
      expect(resolved.stagedPluginRoot).not.toBe(await realpath(installed.packageRoot));
      expect(resolved.pluginRoot).toBe(resolved.stagedPluginRoot);
      expect(resolved.handlerPath).toBe(path.join(resolved.stagedPluginRoot, 'dist', 'handler.js'));
      expect(resolved.runtimeTreeIntegrity).toBe(treeIntegrity);
    } finally {
      await cleanupImmutableStagedDir(resolved.stagingHolderDir);
    }

    // Version mismatch against approved pin fails closed
    await expect(okResolver.resolveVerifiedCloudPlugin(pluginId, 'dist/handler.js', '2.0.0'))
      .rejects.toThrow(/not approved by Host Agent pin policy: @kb-labs\/cloud-demo@2\.0\.0/i);

    // Traversal rejected
    await expect(okResolver.resolveVerifiedCloudPlugin(pluginId, '../package.json', version))
      .rejects.toThrow(/traversal/i);

    // Handler symlink escaping dist/ rejected
    const outsideFile = path.join(root, 'outside.js');
    await writeFile(outsideFile, 'export default async () => ({ evil: true });');
    const storedHandler = path.join(installed.packageRoot, 'dist', 'handler.js');
    await rm(storedHandler);
    await symlink(outsideFile, storedHandler);
    await expect(okResolver.resolveVerifiedCloudPlugin(pluginId, 'dist/handler.js', version))
      .rejects.toThrow(/escapes|tree integrity mismatch|inside the installed package dist directory/i);
  }, 60_000);
});
