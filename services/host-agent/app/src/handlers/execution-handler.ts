/**
 * ExecutionHandler — capability handler for plugin execution on Workspace Agent.
 *
 * Receives ExecutionRequest from Platform (via Gateway WS call),
 * executes plugin handler locally using plugin-runtime with proxy platform.
 *
 * Flow:
 *   Platform → Gateway → WS call(adapter:'execution', method:'execute')
 *   → ExecutionHandler.handle()
 *   → LocalPluginResolver.resolve(pluginId) → local path
 *   → createProxyPlatform(GatewayTransport) → proxy LLM/cache/etc
 *   → runInProcess(descriptor, proxyPlatform, handlerPath, input)
 *   → plugin handler executes (npm packages work natively)
 *   → result → WS response → Gateway → Platform
 *
 * Security:
 * - Paths validated via LocalPluginResolver (no traversal, no escape)
 * - Plugin allowlist enforcement
 * - Execution journal for idempotency (at-most-once)
 * - Timeout via AbortSignal
 *
 * @see ADR-0017: Workspace Agent Architecture
 * @see ADR-0053: Delivery Semantics
 */

import { lstat, mkdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CapabilityCall } from '@kb-labs/host-agent-contracts';
import type { GatewayTransport } from '@kb-labs/host-agent-core';
import {
  createBoundedRedactingLineCapture,
  type IEnvironmentProvider,
  type ILogger,
} from '@kb-labs/core-platform';
import type { ExecutionLogAttemptProof, LogExportPolicy } from '../log-contracts.js';
import { createAttemptScopedLogger, type HostLogShipper } from '../log-shipper.js';
import { createProxyPlatform, type ITransport, type PlatformContainer } from '@kb-labs/core-runtime';
import { runInProcess, runInSubprocess } from '@kb-labs/plugin-runtime';
import {
  assertContainerNetworkPermissionsSupported,
  containerUnavailableError,
  createContainerExecutionSpec,
  requireAttachedEnvironmentProvider,
  StdioExecutionTransport,
} from '@kb-labs/plugin-execution-factory/construct';
const DOCKER_ENV_ADAPTER_PKG = '@kb-labs/adapters-environment-docker';

async function loadDockerEnvironmentProvider(config: {
  defaultImage?: string;
  runtimeCommand: string[];
}): Promise<IEnvironmentProvider> {
  try {
    const mod = (await import(DOCKER_ENV_ADAPTER_PKG)) as {
      createAdapter: (cfg: { defaultImage?: string; runtimeCommand: string[] }) => IEnvironmentProvider;
    };
    return mod.createAdapter(config);
  } catch (err) {
    throw containerUnavailableError(err);
  }
}

import { noopUI } from '@kb-labs/plugin-contracts';
import type { PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import { isDigestPinnedContainerImage } from '../enroll.js';
import {
  buildRunnerProvenancePayload,
  cleanupImmutableStagedDir,
  isSha256Sri,
  parseTrustedEd25519PublicKey,
  stageImmutableBootstrapDir,
  stageImmutablePlatformDir,
  verifyEd25519Signature,
  verifyWorkspaceMarketplaceLockConsistency,
} from '../provenance.js';
import { LocalPluginResolver, type PluginInventoryEntry } from './local-plugin-resolver.js';

export { isDigestPinnedContainerImage };

// ── Types ──

interface ExecutionRequest {
  executionId: string;
  pluginId: string;
  handlerRef: string;
  exportName?: string;
  input: unknown;
  descriptor: PluginContextDescriptor;
  timeoutMs?: number;
  workspaceDir?: string;
  dispatchAttemptId?: string;
  leaseId?: string;
  leaseEpoch?: number;
  workspaceMode?: 'sticky' | 'clean-ref' | 'none';
  workspaceRevision?: string;
  logExportPolicy?: LogExportPolicy;
  logExportPermitUntil?: number;
}

interface JournalEntry {
  status: 'started' | 'completed';
  result?: unknown;
  error?: string;
  startedAt: number;
}

export interface ExecutionHandlerOptions {
  gatewayTransport: GatewayTransport;
  allowedPaths: string[];
  executionMode: 'in-process' | 'subprocess' | 'container';
  hostType?: 'local' | 'cloud';
  timeoutMs: number;
  allowedPlugins?: string[];
  environmentProvider?: IEnvironmentProvider;
  containerImage?: string;
  approvedPluginPins?: Array<{
    package: string;
    version: string;
    integrity: string;
    treeIntegrity?: string;
    signature?: string;
    signatureSubject?: string;
  }>;
  trustedPublicKeyPem?: string;
  runtimeProvenanceSignature?: string;
  platformIntegrity?: string;
  marketplaceLockPath?: string;
  extensionStoreRoot?: string;
  platformRoot?: string;
  runtimeBootstrapIntegrity?: string;
  projectRootsById?: Readonly<Record<string, string>>;
  logShipper?: HostLogShipper;
  localLogger?: ILogger;
  getActiveSecrets?: () => readonly string[];
}

// ── Constants ──

const JOURNAL_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CLOUD_CONTAINER_REQUIRED_MESSAGE =
  'Cloud host agents require execution.mode="container" for OS-level plugin isolation; "in-process" and "subprocess" are forbidden on cloud nodes.';

// ── Handler ──

export class ExecutionHandler {
  private pluginResolver: LocalPluginResolver;
  private journal = new Map<string, JournalEntry>();
  private journalCleanupTimer: ReturnType<typeof setInterval>;
  private pinnedBootstrapIntegrity: string | undefined;

  constructor(private readonly opts: ExecutionHandlerOptions) {
    if (opts.hostType === 'cloud' && opts.executionMode !== 'container') {
      throw new Error(CLOUD_CONTAINER_REQUIRED_MESSAGE);
    }
    this.pluginResolver = new LocalPluginResolver(
      opts.allowedPaths,
      { approvedPins: opts.approvedPluginPins ?? [] },
      opts.extensionStoreRoot,
      opts.projectRootsById,
      {
        trustedPublicKeyPem: opts.trustedPublicKeyPem,
        marketplaceLockPath: opts.marketplaceLockPath,
      },
    );

    // Periodic journal cleanup
    this.journalCleanupTimer = setInterval(() => this.cleanupJournal(), JOURNAL_TTL_MS);
  }

  /** Stop background tasks */
  stop(): void {
    clearInterval(this.journalCleanupTimer);
  }

  /** Capability call dispatcher */
  async handle(call: CapabilityCall, signal?: AbortSignal): Promise<unknown> {
    switch (call.method) {
      case 'execute':
        return this.execute(call.args[0] as ExecutionRequest, signal);
      case 'discover':
        return this.discover();
      default:
        throw new Error(`Unknown execution method: ${call.method}`);
    }
  }

  /** Return plugin inventory */
  private async discover(): Promise<PluginInventoryEntry[]> {
    return this.pluginResolver.listPlugins();
  }

  /** Execute a plugin handler locally */
  private async execute(request: ExecutionRequest, externalSignal?: AbortSignal): Promise<unknown> {
    const { executionId, pluginId, handlerRef, input, descriptor, timeoutMs, workspaceDir } = request;

    // Build attempt-scoped logger BEFORE descriptor checks, plugin resolution, or staging
    // so pre-execution failures are correlated to the exact lease or dispatch attempt.
    const attempt: ExecutionLogAttemptProof | undefined =
      typeof request.leaseId === 'string' &&
      request.leaseId.length > 0 &&
      typeof request.leaseEpoch === 'number'
        ? {
            mode: 'lease',
            executionId,
            leaseId: request.leaseId,
            epoch: request.leaseEpoch,
          }
        : typeof request.dispatchAttemptId === 'string' && request.dispatchAttemptId.length > 0
          ? {
              mode: 'ws-dispatch',
              executionId,
              dispatchAttemptId: request.dispatchAttemptId,
            }
          : undefined;
    if (this.opts.logShipper && attempt) {
      this.opts.logShipper.setExecutionPermit(attempt, {
        policy: request.logExportPolicy ?? 'local-only',
        permitUntil: request.logExportPermitUntil ?? 0,
      });
    }
    const attemptLogger = createAttemptScopedLogger({
      shipper: this.opts.logShipper,
      attempt,
      localLogger: this.opts.localLogger,
      getActiveSecrets: this.opts.getActiveSecrets,
      workspaceMode: request.workspaceMode,
      workspaceRevision: request.workspaceRevision,
      executionIsolation: this.opts.executionMode,
      defaultComponent: 'execution-handler',
    });

    // 1. Idempotency check (at-most-once for mutating, ADR-0053)
    const existing = this.journal.get(executionId);
    if (existing) {
      if (existing.status === 'completed') {
        if (existing.error) {
          throw new Error(existing.error);
        }
        return existing.result;
      }
      throw new Error(`Execution ${executionId} already in progress`);
    }
    this.journal.set(executionId, { status: 'started', startedAt: Date.now() });

    // 2. Fail closed on forbidden isolation modes before touching workspace state.
    if (this.opts.hostType === 'cloud' && this.opts.executionMode !== 'container') {
      this.journal.delete(executionId);
      throw new Error(CLOUD_CONTAINER_REQUIRED_MESSAGE);
    }

    // 3. Plugin allowlist check
    if (this.opts.allowedPlugins && this.opts.allowedPlugins.length > 0) {
      if (!this.opts.allowedPlugins.includes(pluginId)) {
        this.journal.delete(executionId);
        throw new Error(`Plugin not allowed: ${pluginId}`);
      }
    }

    // 3. Validate descriptor and preserve Gateway-authorized caller & projectId (`H9`).
    if (!descriptor || typeof descriptor !== 'object') {
      this.journal.delete(executionId);
      throw new Error(`Missing PluginContextDescriptor for execution ${executionId}`);
    }
    const effectiveHostType: 'local' | 'cloud' = this.opts.hostType ?? 'local';
    if (
      effectiveHostType === 'cloud' &&
      (!descriptor.permissions || typeof descriptor.permissions !== 'object' || Array.isArray(descriptor.permissions))
    ) {
      this.journal.delete(executionId);
      throw new Error(`Missing required descriptor.permissions for cloud execution ${executionId}`);
    }
    const normalizedDescriptor: PluginContextDescriptor = {
      ...descriptor,
      executionHostType: effectiveHostType,
      permissions:
        effectiveHostType === 'cloud'
          ? descriptor.permissions!
          : (descriptor.permissions ?? {
              fs: { read: ['.'], write: ['.'] },
              network: { fetch: [] },
              env: { read: [] },
              platform: { llm: true, cache: true },
            }),
      ...(descriptor.projectId !== undefined ? { projectId: descriptor.projectId } : {}),
      ...(descriptor.caller !== undefined ? { caller: descriptor.caller } : {}),
    };

    // 4. Preserve #exportName / request.exportName and resolve handler file locally
    const hashParts = handlerRef.split('#');
    if (hashParts.length > 2 || (hashParts.length === 2 && !hashParts[1]?.trim())) {
      this.journal.delete(executionId);
      throw new Error(`Invalid handlerRef export syntax: ${handlerRef}`);
    }
    const rawHandlerRef = hashParts[0]!;
    const inlineExportName = hashParts[1]?.trim() || undefined;
    const requestedExportName = request.exportName?.trim() || undefined;
    if (inlineExportName && requestedExportName && inlineExportName !== requestedExportName) {
      this.journal.delete(executionId);
      throw new Error('Conflicting handlerRef export suffix and exportName');
    }
    const effectiveExportName = requestedExportName ?? inlineExportName;

    let resolvedBase: {
      pluginRoot: string;
      sourcePluginRoot?: string;
      handlerPath: string;
      stagingHolderDir?: string;
    };
    try {
      if (effectiveHostType === 'cloud') {
        // Validate runner image digest & explicit bootstrap digest BEFORE staging cloud plugin
        // so misconfigured nodes fail fast without creating temp staging directories.
        const containerImage =
          this.opts.containerImage?.trim() ||
          process.env.KB_PLUGIN_CONTAINER_IMAGE?.trim() ||
          undefined;
        if (!containerImage || !isDigestPinnedContainerImage(containerImage)) {
          throw new Error(
            'Cloud container execution requires a digest-pinned containerImage (@sha256:<64-hex>).',
          );
        }
        const configuredBootstrapIntegrity =
          this.opts.runtimeBootstrapIntegrity?.trim() ||
          process.env.KB_RUNTIME_BOOTSTRAP_INTEGRITY?.trim() ||
          undefined;
        if (!isSha256Sri(configuredBootstrapIntegrity)) {
          throw new Error(
            'Cloud container execution requires an explicit trusted runtimeBootstrapIntegrity (sha256-<base64>).',
          );
        }
      }
      resolvedBase = effectiveHostType === 'cloud'
        ? await this.pluginResolver.resolveVerifiedCloudPlugin(
            pluginId,
            rawHandlerRef,
            normalizedDescriptor.pluginVersion,
          )
        : await this.pluginResolver.resolve(pluginId, rawHandlerRef, normalizedDescriptor.projectId);
    } catch (err) {
      this.journal.delete(executionId);
      attemptLogger.error('Pre-execution validation or plugin resolution failed', err instanceof Error ? err : new Error(String(err)), {
        reasonCode: 'pre_execution_failed',
      });
      if (this.opts.logShipper && attempt) {
        await this.opts.logShipper.flushAttempt(attempt).catch(() => {});
      }
      throw err;
    }
    const resolved = {
      pluginRoot: resolvedBase.pluginRoot,
      sourcePluginRoot: resolvedBase.sourcePluginRoot,
      baseHandlerPath: resolvedBase.handlerPath,
      handlerPath: effectiveExportName
        ? `${resolvedBase.handlerPath}#${effectiveExportName}`
        : resolvedBase.handlerPath,
      exportName: effectiveExportName,
      stagingHolderDir: resolvedBase.stagingHolderDir,
    };

    // Guard everything after plugin staging — including createProxyPlatform() — so
    // staged plugin directories are ALWAYS cleaned up even on initialization failure.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let onExternalAbort: (() => void) | undefined;
    try {
      // 5. Create proxy platform (LLM/Cache/etc → GatewayTransport → Platform)
      const proxyPlatform = await createProxyPlatform({
        transport: this.opts.gatewayTransport as unknown as ITransport,
        logger: attemptLogger,
      });

      // 6. Setup timeout linked to any external lease-renewal AbortSignal.
      const effectiveTimeout = timeoutMs ?? this.opts.timeoutMs;
      controller = new AbortController();
      onExternalAbort = (): void => controller!.abort(externalSignal?.reason);
      if (externalSignal?.aborted) {
        controller.abort(externalSignal.reason);
      } else if (externalSignal) {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
      timer = setTimeout(() => controller!.abort(), effectiveTimeout);

      attemptLogger.info(`Starting plugin execution (${this.opts.executionMode})`, {
        operation: 'execution.start',
      });

      // 7. Execute plugin handler — mode determines isolation level
      const result = this.opts.executionMode === 'container'
        ? await this.executeInContainer(executionId, resolved, normalizedDescriptor, input, proxyPlatform, controller.signal, workspaceDir)
        : this.opts.executionMode === 'subprocess'
          ? await this.executeInSubprocess(resolved, normalizedDescriptor, input, proxyPlatform, effectiveTimeout, controller.signal, attemptLogger)
          : await this.executeInProcess(resolved, normalizedDescriptor, input, proxyPlatform, controller.signal);

      attemptLogger.info('Plugin execution completed', {
        operation: 'execution.complete',
      });

      // 8. Record success in journal
      this.journal.set(executionId, {
        status: 'completed',
        result: result,
        startedAt: this.journal.get(executionId)!.startedAt,
      });

      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      attemptLogger.error(
        'Plugin execution failed',
        err instanceof Error ? err : new Error(message),
        { operation: 'execution.failed', reasonCode: 'execution_failed' },
      );

      // Record error in journal
      this.journal.set(executionId, {
        status: 'completed',
        error: message,
        startedAt: this.journal.get(executionId)!.startedAt,
      });

      throw err;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onExternalAbort) {
        externalSignal?.removeEventListener('abort', onExternalAbort);
      }
      if (this.opts.logShipper && attempt) {
        await this.opts.logShipper.flushAttempt(attempt).catch(() => {});
      }
      await cleanupImmutableStagedDir(resolved.stagingHolderDir);
    }
  }

  /**
   * In-process execution (trust mode) — fast, no isolation.
   * Plugin runs in same process as Workspace Agent daemon.
   */
  private async executeInProcess(
    resolved: { pluginRoot: string; handlerPath: string },
    descriptor: PluginContextDescriptor,
    input: unknown,
    proxyPlatform: PlatformContainer,
    signal: AbortSignal,
  ): Promise<unknown> {
    const result = await runInProcess({
      descriptor,
      platform: proxyPlatform,
      ui: noopUI,
      handlerPath: resolved.handlerPath,
      input,
      signal,
      cwd: resolved.pluginRoot,
    });
    return result.data;
  }

  /**
   * Subprocess execution (balanced mode) — sandboxed, separate process.
   *
   * Flow:
   *   1. runInSubprocess starts the shared framed stdio channel
   *   2. Platform RPC frames dispatch through proxyPlatform → GatewayTransport → WS → Platform
   *   3. Subprocess applies sandbox patches and returns its result over the same stream
   */
  private async executeInSubprocess(
    resolved: { pluginRoot: string; handlerPath: string },
    descriptor: PluginContextDescriptor,
    input: unknown,
    proxyPlatform: PlatformContainer,
    timeoutMs: number,
    signal: AbortSignal,
    attemptLogger: ILogger,
  ): Promise<unknown> {
    const getSecrets = () => this.opts.getActiveSecrets?.() ?? [];
    const stdoutCapture = createBoundedRedactingLineCapture(
      (line) => attemptLogger.info(line, { stream: 'stdout' }),
      { getSecrets },
    );
    const stderrCapture = createBoundedRedactingLineCapture(
      (line) => attemptLogger.error(line, undefined, { stream: 'stderr' }),
      { getSecrets },
    );
    try {
      const result = await runInSubprocess({
        descriptor,
        platform: proxyPlatform,
        handlerPath: resolved.handlerPath,
        input,
        timeoutMs,
        signal,
        cwd: resolved.pluginRoot,
        environment: {
          KB_EXECUTION_HOST_TYPE: this.opts.hostType ?? 'local',
        },
        onLog: (event) => {
          if (event.stream === 'stderr') {
            stderrCapture.write(`${event.message}\n`);
          } else {
            stdoutCapture.write(`${event.message}\n`);
          }
        },
      });
      return result.data;
    } finally {
      stdoutCapture.flush();
      stderrCapture.flush();
    }
  }

  /**
   * Container execution (OS-isolated mode) — mandatory for cloud nodes.
   *
   * Flow:
   *   1. Validate network permissions against container policy
   *   2. Ensure attached IEnvironmentProvider (injected or Docker adapter)
   *   3. Reserve & start container with createContainerExecutionSpec policy
   *   4. Drive execution via StdioExecutionTransport
   *   5. Always destroy container in finally
   */
  private async executeInContainer(
    executionId: string,
    resolved: { pluginRoot: string; sourcePluginRoot?: string; baseHandlerPath: string; handlerPath: string; exportName?: string; stagingHolderDir?: string },
    normalizedDescriptor: PluginContextDescriptor,
    input: unknown,
    proxyPlatform: PlatformContainer,
    signal: AbortSignal,
    requestedWorkspaceDir?: string,
  ): Promise<unknown> {
    assertContainerNetworkPermissionsSupported(normalizedDescriptor.permissions);

    const containerImage =
      this.opts.containerImage?.trim() ||
      process.env.KB_PLUGIN_CONTAINER_IMAGE?.trim() ||
      undefined;
    const useDefaultDockerProvider = !this.opts.environmentProvider;

    if (this.opts.hostType === 'cloud') {
      if (!containerImage || !isDigestPinnedContainerImage(containerImage)) {
        throw new Error(
          'Cloud container execution requires a digest-pinned containerImage (@sha256:<64-hex>).',
        );
      }
    }

    const configuredBootstrapIntegrity =
      this.opts.runtimeBootstrapIntegrity?.trim() ||
      process.env.KB_RUNTIME_BOOTSTRAP_INTEGRITY?.trim() ||
      undefined;
    if (this.opts.hostType === 'cloud') {
      if (!isSha256Sri(configuredBootstrapIntegrity)) {
        throw new Error(
          'Cloud container execution requires an explicit trusted runtimeBootstrapIntegrity (sha256-<base64>).',
        );
      }
    }

    let bootstrapStagingHolderDir: string | undefined;
    let platformStagingHolderDir: string | undefined;
    let runtimeBootstrapDir: string | undefined;
    let verifiedBootstrapIntegrity: string | undefined;
    let hasExecutionError = false;

    try {
      if (
        this.opts.hostType === 'cloud' ||
        useDefaultDockerProvider ||
        configuredBootstrapIntegrity !== undefined
      ) {
        const bootstrapFilePath = createRequire(import.meta.url).resolve('@kb-labs/plugin-runtime/sandbox/bootstrap');
        const stagedBootstrap = await stageImmutableBootstrapDir(
          bootstrapFilePath,
          configuredBootstrapIntegrity,
        );
        bootstrapStagingHolderDir = stagedBootstrap.stagingHolderDir;
        verifiedBootstrapIntegrity = stagedBootstrap.actualIntegrity;
        if (this.pinnedBootstrapIntegrity && stagedBootstrap.actualIntegrity !== this.pinnedBootstrapIntegrity) {
          throw new Error(
            `Runtime bootstrap integrity changed during handler lifetime: expected ${this.pinnedBootstrapIntegrity}, got ${stagedBootstrap.actualIntegrity}`,
          );
        }
        this.pinnedBootstrapIntegrity = stagedBootstrap.actualIntegrity;
        if (this.opts.hostType === 'cloud' || useDefaultDockerProvider) {
          runtimeBootstrapDir = stagedBootstrap.stagedBootstrapDir;
        }
      }

      const rawPlatformRoot =
        this.opts.platformRoot?.trim() ||
        process.env.KB_PLATFORM_ROOT?.trim() ||
        undefined;
      let canonicalPlatformRoot: string | undefined;
      let verifiedPlatformIntegrity: string | undefined;
      if (rawPlatformRoot) {
        const expectedPlatformIntegrity =
          this.opts.platformIntegrity?.trim() ||
          process.env.KB_PLATFORM_INTEGRITY?.trim() ||
          undefined;
        if (this.opts.hostType === 'cloud') {
          if (!isSha256Sri(expectedPlatformIntegrity)) {
            throw new Error(
              'Cloud container execution with platformRoot requires an explicit sha256 platformIntegrity digest.',
            );
          }
          // Stage an immutable read-only copy of platformRoot and verify the *staged* bytes
          // so host-side mutations after verification cannot alter `/kb-platform` (`P0-6`).
          const stagedPlatform = await stageImmutablePlatformDir(
            rawPlatformRoot,
            expectedPlatformIntegrity,
          );
          platformStagingHolderDir = stagedPlatform.stagingHolderDir;
          canonicalPlatformRoot = stagedPlatform.stagedPlatformDir;
          verifiedPlatformIntegrity = stagedPlatform.actualIntegrity;
        } else {
          const platformStat = await lstat(rawPlatformRoot);
          if (!platformStat.isDirectory() || platformStat.isSymbolicLink()) {
            throw new Error(`platformRoot must be a non-symlink directory: ${rawPlatformRoot}`);
          }
          canonicalPlatformRoot = await realpath(rawPlatformRoot);
        }
      }

      const workspacePath = await this.resolveWorkspacePath(
        resolved.sourcePluginRoot ?? resolved.pluginRoot,
        requestedWorkspaceDir,
      );

      // Verify Ed25519 runner provenance attestation on cloud nodes (`P0-6`, `ADR-0064`).
      if (this.opts.hostType === 'cloud') {
        const trustedPublicKeyPem =
          this.opts.trustedPublicKeyPem?.trim() ||
          process.env.KB_TRUSTED_ARTIFACT_PUBLIC_KEY?.trim() ||
          '';
        const trustedKey = parseTrustedEd25519PublicKey(trustedPublicKeyPem);
        const runtimeProvenanceSignature =
          this.opts.runtimeProvenanceSignature?.trim() ||
          process.env.KB_RUNTIME_PROVENANCE_SIGNATURE?.trim() ||
          '';
        if (!runtimeProvenanceSignature) {
          throw new Error(
            'Cloud container execution requires an Ed25519 runtimeProvenanceSignature attesting the runner image and bootstrap digest.',
          );
        }
        verifyEd25519Signature(
          buildRunnerProvenancePayload({
            containerImage: containerImage!,
            runtimeBootstrapIntegrity: verifiedBootstrapIntegrity!,
            platformIntegrity: verifiedPlatformIntegrity ?? null,
          }),
          runtimeProvenanceSignature,
          trustedKey,
          'runner provenance',
        );

        const activePin = this.opts.approvedPluginPins?.find(
          (pin) =>
            pin.package === normalizedDescriptor.pluginId &&
            pin.version === normalizedDescriptor.pluginVersion,
        );
        if (activePin && requestedWorkspaceDir) {
          await verifyWorkspaceMarketplaceLockConsistency(
            workspacePath,
            activePin.package,
            activePin.version,
            activePin.integrity,
            trustedKey,
          );
        }
      }

      const provider: IEnvironmentProvider =
        this.opts.environmentProvider ??
        (await loadDockerEnvironmentProvider({
          ...(containerImage ? { defaultImage: containerImage } : {}),
          runtimeCommand: ['node', '/kb-runtime/bootstrap.js'],
        }));

      let attached: ReturnType<typeof requireAttachedEnvironmentProvider>;
      try {
        attached = requireAttachedEnvironmentProvider(provider);
      } catch (err) {
        throw containerUnavailableError(err);
      }

      const executionPolicy = createContainerExecutionSpec(normalizedDescriptor.permissions, {
        environment: {
          ...process.env,
          KB_EXECUTION_HOST_TYPE: this.opts.hostType ?? 'local',
        },
      });

      if (
        this.opts.hostType === 'cloud' &&
        requestedWorkspaceDir &&
        executionPolicy.mounts.some(
          (mount) =>
            (mount.path === '.' || mount.path === './' || mount.path === '/workspace') &&
            mount.access === 'read-write',
        )
      ) {
        for (const protectedDir of ['.git', '.kb']) {
          const candidate = join(workspacePath, protectedDir);
          try {
            await lstat(candidate);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              await mkdir(candidate, { recursive: true });
            } else {
              throw err;
            }
          }
        }
      }

      const systemMounts = runtimeBootstrapDir
        ? [
            { source: runtimeBootstrapDir, target: '/kb-runtime' },
            { source: resolved.pluginRoot, target: '/kb-plugin' },
            ...(canonicalPlatformRoot ? [{ source: canonicalPlatformRoot, target: '/kb-platform' }] : []),
          ]
        : undefined;

      let containerPluginRoot = resolved.pluginRoot;
      let containerHandlerRef = resolved.handlerPath;
      if (useDefaultDockerProvider) {
        const relHandler = relative(resolved.pluginRoot, resolved.baseHandlerPath);
        if (!relHandler || relHandler.startsWith('..') || isAbsolute(relHandler)) {
          throw new Error(`Resolved handler path escapes pluginRoot: ${resolved.baseHandlerPath}`);
        }
        const containerBaseHandler = `/kb-plugin/${relHandler.split(sep).join('/')}`;
        containerPluginRoot = '/kb-plugin';
        containerHandlerRef = resolved.exportName
          ? `${containerBaseHandler}#${resolved.exportName}`
          : containerBaseHandler;
      }

      let reservation: { environmentId: string } | undefined;
      try {
        reservation = await attached.reserve({
          namespace: normalizedDescriptor.tenantId ?? 'default',
          runId: executionId,
        });
        await attached.start(reservation.environmentId, {
          ...(containerImage ? { image: containerImage } : {}),
          workspacePath,
          executionPolicy,
          ...(systemMounts ? { systemMounts } : {}),
        });
      } catch (err) {
        if (reservation) {
          await attached.destroy(reservation.environmentId).catch(() => {});
        }
        throw containerUnavailableError(err);
      }

      try {
        const transport = new StdioExecutionTransport(
          attached.getExecutionStream(reservation.environmentId),
          proxyPlatform,
          { getSensitiveValues: this.opts.getActiveSecrets },
        );
        const result = await transport.execute(
          {
            executionId,
            pluginRoot: containerPluginRoot,
            handlerRef: containerHandlerRef,
            input,
            descriptor: normalizedDescriptor,
            workspace: { type: 'ephemeral', cwd: '/workspace' },
            ...(useDefaultDockerProvider && canonicalPlatformRoot ? { platformRoot: '/kb-platform' } : {}),
          },
          { signal },
        );
        return result.data;
      } catch (err) {
        hasExecutionError = true;
        throw err;
      } finally {
        try {
          await attached.destroy(reservation.environmentId);
        } catch (err) {
          if (!hasExecutionError) {
            throw containerUnavailableError(err);
          }
        }
      }
    } finally {
      await cleanupImmutableStagedDir(bootstrapStagingHolderDir);
      await cleanupImmutableStagedDir(platformStagingHolderDir);
    }
  }

  /**
   * Check whether a canonicalized path lies inside one of `this.opts.allowedPaths`.
   */
  private async isPathInsideAllowed(candidatePath: string): Promise<boolean> {
    for (const allowedPath of this.opts.allowedPaths) {
      try {
        const realAllowed = await realpath(allowedPath);
        if (candidatePath === realAllowed || candidatePath.startsWith(realAllowed + sep)) {
          return true;
        }
      } catch {
        // Ignore inaccessible allowed paths during containment check.
      }
    }
    return false;
  }

  /**
   * Canonicalize a path by resolving its nearest existing ancestor via `realpath`
   * so containment can be verified before creating missing directories.
   */
  private async canonicalizePathWithParent(targetPath: string): Promise<string> {
    let current = resolve(targetPath);
    const missingSegments: string[] = [];
    while (true) {
      try {
        const existingReal = await realpath(current);
        return missingSegments.length > 0
          ? resolve(existingReal, ...missingSegments.reverse())
          : existingReal;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
        const parent = dirname(current);
        if (parent === current) {
          return resolve(targetPath);
        }
        missingSegments.push(basename(current));
        current = parent;
      }
    }
  }

  /**
   * Resolve a container mount workspacePath strictly inside `allowedPaths`.
   * When a materialized project `workspaceDir` is provided, prefer it after
   * verifying containment inside `allowedPaths`.
   */
  private async resolveWorkspacePath(pluginRoot: string, requestedWorkspaceDir?: string): Promise<string> {
    if (requestedWorkspaceDir) {
      const canonicalCandidate = await this.canonicalizePathWithParent(requestedWorkspaceDir);
      if (!(await this.isPathInsideAllowed(canonicalCandidate))) {
        throw new Error(`Resolved workspaceDir escapes allowedPaths: ${requestedWorkspaceDir}`);
      }
      await mkdir(requestedWorkspaceDir, { recursive: true });
      const realRequested = await realpath(requestedWorkspaceDir);
      if (!(await this.isPathInsideAllowed(realRequested))) {
        throw new Error(`Resolved workspaceDir escapes allowedPaths: ${requestedWorkspaceDir}`);
      }
      return realRequested;
    }
    const realPluginRoot = await realpath(pluginRoot);
    if (await this.isPathInsideAllowed(realPluginRoot)) {
      return realPluginRoot;
    }
    throw new Error(`Resolved plugin path escapes allowedPaths: ${pluginRoot}`);
  }

  /** Remove expired journal entries */
  private cleanupJournal(): void {
    const now = Date.now();
    for (const [id, entry] of this.journal) {
      if (entry.status === 'completed' && now - entry.startedAt > JOURNAL_TTL_MS) {
        this.journal.delete(id);
      }
    }
  }
}
