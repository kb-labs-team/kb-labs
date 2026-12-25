/**
 * LocalPluginResolver — resolves pluginId → local handler path on Workspace Agent.
 *
 * Scans workspacePaths for plugin manifests, caches the mapping.
 * Workspace Agent owns path resolution — Platform sends pluginId, not paths.
 *
 * Security:
 * - Paths validated against allowedPaths
 * - No '..' or symlink escape
 * - handlerRef normalized and resolved relative to pluginRoot
 *
 * @see ADR-0017: Workspace Agent Architecture (INV-1: plugin executes where files are)
 */

import { resolve, normalize, join, sep, basename, isAbsolute } from 'node:path';
import { readdir, readFile, stat, lstat, realpath } from 'node:fs/promises';
import { openCatalog } from '@kb-labs/core-registry';
import { createExtensionStore, resolveEntryDir } from '@kb-labs/core-extension-store';
import { canonicalizeProjectPath, deriveProjectId } from '@kb-labs/core-project-registry';
import { getHandlerPermissions, isManifestV3, type ManifestV3, type MarketplaceLock, type PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import { resolveCliHandlerPath } from '@kb-labs/core-platform';
import {
  buildPluginRuntimeProvenancePayload,
  cleanupImmutableStagedDir,
  isSha256Sri,
  parseTrustedEd25519PublicKey,
  stageImmutablePluginRuntimeTree,
  verifyEd25519Signature,
  verifyPluginInMarketplaceLock,
} from '../provenance.js';

export interface ResolvedPlugin {
  pluginRoot: string;
  handlerPath: string;
}

export interface PluginInventoryEntry {
  id: string;
  version: string;
  root: string;
}

export interface MarketplaceExecutionRequest {
  projectId: string;
  pluginId: string;
  commandPath: string;
  requestId: string;
  executionId: string;
  input: unknown;
}

export interface ResolvedCloudPlugin extends ResolvedPlugin {
  exactEntryRoot: string;
  sourcePluginRoot: string;
  relativeHandlerPath: string;
  stagingHolderDir: string;
  stagedPluginRoot: string;
  runtimeTreeIntegrity: string;
}

export interface HostMarketplacePolicy {
  approvedPins: Array<{
    package: string;
    version: string;
    integrity: string;
    treeIntegrity?: string;
    signature?: string;
    signatureSubject?: string;
  }>;
}

export interface CloudProvenanceOptions {
  trustedPublicKeyPem?: string;
  marketplaceLockPath?: string;
}

export interface ResolvedMarketplaceExecution extends ResolvedPlugin {
  descriptor: PluginContextDescriptor;
  projectRoot: string;
}

interface ManifestEntry {
  id: string;
  version: string;
  root: string;
}

export class LocalPluginResolver {
  private cache = new Map<string, ManifestEntry>();
  private scanned = false;

  constructor(
    private readonly allowedPaths: string[],
    private readonly marketplacePolicy: HostMarketplacePolicy = { approvedPins: [] },
    private readonly extensionStoreRoot?: string,
    private readonly projectRootsById?: Readonly<Record<string, string>>,
    private readonly provenanceOptions?: CloudProvenanceOptions,
  ) {}

  private async resolveVerifiedStoreEntry(
    pluginId: string,
    version: string,
    integrity: string,
  ): Promise<{ pluginRoot: string; exactEntryRoot: string; manifest: ManifestV3 }> {
    const store = createExtensionStore(
      this.extensionStoreRoot ? { root: this.extensionStoreRoot } : undefined,
    );
    const stored = await store.lookup({
      name: pluginId,
      version,
      expectedIntegrity: integrity,
    });
    if (!stored || stored.entry.kind !== 'plugin' || stored.entry.name !== pluginId || stored.entry.version !== version) {
      throw new Error(`Pinned Marketplace plugin is not present in the local extension store: ${pluginId}@${version}`);
    }
    const expectedEntryDir = resolveEntryDir(store.root, pluginId, version);
    const expectedEntryInfo = await lstat(expectedEntryDir);
    if (!expectedEntryInfo.isDirectory() || expectedEntryInfo.isSymbolicLink()) {
      throw new Error('Marketplace store entry is not a canonical directory');
    }
    const storeEntriesRoot = await realpath(store.entriesDir);
    const exactEntryRoot = join(storeEntriesRoot, basename(expectedEntryDir));
    if (await realpath(expectedEntryDir) !== exactEntryRoot
      || resolve(stored.entryDir) !== resolve(expectedEntryDir)
      || await realpath(stored.entryDir) !== exactEntryRoot) {
      throw new Error('Marketplace store entry does not match the exact pinned version directory');
    }
    const metadataPath = join(expectedEntryDir, 'entry.json');
    const metadataInfo = await lstat(metadataPath);
    if (!metadataInfo.isFile() || metadataInfo.isSymbolicLink()
      || await realpath(metadataPath) !== join(exactEntryRoot, 'entry.json')) {
      throw new Error('Marketplace store metadata is not inside the exact pinned version directory');
    }
    const manifest = stored.entry.manifest;
    if (!manifest || !isManifestV3(manifest) || manifest.id !== pluginId || manifest.version !== version) {
      throw new Error(`Stored plugin manifest does not match the project pin: ${pluginId}@${version}`);
    }
    const pluginRoot = await realpath(stored.packageRoot);
    if (!pluginRoot.startsWith(exactEntryRoot + sep)) {
      throw new Error('Marketplace package root is outside the exact pinned extension store entry');
    }
    return { pluginRoot, exactEntryRoot, manifest };
  }

  /**
   * Resolve an approved, Ed25519-signed, fully staged cloud plugin directly
   * from the extension store without trusting local store metadata as
   * provenance or tying lookup to `deriveProjectId(allowedPath)` (`P0-6`).
   */
  async resolveVerifiedCloudPlugin(
    pluginId: string,
    handlerRef: string,
    expectedVersion?: string,
  ): Promise<ResolvedCloudPlugin> {
    if (!pluginId.trim() || !handlerRef.trim()) {
      throw new Error('Verified cloud plugin execution requires non-empty pluginId and handlerRef');
    }
    const normalizedExpectedVersion = expectedVersion?.trim();
    if (!normalizedExpectedVersion || normalizedExpectedVersion === '0.0.0') {
      throw new Error(
        `Verified cloud plugin execution requires an authorized pluginVersion for "${pluginId}"`,
      );
    }

    const matchingPins = this.marketplacePolicy.approvedPins.filter(
      (pin) =>
        pin.package === pluginId &&
        pin.version === normalizedExpectedVersion &&
        Boolean(pin.integrity?.trim()),
    );
    const uniquePinKeys = new Set(
      matchingPins.map(
        (pin) =>
          `${pin.version}\0${pin.integrity}\0${pin.treeIntegrity ?? ''}\0${pin.signature ?? ''}`,
      ),
    );
    if (uniquePinKeys.size === 0) {
      throw new Error(
        `Cloud plugin is not approved by Host Agent pin policy: ${pluginId}@${normalizedExpectedVersion}`,
      );
    }
    if (uniquePinKeys.size > 1) {
      throw new Error(
        `Cloud plugin pin policy is ambiguous for package: ${pluginId}@${normalizedExpectedVersion}`,
      );
    }
    const pin = matchingPins[0]!;

    if (
      handlerRef.includes('\0') ||
      handlerRef.includes('\\') ||
      isAbsolute(handlerRef)
    ) {
      throw new Error(`Invalid handlerRef (path traversal): ${handlerRef}`);
    }
    const normalized = normalize(handlerRef);
    if (
      normalized === '.' ||
      normalized.startsWith('..') ||
      normalized.includes(`..${sep}`) ||
      isAbsolute(normalized)
    ) {
      throw new Error(`Invalid handlerRef (path traversal): ${handlerRef}`);
    }

    const publicKeyPem =
      this.provenanceOptions?.trustedPublicKeyPem?.trim() ||
      process.env.KB_TRUSTED_ARTIFACT_PUBLIC_KEY?.trim() ||
      '';
    const trustedKey = parseTrustedEd25519PublicKey(publicKeyPem);

    // Zero fallback to local store metadata: require explicit signed treeIntegrity.
    if (!isSha256Sri(pin.treeIntegrity)) {
      throw new Error(
        `Verified cloud plugin requires an approved sha256 treeIntegrity digest in pin policy for ${pluginId}@${pin.version}`,
      );
    }
    const pinSignature = pin.signature?.trim();
    if (!pinSignature) {
      throw new Error(
        `Verified cloud plugin requires an Ed25519 signature in pin policy for ${pluginId}@${pin.version}`,
      );
    }

    const store = createExtensionStore(
      this.extensionStoreRoot ? { root: this.extensionStoreRoot } : undefined,
    );
    const lockPath =
      this.provenanceOptions?.marketplaceLockPath?.trim() ||
      process.env.KB_MARKETPLACE_LOCK_PATH?.trim() ||
      join(this.extensionStoreRoot ?? store.root, 'marketplace.lock');

    const lockEntry = await verifyPluginInMarketplaceLock(
      lockPath,
      pluginId,
      pin.version,
      pin.integrity,
      trustedKey,
    );

    verifyEd25519Signature(
      buildPluginRuntimeProvenancePayload({
        package: pluginId,
        version: pin.version,
        integrity: pin.integrity,
        artifactSha256: lockEntry.artifactSha256,
        treeIntegrity: pin.treeIntegrity,
      }),
      pinSignature,
      trustedKey,
      `approvedPluginPin ${pluginId}@${pin.version}`,
    );

    const { pluginRoot, exactEntryRoot } = await this.resolveVerifiedStoreEntry(
      pluginId,
      pin.version,
      pin.integrity,
    );

    const staged = await stageImmutablePluginRuntimeTree({
      exactEntryRoot,
      pluginRoot,
      pluginId,
    });
    try {
      if (staged.runtimeTreeIntegrity !== pin.treeIntegrity) {
        throw new Error(
          `Installed plugin tree integrity mismatch for ${pluginId}@${pin.version}: expected ${pin.treeIntegrity}, got ${staged.runtimeTreeIntegrity}`,
        );
      }

      const candidateHandler = resolve(staged.stagedPluginRoot, normalized);
      let distRoot: string;
      let realHandler: string;
      try {
        distRoot = await realpath(resolve(staged.stagedPluginRoot, 'dist'));
        realHandler = await realpath(candidateHandler);
      } catch {
        throw new Error(`Verified cloud plugin handler not found: ${candidateHandler}`);
      }
      const handlerInfo = await stat(realHandler);
      if (
        !distRoot.startsWith(staged.stagedPluginRoot + sep) ||
        !realHandler.startsWith(distRoot + sep) ||
        !handlerInfo.isFile()
      ) {
        throw new Error('Verified cloud plugin handler is not a regular file inside the installed package dist directory');
      }

      const relativeHandlerPath = normalized.split(sep).join('/');
      return {
        pluginRoot: staged.stagedPluginRoot,
        sourcePluginRoot: pluginRoot,
        exactEntryRoot,
        handlerPath: realHandler,
        relativeHandlerPath,
        stagingHolderDir: staged.stagingHolderDir,
        stagedPluginRoot: staged.stagedPluginRoot,
        runtimeTreeIntegrity: staged.runtimeTreeIntegrity,
      };
    } catch (err) {
      await cleanupImmutableStagedDir(staged.stagingHolderDir);
      throw err;
    }
  }

  /** Resolve an approved Marketplace command without installing or trusting client paths. */
  async resolveMarketplace(request: MarketplaceExecutionRequest): Promise<ResolvedMarketplaceExecution> {
    if (!request.projectId || !request.pluginId || !request.commandPath.trim()) {
      throw new Error('Marketplace execution requires projectId, pluginId, and commandPath');
    }

    const matchingRoots: string[] = [];
    for (const configuredPath of this.allowedPaths) {
      try {
        const canonical = await canonicalizeProjectPath(configuredPath);
        if (deriveProjectId(canonical) === request.projectId) {
          matchingRoots.push(canonical);
        }
      } catch {
        // A stale or inaccessible agent workspace cannot authorize execution.
      }
    }
    const uniqueRoots = [...new Set(matchingRoots)];
    if (uniqueRoots.length !== 1) {
      throw new Error(uniqueRoots.length === 0
        ? 'Project is not managed by this Host Agent'
        : 'Project binding is ambiguous on this Host Agent');
    }
    const projectRoot = uniqueRoots[0]!;
    const catalog = await openCatalog(
      { projectRoot },
      { persistSnapshot: false, resolvePlatformVersion: async () => 'host-agent' },
    );
    let lock: MarketplaceLock | null;
    try {
      lock = (await catalog.marketplaceLocks()).get(projectRoot) ?? null;
    } finally {
      await catalog.dispose();
    }
    const pin = lock?.plugins[request.pluginId];
    if (!pin || !pin.enabled || pin.source !== 'marketplace' || pin.package !== request.pluginId || !pin.integrity) {
      throw new Error(`Marketplace plugin is not enabled and pinned in the project: ${request.pluginId}`);
    }
    if (!this.marketplacePolicy.approvedPins.some((approved) => approved.package === request.pluginId
      && approved.version === pin.version && approved.integrity === pin.integrity)) {
      throw new Error(`Marketplace plugin pin is not approved by Host Agent policy: ${request.pluginId}@${pin.version}`);
    }

    const { pluginRoot, manifest } = await this.resolveVerifiedStoreEntry(
      request.pluginId,
      pin.version,
      pin.integrity,
    );
    const commands = manifest.cli?.commands.filter((command) => command.path === request.commandPath) ?? [];
    if (commands.length !== 1) {
      throw new Error(`Marketplace command is missing or ambiguous: ${request.commandPath}`);
    }

    const command = commands[0]!;
    const [handlerReference, exportName] = command.handler.split('#', 2);
    if (!handlerReference || command.handler.split('#').length > 2 || (command.handler.includes('#') && !exportName)) {
      throw new Error(`Marketplace command has an invalid handler declaration: ${request.commandPath}`);
    }
    const resolvedHandler = resolveCliHandlerPath(pluginRoot, command.handler);
    const realHandler = await realpath(resolvedHandler);
    const distRoot = await realpath(resolve(pluginRoot, 'dist'));
    if (!distRoot.startsWith(pluginRoot + sep)
      || !realHandler.startsWith(distRoot + sep)
      || !(await stat(realHandler)).isFile()) {
      throw new Error('Marketplace handler is not a regular file inside the installed package dist directory');
    }

    const input = request.input && typeof request.input === 'object'
      ? request.input as { argv?: unknown; flags?: unknown }
      : {};
    const descriptor: PluginContextDescriptor = {
      hostType: 'cli',
      hostContext: {
        host: 'cli',
        binaryName: 'kb',
        argv: Array.isArray(input.argv) ? input.argv.filter((arg): arg is string => typeof arg === 'string') : [],
        flags: input.flags && typeof input.flags === 'object' && !Array.isArray(input.flags)
          ? input.flags as Record<string, unknown>
          : {},
      },
      permissions: getHandlerPermissions(manifest, 'cli', request.commandPath),
      pluginId: manifest.id,
      pluginVersion: manifest.version,
      handlerId: request.commandPath,
      requestId: request.requestId,
      executionId: request.executionId,
      ...(request.projectId ? { projectId: request.projectId } : {}),
    };
    return {
      pluginRoot,
      handlerPath: exportName ? `${realHandler}#${exportName}` : realHandler,
      projectRoot,
      descriptor,
    };
  }

  /**
   * Resolve pluginId + handlerRef → absolute paths.
   * Scans allowedPaths for manifests on first call (cached).
   * When `projectId` is provided, verifies the resolved plugin belongs to the
   * canonical project root matching `projectId` (`R2-H7`).
   */
  async resolve(
    pluginId: string,
    handlerRef: string,
    projectId?: string,
  ): Promise<ResolvedPlugin> {
    if (!this.scanned) {
      await this.scan();
    }

    let expectedProjectRoot: string | undefined;
    if (typeof projectId === 'string' && projectId.trim() !== '') {
      const targetProjectId = projectId.trim();
      const mappedRoot = this.projectRootsById?.[targetProjectId];
      if (mappedRoot !== undefined) {
        const canonicalMapped = await canonicalizeProjectPath(mappedRoot);
        let insideAllowed = false;
        for (const configuredPath of this.allowedPaths) {
          try {
            const canonicalAllowed = await canonicalizeProjectPath(configuredPath);
            if (canonicalMapped === canonicalAllowed || canonicalMapped.startsWith(canonicalAllowed + sep)) {
              insideAllowed = true;
              break;
            }
          } catch {
            // Ignore inaccessible allowed paths during containment check.
          }
        }
        if (!insideAllowed) {
          throw new Error(
            `Mapped project root escapes allowedPaths for project "${targetProjectId}"`,
          );
        }
        expectedProjectRoot = canonicalMapped;
      } else {
        const matchingRoots: string[] = [];
        for (const configuredPath of this.allowedPaths) {
          try {
            const canonical = await canonicalizeProjectPath(configuredPath);
            if (deriveProjectId(canonical) === targetProjectId) {
              matchingRoots.push(canonical);
            }
          } catch {
            // Stale or inaccessible workspace path cannot satisfy project binding.
          }
        }
        const uniqueRoots = [...new Set(matchingRoots)];
        if (uniqueRoots.length !== 1) {
          throw new Error(
            uniqueRoots.length === 0
              ? `Project is not managed by this Host Agent: ${targetProjectId}`
              : `Project binding is ambiguous on this Host Agent: ${targetProjectId}`,
          );
        }
        expectedProjectRoot = uniqueRoots[0]!;
      }
    }

    const entry = this.cache.get(pluginId);
    if (!entry) {
      throw new Error(`Plugin not found: ${pluginId}. Available: [${[...this.cache.keys()].join(', ')}]`);
    }

    // Validate handlerRef: no traversal
    const normalized = normalize(handlerRef);
    if (normalized.startsWith('..') || normalized.includes(`..${sep}`)) {
      throw new Error(`Invalid handlerRef (path traversal): ${handlerRef}`);
    }

    const handlerPath = resolve(entry.root, normalized);

    // Verify file exists first
    try {
      await stat(handlerPath);
    } catch {
      throw new Error(`Handler file not found: ${handlerPath}`);
    }

    // Ensure resolved path is within pluginRoot (no symlink escape)
    // Use realpath to resolve symlinks on both sides before comparison
    const realHandler = await realpath(handlerPath);
    const realRoot = await realpath(entry.root);
    if (!realHandler.startsWith(realRoot + sep) && realHandler !== realRoot) {
      throw new Error(`Handler path escapes plugin root: ${handlerPath}`);
    }

    if (expectedProjectRoot !== undefined) {
      if (realRoot !== expectedProjectRoot && !realRoot.startsWith(expectedProjectRoot + sep)) {
        throw new Error(
          `Plugin "${pluginId}" is not bound to project "${projectId!.trim()}" on this Host Agent`,
        );
      }
    }

    return { pluginRoot: entry.root, handlerPath };
  }

  /**
   * Return plugin inventory for hello message / discover capability.
   */
  async listPlugins(): Promise<PluginInventoryEntry[]> {
    if (!this.scanned) {
      await this.scan();
    }
    return [...this.cache.values()].map(e => ({
      id: e.id,
      version: e.version,
      root: e.root,
    }));
  }

  /**
   * Force rescan (e.g., after plugin install).
   */
  async rescan(): Promise<void> {
    this.cache.clear();
    this.scanned = false;
    await this.scan();
  }

  /**
   * Scan allowedPaths for plugin manifests.
   * Looks for dist/manifest.json or manifest.json in directories.
   */
  private async scan(): Promise<void> {
    for (const basePath of this.allowedPaths) {
      await this.scanDir(resolve(basePath));
    }
    this.scanned = true;
  }

  private async scanDir(dir: string): Promise<void> {
    // Check if dir itself has a manifest
    await this.tryLoadManifest(dir);

    // Scan subdirectories (one level deep — workspace packages)
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.startsWith('.') || entry === 'node_modules' || entry === 'dist') {
        continue;
      }
      const fullPath = join(dir, entry);
      try {
        const s = await stat(fullPath);
        if (s.isDirectory()) {
          await this.tryLoadManifest(fullPath);

          // Also check packages/ subdirectory (monorepo layout)
          const pkgDir = join(fullPath, 'packages');
          try {
            const pkgEntries = await readdir(pkgDir);
            for (const pkg of pkgEntries) {
              if (pkg.startsWith('.')) { continue; }
              const pkgPath = join(pkgDir, pkg);
              const pkgStat = await stat(pkgPath).catch(() => null);
              if (pkgStat?.isDirectory()) {
                await this.tryLoadManifest(pkgPath);
              }
            }
          } catch {
            // no packages/ dir — skip
          }
        }
      } catch {
        continue;
      }
    }
  }

  private async tryLoadManifest(dir: string): Promise<void> {
    // Try dist/manifest.json first (built), then manifest.json (source)
    for (const manifestPath of [join(dir, 'dist', 'manifest.json'), join(dir, 'manifest.json')]) {
      try {
        const raw = await readFile(manifestPath, 'utf-8');
        const manifest = JSON.parse(raw) as { id?: string; version?: string; schema?: string };

        if (manifest.id && manifest.version) {
          this.cache.set(manifest.id, {
            id: manifest.id,
            version: manifest.version,
            root: dir,
          });
          return;
        }
      } catch {
        // no manifest here — continue
      }
    }
  }
}
