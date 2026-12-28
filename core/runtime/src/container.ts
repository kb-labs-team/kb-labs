/**
 * @module @kb-labs/core-runtime/container
 * Platform DI container.
 */

import { withTransientEventBus } from '@kb-labs/core-platform';
import type {
  IAnalytics,
  IVectorStore,
  ILLM,
  IEmbeddings,
  ICache,
  IConfig,
  IStorage,
  ILogger,
  IEventBus,
  IInvoke,
  IWorkflowEngine,
  IJobScheduler,
  ICronManager,
  IResourceManager,
  ILogReader,
  ILogPersistence,
  ILogBuffer,
  INotifier,
  RawMiddlewareDecl,
} from '@kb-labs/core-platform';
import type { ExecutionBackend } from '@kb-labs/plugin-execution-factory';
import type { IAnalyticsReadHost, IActivityHost } from '@kb-labs/core-platform';
import type { IDocumentDatabase, IKVStore, IProcessExecutor, IWebSocketHostOperations } from '@kb-labs/core-platform/adapters';

import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import type { EnvironmentManager } from './environment-manager.js';
import type { WorkspaceManager } from './workspace-manager.js';
import type { SnapshotManager } from './snapshot-manager.js';
import type { RunExecutor } from './run-executor.js';
import type { RunOrchestrator } from './run-orchestrator.js';

import {
  NoOpWorkflowEngine,
  NoOpJobScheduler,
  NoOpCronManager,
  NoOpResourceManager,
} from '@kb-labs/core-platform/noop';
import { ConsoleLogger } from '@kb-labs/core-platform/inmemory';

import { HybridLogReader } from './services/hybrid-log-reader.js';
import { getAdapterStatusFor } from './adapter-status.js';

/**
 * Core adapter types (known at compile time).
 * These are the primary adapters that plugins see.
 */
export interface CoreAdapterTypes {
  analytics: IAnalytics;
  vectorStore: IVectorStore;
  llm: ILLM;
  embeddings: IEmbeddings;
  cache: ICache;
  config: IConfig;
  storage: IStorage;
  logger: ILogger;
  eventBus: IEventBus;
  invoke: IInvoke;
  documentDatabase: IDocumentDatabase;
  kvStore: IKVStore;
  notifier: INotifier;
}

/**
 * Names of all core adapters.
 * Use this type instead of raw strings when referencing adapters —
 * it stays in sync with CoreAdapterTypes automatically.
 *
 * @example
 * ```typescript
 * import type { CoreAdapterName } from '@kb-labs/core-runtime';
 *
 * function requiresLLM(name: CoreAdapterName) { ... }
 * requiresLLM('llm');      // ✅
 * requiresLLM('unknown');  // ❌ compile error
 * ```
 */
export type CoreAdapterName = keyof CoreAdapterTypes;

/**
 * Non-adapter metadata stored alongside adapters in the container.
 * Separate from CoreAdapterTypes to keep adapter and metadata concerns apart.
 */
export interface ContainerMetadataTypes {
  _middlewareDecls: RawMiddlewareDecl[];
}

/**
 * All adapter types (core + extensions + metadata).
 * Extensions can be any type, not known at compile time.
 */
export type AdapterTypes = CoreAdapterTypes & ContainerMetadataTypes & {
  [key: string]: unknown;
};

/**
 * Platform lifecycle phase.
 */
export type PlatformLifecyclePhase =
  | 'start'
  | 'ready'
  | 'beforeShutdown'
  | 'shutdown';

/**
 * Platform lifecycle event context.
 */
export interface PlatformLifecycleContext {
  phase: PlatformLifecyclePhase;
  cwd?: string;
  reason?: string;
  error?: unknown;
  metadata?: Record<string, unknown>;
}

/**
 * Platform lifecycle hooks.
 */
export interface PlatformLifecycleHooks {
  onStart?(context: PlatformLifecycleContext): void | Promise<void>;
  onReady?(context: PlatformLifecycleContext): void | Promise<void>;
  onBeforeShutdown?(context: PlatformLifecycleContext): void | Promise<void>;
  onShutdown?(context: PlatformLifecycleContext): void | Promise<void>;
  onError?(
    error: unknown,
    phase: PlatformLifecyclePhase,
    context: PlatformLifecycleContext
  ): void | Promise<void>;
}

/**
 * Platform DI container.
 * Provides access to all platform services through lazy-loaded getters.
 */
export class PlatformContainer {
  private adapters = new Map<string, unknown>();
  private ownedResources: Array<{ id: string; resource: object }> = [];
  private ownedResourceSet = new Set<object>();
  private lifecycleHooks = new Map<string, PlatformLifecycleHooks>();
  private initialized = false;
  private assembled = false;
  private shutdownPromise?: Promise<void>;

  private static readonly DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;

  constructor() {
    // Bootstrap logger: callers (including `initPlatform()` itself) start
    // logging from the very first instruction, well before the loader has
    // had a chance to install a real logger or run its fallback pass.
    // Seeding ConsoleLogger here keeps `platform.logger` non-undefined at
    // all times. Loader's fallback pass either records this default as
    // `mode: 'inmemory'` or replaces it with a configured logger and
    // records `mode: 'real'`.
    this.adapters.set('logger', new ConsoleLogger());
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ADAPTERS (replaceable via kb.config.json)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Set an adapter instance.
   *
   * Supports both core adapters (type-safe) and extension adapters (generic).
   *
   * @example
   * ```typescript
   * // Core adapter (type-safe)
   * platform.setAdapter('logger', pinoLogger); // Type: ILogger
   *
   * // Extension adapter (requires explicit type)
   * platform.setAdapter('logRingBuffer', ringBuffer); // Type: LogRingBufferAdapter
   * ```
   *
   * @param key - Adapter key
   * @param instance - Adapter instance
   */
  setAdapter(key: '_middlewareDecls', instance: RawMiddlewareDecl[]): void;
  setAdapter<K extends keyof CoreAdapterTypes>(key: K, instance: CoreAdapterTypes[K]): void;
  setAdapter<T = unknown>(key: string, instance: T): void;
  setAdapter(key: string, instance: unknown): void {
    this.trackOwnedResource(key, instance);
    this.adapters.set(key, key === 'eventBus' && instance ? withTransientEventBus(instance as IEventBus) : instance);
  }

  private trackOwnedResource(id: string, resource: unknown): void {
    if (!resource || (typeof resource !== 'object' && typeof resource !== 'function')) {
      return;
    }
    const obj = resource as object;
    if (this.ownedResourceSet.has(obj)) {
      return;
    }
    this.ownedResourceSet.add(obj);
    this.ownedResources.push({ id, resource: obj });
  }

  /**
   * Get an adapter instance.
   *
   * Two overloads:
   * 1. Core adapters (logger, db, etc.) - type-safe, returns typed instance
   * 2. Extension adapters (logRingBuffer, logPersistence, etc.) - generic, requires explicit type
   *
   * @example
   * ```typescript
   * // Core adapter (type-safe)
   * const logger = platform.getAdapter('logger'); // ILogger | undefined
   *
   * // Extension adapter (requires explicit type)
   * const buffer = platform.getAdapter<ILogRingBuffer>('logRingBuffer');
   * ```
   *
   * @param key - Adapter key
   */
  getAdapter(key: '_middlewareDecls'): RawMiddlewareDecl[] | undefined;
  getAdapter<K extends keyof CoreAdapterTypes>(key: K): CoreAdapterTypes[K] | undefined;
  getAdapter<T = unknown>(key: string): T | undefined;
  getAdapter(key: string): unknown | undefined {
    return this.adapters.get(key);
  }

  /**
   * Check if an adapter is explicitly configured (not using fallback).
   *
   * @example
   * ```typescript
   * // Core adapter
   * if (platform.hasAdapter('logger')) { ... }
   *
   * // Extension adapter
   * if (platform.hasAdapter('logRingBuffer')) { ... }
   * ```
   *
   * @param key - Adapter key
   */
  hasAdapter<K extends keyof CoreAdapterTypes>(key: K): boolean;
  hasAdapter(key: string): boolean;
  hasAdapter(key: string): boolean {
    return this.adapters.has(key);
  }

  /**
   * Check whether a slot is backed by a REAL configured adapter (as
   * opposed to an InMemory or NoOp fallback installed by the loader).
   *
   * Different from `hasAdapter()`, which after the new loader returns
   * `true` for ALL slots — because every slot is filled by either a real
   * adapter, an InMemory fallback, or a NoOp stub. `isReal()` is the
   * version that callers want when they ask "did the operator configure
   * this?" (e.g. resource broker decides whether to initialize against
   * a real LLM).
   *
   * Backed by the global adapter-status registry. Returns `false` if
   * the registry has no entry for the slot yet (i.e. before
   * `initPlatform()` has run).
   *
   * @param slot - Core adapter slot name
   */
  isReal<K extends CoreAdapterName>(slot: K): boolean;
  isReal(slot: string): boolean;
  isReal(slot: string): boolean {
    return getAdapterStatusFor(slot as never)?.mode === 'real';
  }

  /**
   * List all adapter names.
   * Useful for debugging and discovery.
   */
  listAdapters(): string[] {
    return Array.from(this.adapters.keys());
  }

  /**
   * Register platform lifecycle hooks.
   * If hooks with this id already exist, they are replaced.
   */
  registerLifecycleHooks(id: string, hooks: PlatformLifecycleHooks): void {
    this.lifecycleHooks.set(id, hooks);
  }

  /**
   * Unregister platform lifecycle hooks by id.
   */
  unregisterLifecycleHooks(id: string): void {
    this.lifecycleHooks.delete(id);
  }

  /**
   * List registered lifecycle hook ids.
   */
  listLifecycleHookIds(): string[] {
    return Array.from(this.lifecycleHooks.keys());
  }

  /**
   * Emit lifecycle phase to registered hooks.
   */
  async emitLifecyclePhase(
    phase: PlatformLifecyclePhase,
    context: Omit<PlatformLifecycleContext, 'phase'> = {}
  ): Promise<void> {
    const event: PlatformLifecycleContext = { phase, ...context };
    const hookEntries = Array.from(this.lifecycleHooks.entries());

    for (const [hookId, hooks] of hookEntries) {
      let phaseHandler: ((ctx: PlatformLifecycleContext) => void | Promise<void>) | undefined;
      switch (phase) {
        case 'start':
          phaseHandler = hooks.onStart;
          break;
        case 'ready':
          phaseHandler = hooks.onReady;
          break;
        case 'beforeShutdown':
          phaseHandler = hooks.onBeforeShutdown;
          break;
        case 'shutdown':
          phaseHandler = hooks.onShutdown;
          break;
      }

      if (!phaseHandler) {
        continue;
      }

      try {
        await phaseHandler(event);
      } catch (hookError) {
        this.logger.warn('Platform lifecycle hook failed', {
          hookId,
          phase,
          error: hookError instanceof Error ? hookError.message : String(hookError),
        });

        if (hooks.onError) {
          try {
            await hooks.onError(hookError, phase, event);
          } catch (onErrorFailure) {
            this.logger.warn('Platform lifecycle onError hook failed', {
              hookId,
              phase,
              error: onErrorFailure instanceof Error ? onErrorFailure.message : String(onErrorFailure),
            });
          }
        }
      }
    }
  }

  /**
   * Emit lifecycle error to registered onError hooks.
   */
  async emitLifecycleError(
    error: unknown,
    phase: PlatformLifecyclePhase,
    context: Omit<PlatformLifecycleContext, 'phase'> = {}
  ): Promise<void> {
    const event: PlatformLifecycleContext = { phase, ...context, error };

    for (const [hookId, hooks] of this.lifecycleHooks.entries()) {
      if (!hooks.onError) {
        continue;
      }

      try {
        await hooks.onError(error, phase, event);
      } catch (onErrorFailure) {
        this.logger.warn('Platform lifecycle onError hook failed', {
          hookId,
          phase,
          error: onErrorFailure instanceof Error ? onErrorFailure.message : String(onErrorFailure),
        });
      }
    }
  }

  /**
   * Check if a service is explicitly configured (not using fallback).
   *
   * @example
   * ```typescript
   * // Core adapter — type-safe, autocomplete works
   * platform.isConfigured('llm');         // ✅
   * platform.isConfigured('vectorStore'); // ✅
   * platform.isConfigured('unknown');     // ❌ compile error
   *
   * // Extension adapter — generic string
   * platform.isConfigured('myCustomAdapter'); // ✅ string overload
   * ```
   *
   * @param service - Adapter/service name
   * @returns true if explicitly configured, false if using NoOp/fallback
   */
  isConfigured<K extends CoreAdapterName>(service: K): boolean;
  isConfigured(service: string): boolean;
  isConfigured(service: string): boolean {
    // Check if it's an adapter
    if (this.adapters.has(service)) {
      return true;
    }
    // Check core features
    if (this.initialized) {
      const coreFeatures = ['workflows', 'jobScheduler', 'cron', 'resources', 'jobs'];
      if (coreFeatures.includes(service)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get all configured adapters, core features, and initialized platform services.
   * Used for validating plugin platform requirements.
   */
  getConfiguredServices(): Set<string> {
    const services = new Set<string>();

    // Adapters
    for (const key of this.adapters.keys()) {
      services.add(key);
    }

    // Core features (always available after init)
    if (this.initialized) {
      services.add('workflows');
      services.add('jobScheduler');
      services.add('cron');
      services.add('resources');
    }

    // Resource broker (if initialized)
    if (this._resourceBroker) {
      services.add('resourceBroker');
    }

    if (this._executionBackend) {
      services.add('executionBackend');
    }

    if (this._environmentManager) {
      services.add('environmentManager');
    }
    if (this._workspaceManager) {
      services.add('workspaceManager');
    }
    if (this._snapshotManager) {
      services.add('snapshotManager');
    }
    if (this._runExecutor) {
      services.add('runExecutor');
    }
    if (this._runOrchestrator) {
      services.add('runOrchestrator');
    }

    return services;
  }

  // ─── Adapter getters ────────────────────────────────────────────────────
  // After `initPlatform()` every slot in ADAPTER_DEFAULTS is guaranteed to
  // be filled — either by a real adapter loaded from kb.config.json, by an
  // InMemory honest fallback, or by a NoOp stub. The loader's
  // `fillAdapterFallbacksAndRecord()` pass enforces this. Getters therefore
  // do not perform their own fallback synthesis: that would create a
  // second source of truth and let stale instances leak across callers.
  // What's actually wired into each slot is queryable via
  // `getAdapterStatus()` from `@kb-labs/core-runtime`.

  /** Analytics adapter. */
  get analytics(): IAnalytics {
    return this.adapters.get('analytics') as IAnalytics;
  }

  /** Vector store adapter. */
  get vectorStore(): IVectorStore {
    return this.adapters.get('vectorStore') as IVectorStore;
  }

  /** LLM adapter. */
  get llm(): ILLM {
    return this.adapters.get('llm') as ILLM;
  }

  /** Embeddings adapter. */
  get embeddings(): IEmbeddings {
    return this.adapters.get('embeddings') as IEmbeddings;
  }

  /** Cache adapter. */
  get cache(): ICache {
    return this.adapters.get('cache') as ICache;
  }

  /** Config adapter. */
  get config(): IConfig {
    return this.adapters.get('config') as IConfig;
  }

  /** Storage adapter. */
  get storage(): IStorage {
    return this.adapters.get('storage') as IStorage;
  }

  /** Logger adapter. */
  get logger(): ILogger {
    return this.adapters.get('logger') as ILogger;
  }

  /** Event bus adapter. */
  get eventBus(): IEventBus {
    return this.adapters.get('eventBus') as IEventBus;
  }

  /** Inter-plugin invocation adapter. */
  get invoke(): IInvoke {
    return this.adapters.get('invoke') as IInvoke;
  }

  /** Host-owned Activity RPC endpoint. */
  get analyticsReadHost(): IAnalyticsReadHost | undefined {
    return this.adapters.get('analyticsReadHost') as IAnalyticsReadHost | undefined;
  }

  get activityHost(): IActivityHost | undefined {
    return this.adapters.get('activityHost') as IActivityHost | undefined;
  }

  /** Document database adapter. */
  get documentDatabase(): IDocumentDatabase {
    return this.adapters.get('documentDatabase') as IDocumentDatabase;
  }

  /** Durable key-value store adapter. */
  get kvStore(): IKVStore {
    return this.adapters.get('kvStore') as IKVStore;
  }

  /** Notifier adapter. */
  get notifier(): INotifier | undefined {
    return this.adapters.get('notifier') as INotifier | undefined;
  }

  /** Host WebSocket operations used by plugin handler runtime. */
  get websocket(): IWebSocketHostOperations | undefined {
    return this.adapters.get('websocket') as IWebSocketHostOperations | undefined;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SERVICES (derived from adapters, lazy-initialized)
  // ═══════════════════════════════════════════════════════════════════════════

  private _logQueryService?: ILogReader;

  /**
   * Unified log query service.
   * Automatically uses configured backends (logPersistence, logRingBuffer).
   *
   * @example
   * ```typescript
   * // Query logs
   * const result = await platform.logs.query({ level: 'error' });
   *
   * // Get log by ID
   * const log = await platform.logs.getById('log-123');
   *
   * // Full-text search
   * const results = await platform.logs.search('authentication failed');
   *
   * // Subscribe to real-time stream
   * const unsubscribe = platform.logs.subscribe((log) => console.log(log));
   * ```
   */
  get logs(): ILogReader {
    if (!this._logQueryService) {
      const persistence = this.getAdapter<ILogPersistence>('logPersistence');
      const buffer = this.logger.getLogBuffer?.() ?? this.getAdapter<ILogBuffer>('logRingBuffer');

      this._logQueryService = new HybridLogReader(persistence, buffer);
    }
    return this._logQueryService!;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CORE FEATURES (built-in, initialized during platform init)
  // ═══════════════════════════════════════════════════════════════════════════

  private _workflows?: IWorkflowEngine;
  private _jobs?: IJobScheduler;
  private _cron?: ICronManager;
  private _resources?: IResourceManager;
  private _resourceBroker?: IResourceBroker;
  private _executionBackend?: ExecutionBackend;
  private _environmentManager?: EnvironmentManager;
  private _workspaceManager?: WorkspaceManager;
  private _snapshotManager?: SnapshotManager;
  private _runExecutor?: RunExecutor;
  private _runOrchestrator?: RunOrchestrator;

  /** Workflow engine (throws if not initialized) */
  get workflows(): IWorkflowEngine {
    if (!this._workflows) {
      // Return NoOp if not initialized for graceful degradation
      return new NoOpWorkflowEngine();
    }
    return this._workflows;
  }

  /** Job scheduler (throws if not initialized) */
  get jobs(): IJobScheduler {
    if (!this._jobs) {
      return new NoOpJobScheduler();
    }
    return this._jobs;
  }

  /** Cron manager (throws if not initialized) */
  get cron(): ICronManager {
    if (!this._cron) {
      return new NoOpCronManager();
    }
    return this._cron;
  }

  /** Resource manager (throws if not initialized) */
  get resources(): IResourceManager {
    if (!this._resources) {
      return new NoOpResourceManager();
    }
    return this._resources;
  }

  /**
   * Resource broker for rate limiting, queueing, and retry.
   * @throws Error if not initialized
   */
  get resourceBroker(): IResourceBroker {
    if (!this._resourceBroker) {
      throw new Error('ResourceBroker not initialized. Call initPlatform() first.');
    }
    return this._resourceBroker;
  }

  /**
   * Check if resource broker is initialized.
   */
  get hasResourceBroker(): boolean {
    return this._resourceBroker !== undefined;
  }

  /** Platform-owned process executor. Never exposed through governed plugin adapters. */
  get processExecutor(): IProcessExecutor | undefined {
    return this.getAdapter<IProcessExecutor>('processExecutor');
  }

  /**
   * Initialize core features.
   * Called internally by initPlatform().
   */
  initCoreFeatures(
    workflows: IWorkflowEngine,
    jobs: IJobScheduler,
    cron: ICronManager,
    resources: IResourceManager,
    options?: { markInitialized?: boolean }
  ): void {
    this._workflows = workflows;
    this._jobs = jobs;
    this._cron = cron;
    this._resources = resources;
    if (options?.markInitialized !== false) {
      this.initialized = true;
    }
  }

  /**
   * Mark platform as fully initialized (called by initPlatform after assembly completes).
   * @internal
   */
  markInitialized(): void {
    this.initialized = true;
  }

  /**
   * Mark platform as assembled (called by initPlatform after assembly hook runs).
   * @internal
   */
  markAssembled(): void {
    this.assembled = true;
  }

  /**
   * True once assemblePlatform() has been applied via the assemblyHook.
   * Adapters in an unassembled platform lack rate limiting, analytics wrapping,
   * LLM router, and PII redaction.
   */
  get isAssembled(): boolean {
    return this.assembled;
  }

  /**
   * Initialize resource broker.
   * Called internally by initPlatform().
   */
  initResourceBroker(broker: IResourceBroker): void {
    this._resourceBroker = broker;
    this.trackOwnedResource('resourceBroker', broker);
  }

  /**
   * Initialize execution backend.
   * Called internally by initPlatform() AFTER adapters, BEFORE core features.
   *
   * @param backend - ExecutionBackend instance (from @kb-labs/plugin-execution)
   */
  initExecutionBackend(backend: ExecutionBackend): void {
    if (this._executionBackend) {
      this.logger.warn('ExecutionBackend already initialized, replacing');
    }
    this._executionBackend = backend;
    this.logger.debug('ExecutionBackend initialized', {
      mode: backend.executionMode,
    });
  }

  /**
   * Get execution backend.
   * Returns the initialized backend or throws if not initialized.
   *
   * @throws Error if ExecutionBackend not initialized via initPlatform()
   * @returns ExecutionBackend instance
   */
  get executionBackend(): ExecutionBackend {
    if (!this._executionBackend) {
      throw new Error(
        'ExecutionBackend not initialized. ' +
        'Call initPlatform() with execution config to initialize ExecutionBackend.'
      );
    }
    return this._executionBackend;
  }

  /**
   * Check if execution backend is initialized.
   */
  get hasExecutionBackend(): boolean {
    return !!this._executionBackend;
  }

  /**
   * Initialize orchestration services.
   * Called internally by initPlatform() after ExecutionBackend init.
   */
  initOrchestrationServices(
    environmentManager: EnvironmentManager,
    runExecutor: RunExecutor,
    runOrchestrator: RunOrchestrator
  ): void {
    this._environmentManager = environmentManager;
    this._runExecutor = runExecutor;
    this._runOrchestrator = runOrchestrator;
  }

  /**
   * Initialize infrastructure capability services.
   * Called internally by initPlatform().
   */
  initCapabilityServices(
    workspaceManager: WorkspaceManager,
    snapshotManager: SnapshotManager
  ): void {
    this._workspaceManager = workspaceManager;
    this._snapshotManager = snapshotManager;
  }

  /**
   * Environment manager service.
   * Returns undefined when not initialized (e.g., proxy/minimal platforms).
   */
  get environmentManager(): EnvironmentManager | undefined {
    return this._environmentManager;
  }

  /**
   * Workspace manager service.
   * Returns undefined when not initialized (e.g., proxy/minimal platforms).
   */
  get workspaceManager(): WorkspaceManager | undefined {
    return this._workspaceManager;
  }

  /**
   * Snapshot manager service.
   * Returns undefined when not initialized (e.g., proxy/minimal platforms).
   */
  get snapshotManager(): SnapshotManager | undefined {
    return this._snapshotManager;
  }

  /**
   * Run executor service.
   */
  get runExecutor(): RunExecutor {
    if (!this._runExecutor) {
      throw new Error('RunExecutor not initialized. Call initPlatform() first.');
    }
    return this._runExecutor;
  }

  /**
   * Run orchestrator service.
   */
  get runOrchestrator(): RunOrchestrator {
    if (!this._runOrchestrator) {
      throw new Error(
        'RunOrchestrator not initialized. Call initPlatform() first.'
      );
    }
    return this._runOrchestrator;
  }

  /**
   * Check if platform is initialized.
   */
  get isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Reset platform to initial state.
   * Clears all adapters and core features.
   * Used primarily for testing.
   */
  reset(): void {
    this.adapters.clear();
    this.ownedResources = [];
    this.ownedResourceSet.clear();
    // Re-seed bootstrap logger — same reasoning as the constructor.
    this.adapters.set('logger', new ConsoleLogger());
    this.lifecycleHooks.clear();
    this._workflows = undefined;
    this._jobs = undefined;
    this._cron = undefined;
    this._resources = undefined;
    this._resourceBroker = undefined;
    this._executionBackend = undefined;
    this._environmentManager = undefined;
    this._workspaceManager = undefined;
    this._snapshotManager = undefined;
    this._runExecutor = undefined;
    this._runOrchestrator = undefined;
    this._logQueryService = undefined;
    this.initialized = false;
    this.assembled = false;
    this.shutdownPromise = undefined;
  }

  private async runWithTimeout(
    work: () => Promise<void> | void,
    timeoutMs: number,
    label: string,
  ): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const workPromise = Promise.resolve().then(work);
      // Prevent unhandled rejection if the underlying operation fails after timeout wins.
      workPromise.catch(() => {});
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      });
      await Promise.race([workPromise, timeoutPromise]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  /**
   * Shutdown platform gracefully (idempotent).
   * Closes all resources, stops workers, cleanup with bounded per-step timeouts.
   */
  shutdown(timeoutMs = PlatformContainer.DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    this.shutdownPromise ??= this.runShutdown(timeoutMs);
    return this.shutdownPromise;
  }

  private async runShutdown(timeoutMs: number): Promise<void> {
    await this.emitLifecyclePhase('beforeShutdown', {
      reason: 'platform.shutdown',
      metadata: {
        adapterCount: this.adapters.size,
        hasExecutionBackend: !!this._executionBackend,
      },
    });

    // Shutdown execution backend (closes worker pool)
    if (this._executionBackend) {
      const backend = this._executionBackend;
      try {
        await this.runWithTimeout(() => backend.shutdown(), timeoutMs, 'ExecutionBackend shutdown');
      } catch (error) {
        this.logger.warn('ExecutionBackend shutdown failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (this._environmentManager) {
      const manager = this._environmentManager;
      try {
        await this.runWithTimeout(() => manager.shutdown(), timeoutMs, 'EnvironmentManager shutdown');
      } catch (error) {
        this.logger.warn('EnvironmentManager shutdown failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (this._workspaceManager) {
      const manager = this._workspaceManager;
      try {
        await this.runWithTimeout(() => manager.shutdown(), timeoutMs, 'WorkspaceManager shutdown');
      } catch (error) {
        this.logger.warn('WorkspaceManager shutdown failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (this._snapshotManager) {
      const manager = this._snapshotManager;
      try {
        await this.runWithTimeout(() => manager.shutdown(), timeoutMs, 'SnapshotManager shutdown');
      } catch (error) {
        this.logger.warn('SnapshotManager shutdown failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Drain fire-and-forget logger extensions before closing their adapters.
    try {
      await this.runWithTimeout(() => this.logger.flush(), timeoutMs, 'Logger flush');
    } catch (error) {
      try {
        this.logger.warn('Logger flush failed during shutdown', {
          error: error instanceof Error ? error.message : String(error),
        });
      } catch {
        // Never let a hung/failing logger block adapter teardown.
      }
    }

    // Gracefully close adapters and any raw owned resources (e.g., unwrapped eventBus,
    // raw vectorStore replaced by governance/analytics wrappers, resourceBroker) in
    // reverse registration order, deduplicated by object identity.
    const teardownCandidates: Array<{ id: string; resource: unknown }> = [
      ...Array.from(this.adapters.entries()).reverse().map(([id, resource]) => ({ id, resource })),
      ...[...this.ownedResources].reverse().map(({ id, resource }) => ({ id, resource })),
    ];
    const closedObjects = new Set<object>();

    for (const { id: adapterId, resource: adapter } of teardownCandidates) {
      if (!adapter || adapter === this._executionBackend) {
        continue;
      }
      if (typeof adapter === 'object' || typeof adapter === 'function') {
        const obj = adapter as object;
        if (closedObjects.has(obj)) {
          continue;
        }
        closedObjects.add(obj);
      }

      const candidate = adapter as {
        close?: () => Promise<void> | void;
        dispose?: () => Promise<void> | void;
        shutdown?: () => Promise<void> | void;
      };

      try {
        if (typeof candidate.close === 'function') {
          await this.runWithTimeout(
            () => candidate.close!.call(adapter),
            timeoutMs,
            `Adapter ${adapterId} close`,
          );
        } else if (typeof candidate.dispose === 'function') {
          await this.runWithTimeout(
            () => candidate.dispose!.call(adapter),
            timeoutMs,
            `Adapter ${adapterId} dispose`,
          );
        } else if (typeof candidate.shutdown === 'function') {
          await this.runWithTimeout(
            () => candidate.shutdown!.call(adapter),
            timeoutMs,
            `Adapter ${adapterId} shutdown`,
          );
        }
      } catch (error) {
        try {
          this.logger.warn('Adapter shutdown failed', {
            adapterId,
            error: error instanceof Error ? error.message : String(error),
          });
        } catch {
          // Best-effort logging during shutdown.
        }
      }
    }

    // TODO: Shutdown other resources (workflows, jobs, cron, etc.)
    await this.emitLifecyclePhase('shutdown', {
      reason: 'platform.shutdown',
      metadata: {
        adapterCount: this.adapters.size,
      },
    });
  }
}

/**
 * Cross-realm Symbol for platform singleton.
 *
 * Uses Symbol.for() which creates a GLOBAL symbol that works across:
 * - CJS (require('@kb-labs/core-runtime'))
 * - ESM (import '@kb-labs/core-runtime')
 * - Worker Threads / forked child processes
 *
 * Symbol.for() is the standard way to create cross-realm symbols:
 * - React uses Symbol.for('react.element')
 * - Redux uses Symbol.for('redux.observable')
 * - This is NOT a hack - it's official JavaScript API
 *
 * Storage: We use `process` instead of `globalThis` because:
 * - `globalThis` is DIFFERENT between CJS and ESM module realms
 * - `process` is the ONLY object shared across all module types in Node.js
 * - This ensures true singleton behavior across the entire Node.js process
 */
const PLATFORM_SINGLETON_KEY = Symbol.for('kb.platform');

/**
 * Type augmentation for process to track platform singleton.
 * This makes TypeScript aware of our platform storage.
 */
declare global {
  var __KB_PLATFORM_SINGLETON__: PlatformContainer | undefined;
}

// Helper to access the singleton via Symbol.for()
function getPlatformFromProcess(): PlatformContainer | undefined {
  return (process as NodeJS.Process & Record<symbol, unknown>)[PLATFORM_SINGLETON_KEY] as PlatformContainer | undefined;
}

function setPlatformInProcess(platform: PlatformContainer): void {
  (process as NodeJS.Process & Record<symbol, unknown>)[PLATFORM_SINGLETON_KEY] = platform;
}

/**
 * Global platform container singleton.
 *
 * Uses Symbol.for() + process for TRUE cross-realm singleton:
 * - Works across CJS (CLI bin.cjs) and ESM (sandbox workers)
 * - All worker threads share the same process object
 * - Each Docker container gets its own process (correct isolation!)
 *
 * This ensures:
 * ✅ One QdrantVectorStore instance per Node.js process
 * ✅ One Logger instance per Node.js process
 * ✅ One Analytics adapter per Node.js process
 * ✅ All sandbox workers share adapters (resource efficiency)
 * ✅ Docker containers are isolated (security for paranoid mode)
 */
export const platform: PlatformContainer = (() => {
  // Check if singleton already exists
  const existing = getPlatformFromProcess();

  if (existing && typeof existing.setAdapter === 'function' && typeof existing.getAdapter === 'function') {
    return existing;
  }

  // Create new singleton and store in process
  const newPlatform = new PlatformContainer();
  setPlatformInProcess(newPlatform);
  return newPlatform;
})();
