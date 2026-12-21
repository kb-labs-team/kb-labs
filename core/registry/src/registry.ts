/**
 * @module @kb-labs/core-registry/registry
 * EntityRegistry — the single entry point that all services use.
 *
 * Replaces both PluginRegistry (cli-core) and CliAPIImpl (cli-api).
 */

import * as path from 'node:path';
import type { ManifestV3 } from '@kb-labs/plugin-contracts';
import type {
  IEntityRegistry,
  IEntityRegistryWriter,
  EntityEntry,
  EntityRef,
  EntityFilter,
  EntityKind,
  DiagnosticEvent,
  RegistrySnapshot,
  RegistryDiff,
  PluginBrief,
  OpenAPISpec,
  StudioRegistry,
  SystemHealthSnapshot,
  SystemHealthOptions,
  DiagnosticReport,
  CatalogAdapter,
  DiscoveryResult,
} from '@kb-labs/plugin-contracts';
import { DiscoveryManager, extractEntityKinds, computePackageIntegrity, captureFilesystemObservations, hashDiscoveryFingerprint } from '@kb-labs/core-discovery';
import type { DiscoveredPlugin } from '@kb-labs/plugin-contracts';
import { EntityCatalog } from './catalog/entity-catalog.js';
import { resolveCatalogAdapters } from './adapters.js';
import { SnapshotManager } from './snapshot/snapshot-manager.js';
import { HealthAggregator, resetGitInfoCache } from './health/health-aggregator.js';
import { generateOpenAPISpec } from './generators/openapi-spec.js';
import { generateStudioRegistry } from './generators/studio-registry.js';
import { buildDiagnosticReport } from './diagnostics/reporter.js';
import {
  enablePlugin as enablePluginState,
  disablePlugin as disablePluginState,
} from './state/plugin-state.js';
import type {
  RegistryOptions,
} from './types.js';

export class EntityRegistry implements IEntityRegistry, IEntityRegistryWriter {
  private readonly root: string;
  private readonly discoveryManager: DiscoveryManager;
  private readonly snapshotMgr: SnapshotManager;
  private readonly health: HealthAggregator;
  private readonly catalog = new EntityCatalog();

  private plugins: DiscoveredPlugin[] = [];
  private manifests = new Map<string, ManifestV3>();
  private diagnosticEvents: DiagnosticEvent[] = [];
  private discoveryResultValue!: DiscoveryResult;
  private adapterEntries = new Map<string, CatalogAdapter>();
  private attemptedPluginCount = 0;
  private snapshotObservationFingerprint = '';
  private snapshotObservations: RegistrySnapshot['observations'] = [];
  private changeListeners: Array<(diff: RegistryDiff) => void> = [];
  private rev = 0;
  private initialized = false;

  constructor(private readonly opts: RegistryOptions) {
    this.root = opts.root ?? process.cwd();

    this.discoveryManager = new DiscoveryManager({
      root: this.root,
      platformRoot: opts.platformRoot,
      scope: opts.scope,
      verifyIntegrity: opts.verifyIntegrity,
    });

    this.snapshotMgr = new SnapshotManager({
      root: this.root,
      requestIdentity: this.discoveryManager.requestIdentity,
      ttlMs: opts.cache?.ttlMs,
      cache: opts.cache?.adapter,
      cacheSnapshotKey: opts.cache?.snapshotKey,
      persistSnapshot: opts.persistSnapshot,
    });

    this.health = new HealthAggregator({
      getSnapshot: () => this.snapshot(),
      listPlugins: () => this.listPlugins(),
      getManifest: (id) => this.manifests.get(id),
      root: this.root,
      resolvePlatformVersion: opts.resolvePlatformVersion,
      healthContributors: opts.healthContributors ?? [],
    });
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  async initialize(): Promise<void> {
    // Try loading from snapshot first (fast path)
    const cached = await this.snapshotMgr.load();
    if (
      cached && !cached.stale && !cached.corrupted && cached.manifests.length > 0
      // A snapshot written before discovery recorded scope/origin cannot restore them.
      && cached.manifests.every(e => typeof e.origin === 'string' && typeof e.scope === 'string')
    ) {
      const captured = await captureFilesystemObservations(() => resolveCatalogAdapters(this.discoveryManager, this.opts.platformRoot ?? this.root, {
        workspaceAdapters: this.opts.workspaceAdapters,
      }));
      this.applySnapshot(cached);
      this.discoveryResultValue = {
        plugins: cached.manifests.map((entry) => ({
          id: entry.pluginId,
          version: entry.manifest.version,
          packageRoot: entry.pluginRoot,
          packageName: entry.packageName,
          scope: entry.scope,
          origin: entry.origin,
          manifestPath: entry.manifestPath,
          manifestKind: entry.manifestKind,
          source: entry.source,
          provides: extractEntityKinds(entry.manifest),
        })),
        manifests: new Map(cached.manifests.map((entry) => [entry.pluginId, entry.manifest])),
        failures: [],
        diagnostics: cached.diagnostics ?? [],
        observations: cached.observations,
        requestIdentity: cached.requestIdentity,
        fingerprint: cached.inputFingerprint,
      };
      this.adapterEntries = captured.result;
      this.initialized = true;
      return;
    }

    // Full discovery
    await this.refresh();
    this.initialized = true;
  }

  async refresh(): Promise<void> {
    const oldPlugins = new Map(this.plugins.map(p => [p.id, p]));

    const captured = await captureFilesystemObservations(async () => {
      const result = await this.discoveryManager.discover();
      const adapterEntries = await resolveCatalogAdapters(this.discoveryManager, this.opts.platformRoot ?? this.root, {
        workspaceAdapters: this.opts.workspaceAdapters,
      });
      return { result, adapterEntries };
    });
    const result = {
      ...captured.result.result,
      observations: captured.observations,
      requestIdentity: this.discoveryManager.requestIdentity,
      fingerprint: hashDiscoveryFingerprint(this.discoveryManager.requestIdentity, captured.observations),
    };
    this.discoveryResultValue = result;
    this.adapterEntries = captured.result.adapterEntries;
    this.plugins = result.plugins;
    this.manifests = result.manifests;
    this.diagnosticEvents = result.diagnostics;

    if (process.env.KB_DEBUG === 'true') {
      const diagLine = JSON.stringify({
        event: 'kb.diag.discovery',
        v: 1,
        data: {
          loaded: result.plugins.map(p => ({ id: p.id, version: p.version, source: p.source.kind })),
          skipped: result.diagnostics
            .filter(d => d.severity === 'error' || d.severity === 'warning')
            .map(d => ({ code: d.code, message: d.message, pluginId: d.context?.pluginId })),
        },
        ts: Date.now(),
      });
      process.stdout.write(diagLine + '\n');
    }
    // Track total attempted (loaded + failed) for accurate diagnostic reports
    const failedCount = result.diagnostics.filter(
      e => e.severity === 'error' && e.context?.pluginId,
    ).length;
    this.attemptedPluginCount = result.plugins.length + failedCount;
    this.rev++;

    // Rebuild entity catalog
    this.catalog.rebuild(this.plugins, this.manifests);

    this.snapshotObservationFingerprint = result.fingerprint;
    this.snapshotObservations = result.observations;
    await this.snapshotMgr.persist(this.buildSnapshot());

    // Notify listeners
    const diff = this.computeDiff(oldPlugins);
    if (diff.added.length > 0 || diff.removed.length > 0 || diff.changed.length > 0) {
      for (const cb of this.changeListeners) {
        try { cb(diff); } catch { /* listener error is non-fatal */ }
      }
    }
  }

  async dispose(): Promise<void> {
    this.changeListeners = [];
    resetGitInfoCache();
  }

  // =========================================================================
  // Plugin-level API
  // =========================================================================

  listPlugins(): PluginBrief[] {
    return this.plugins.map(p => ({
      id: p.id,
      version: p.version,
      source: p.source,
      display: p.display,
    }));
  }

  getManifest(pluginId: string): ManifestV3 | null {
    return this.manifests.get(pluginId) ?? null;
  }

  getOpenAPISpec(pluginId: string): OpenAPISpec | null {
    const manifest = this.manifests.get(pluginId);
    if (!manifest?.rest?.routes?.length) {return null;}
    return generateOpenAPISpec(manifest);
  }

  getStudioRegistry(): StudioRegistry {
    return generateStudioRegistry(this.listPlugins(), this.manifests);
  }

  // =========================================================================
  // Entity Catalog
  // =========================================================================

  queryEntities(filter: EntityFilter): EntityEntry[] {
    return this.catalog.query(filter);
  }

  getEntity(ref: EntityRef): EntityEntry | null {
    return this.catalog.get(ref);
  }

  getEntityKinds(): EntityKind[] {
    return this.catalog.getKinds();
  }

  // =========================================================================
  // Snapshot
  // =========================================================================

  snapshot(): RegistrySnapshot {
    if (this.plugins.length === 0 && !this.initialized) {
      return this.snapshotMgr.createEmpty();
    }
    return this.buildSnapshot();
  }

  discovery(): DiscoveryResult {
    return this.discoveryResultValue;
  }

  adapters(): ReadonlyMap<string, CatalogAdapter> {
    return this.adapterEntries;
  }

  marketplaceLocks() {
    return this.discoveryManager.getMarketplaceLocks();
  }

  computePackageIntegrity(packageRoot: string): Promise<string> {
    return computePackageIntegrity(packageRoot);
  }

  discoveryObservationFingerprinter() {
    return async (roots: readonly string[]) => {
      const [platformRoot, projectRoot] = roots;
      return new DiscoveryManager({ root: projectRoot ?? platformRoot, platformRoot }).discover().then(result => result.fingerprint);
    };
  }

  findStoredPluginPackageForRestPrefix(requestedPrefix: string, basePath: string): Promise<string | undefined> {
    return this.discoveryManager.findStoredPluginPackageForRestPrefix(requestedPrefix, basePath);
  }

  onChange(cb: (diff: RegistryDiff) => void): () => void {
    this.changeListeners.push(cb);
    return () => {
      this.changeListeners = this.changeListeners.filter(l => l !== cb);
    };
  }

  // =========================================================================
  // Health & Diagnostics
  // =========================================================================

  async getSystemHealth(opts?: SystemHealthOptions): Promise<SystemHealthSnapshot> {
    return this.health.getSystemHealth(opts);
  }

  getDiagnostics(): DiagnosticReport {
    return buildDiagnosticReport(
      this.diagnosticEvents,
      this.attemptedPluginCount,
      this.plugins.length,
    );
  }

  // =========================================================================
  // State
  // =========================================================================

  async enablePlugin(pluginId: string): Promise<void> {
    const target = await this.resolvePluginStateTarget(pluginId);
    await enablePluginState(target.root, target.packageId, target.scope);
  }

  async disablePlugin(pluginId: string): Promise<void> {
    const target = await this.resolvePluginStateTarget(pluginId);
    await disablePluginState(target.root, target.packageId, target.scope);
  }

  private async resolvePluginStateTarget(pluginId: string): Promise<{ root: string; scope: 'platform' | 'project'; packageId: string }> {
    const platformRoot = this.opts.platformRoot ?? this.root;
    const sharedRoot = path.resolve(platformRoot) === path.resolve(this.root);
    const locks = await this.marketplaceLocks();
    const findEntry = (root: string) => {
      const lock = locks.get(root);
      return Object.entries(lock?.plugins ?? {}).find(([id, entry]) =>
        id === pluginId || (entry.source !== 'local' && entry.package === pluginId));
    };

    if (!sharedRoot) {
      const projectEntry = findEntry(this.root);
      if (projectEntry) {return { root: this.root, scope: 'project', packageId: projectEntry[0] };}
    }
    const platformEntry = findEntry(platformRoot);
    if (platformEntry) {return { root: platformRoot, scope: 'platform', packageId: platformEntry[0] };}

    // Keep the historical error path for unknown IDs; an entry that is
    // currently disabled is still found above through the lock snapshot.
    return { root: platformRoot, scope: 'platform', packageId: pluginId };
  }

  // =========================================================================
  // Private
  // =========================================================================

  private buildSnapshot(): RegistrySnapshot {
    const generatedAt = new Date().toISOString();
    const ttlMs = this.opts.cache?.ttlMs ?? 60_000;
    const manifests = this.snapshotManifests();

    return {
      schema: 'kb.registry/2',
      rev: this.rev,
      version: String(this.rev),
      generatedAt,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      ttlMs,
      partial: false,
      stale: false,
      source: { cwd: this.root },
      plugins: this.plugins.map(p => ({
        id: p.id,
        version: p.version,
        source: p.source,
      })),
      manifests,
      observations: this.snapshotObservations,
      requestIdentity: this.discoveryManager.requestIdentity,
      diagnostics: this.diagnosticEvents,
      inputFingerprint: this.snapshotObservationFingerprint,
      ts: Date.now(),
    };
  }

  private snapshotManifests(): RegistrySnapshot['manifests'] {
    return this.plugins
      .filter(p => this.manifests.has(p.id))
      .map(p => ({
        pluginId: p.id,
        manifest: this.manifests.get(p.id)!,
        pluginRoot: p.packageRoot,
        source: p.source,
        packageName: p.packageName,
        scope: p.scope,
        origin: p.origin,
        manifestPath: p.manifestPath,
        manifestKind: p.manifestKind,
      }));
  }

  private applySnapshot(snap: RegistrySnapshot): void {
    this.rev = snap.rev;
    this.snapshotObservationFingerprint = snap.inputFingerprint;
    this.snapshotObservations = snap.observations;
    this.manifests.clear();
    this.plugins = [];

    for (const entry of snap.manifests) {
      // Validate required fields before applying
      if (!entry.pluginId || !entry.manifest?.id || !entry.manifest?.version) {
        continue;
      }
      this.manifests.set(entry.pluginId, entry.manifest);
      this.plugins.push({
        id: entry.pluginId,
        version: entry.manifest.version,
        packageRoot: entry.pluginRoot,
        packageName: entry.packageName,
        scope: entry.scope,
        origin: entry.origin,
        manifestPath: entry.manifestPath,
        manifestKind: entry.manifestKind,
        source: entry.source,
        display: entry.manifest.display
          ? { name: entry.manifest.display.name, description: entry.manifest.display.description }
          : undefined,
        provides: [],
      });
    }

    this.attemptedPluginCount = this.plugins.length;
    this.diagnosticEvents = snap.diagnostics ?? [];
    this.catalog.rebuild(this.plugins, this.manifests);
  }

  private computeDiff(oldPlugins: Map<string, DiscoveredPlugin>): RegistryDiff {
    const added: PluginBrief[] = [];
    const removed: PluginBrief[] = [];
    const changed: PluginBrief[] = [];
    const newIds = new Set(this.plugins.map(p => p.id));

    for (const p of this.plugins) {
      const brief: PluginBrief = { id: p.id, version: p.version, source: p.source, display: p.display };
      const old = oldPlugins.get(p.id);
      if (!old) { added.push(brief); continue; }
      if (old.version !== p.version) { changed.push(brief); }
    }

    for (const [id, old] of oldPlugins) {
      if (!newIds.has(id)) {
        removed.push({ id, version: old.version, source: old.source, display: old.display });
      }
    }

    return { added, removed, changed };
  }
}
