/**
 * Daemon — main runtime loop.
 *
 * Lifecycle:
 *   1. Load ~/.kb/agent.json
 *   2. TokenManager.start() → fetch initial token pair from Gateway
 *   3. GatewayClient.connect() → WSS handshake
 *   4. Register capability handlers (filesystem, git)
 *   5. IpcServer.start() → Unix socket for CLI/Studio
 *   6. Wait for SIGTERM/SIGINT → graceful shutdown
 */

import {
  agentConfigPath,
  agentSocketPath,
  createContextLogger,
  createProcessRootLogContext,
  redactLogText,
  stripUnsafeControlChars,
  type ILogger,
} from '@kb-labs/core-platform';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { GatewayClient, GatewayTransport, IpcServer, TokenManager, type TokenPair } from '@kb-labs/host-agent-core';
import { FilesystemHandler, SearchHandler, ShellHandler } from '@kb-labs/host-agent-fs';
import { AgentConfigSchema, TokenPairSchema } from '@kb-labs/host-agent-contracts';
import { createTransport } from '@kb-labs/host-agent-transport';
import { ExecutionHandler } from './handlers/execution-handler.js';
import { PreviewHandler } from './handlers/preview-handler.js';
import { collectNodeHardwarePassport } from './hardware-passport.js';
import { PullLeaseWorker, type ClaimedLeaseTask, type LeaseTaskExecutionResult } from './lease-worker.js';
import { HostLogShipper } from './log-shipper.js';
import {
  computeWorkspaceRevision,
  createGatewaySnapshotRemoteStore,
  materializeWorkspaceSnapshot,
  persistWorkspaceSnapshot,
  type SnapshotRemoteStore,
} from './workspace-snapshot.js';

function createStdoutLogger(getSecrets: () => readonly string[]): ILogger {
  const write = (level: string, msg: string, err?: Error, meta?: Record<string, unknown>): void => {
    const secrets = getSecrets().filter(Boolean);
    const full = err ? `${msg}: ${err.message}` : msg;
    const clean = stripUnsafeControlChars(redactLogText(full, secrets));
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg: clean,
      ...(meta ? { meta } : {}),
    });
    const stream = level === 'error' || level === 'fatal' ? process.stderr : process.stdout;
    stream.write(`${entry}\n`);
  };
  const logger: ILogger = {
    trace: (msg, meta) => write('trace', msg, undefined, meta),
    debug: (msg, meta) => write('debug', msg, undefined, meta),
    info: (msg, meta) => write('info', msg, undefined, meta),
    warn: (msg, meta) => write('warn', msg, undefined, meta),
    error: (msg, err, meta) => write('error', msg, err, meta),
    fatal: (msg, err, meta) => write('fatal', msg, err, meta),
    child: () => logger,
    flush: async () => {},
  };
  return logger;
}

function resolveDefaultSocketPath(configPath: string, explicitConfig: boolean): string {
  const candidate = explicitConfig ? resolve(dirname(configPath), 'agent.sock') : agentSocketPath();
  // macOS sun_path limit is 104 bytes; fall back deterministically to /tmp when longer.
  if (process.platform !== 'win32' && Buffer.byteLength(candidate, 'utf8') > 96) {
    const hash = createHash('sha256').update(configPath).digest('hex').slice(0, 12);
    return `/tmp/kb-agent-${hash}.sock`;
  }
  return candidate;
}

const AGENT_CONFIG_PATH = agentConfigPath();
const AGENT_VERSION = '0.1.0';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unwrapGatewayEnvelope(body: unknown, context: string): unknown {
  if (!isPlainObject(body) || typeof body.ok !== 'boolean') {
    return body;
  }
  if (body.ok === false) {
    const errObj = isPlainObject(body.error) ? body.error : undefined;
    const code = typeof errObj?.code === 'string' && errObj.code.length > 0 ? errObj.code : undefined;
    const message = typeof errObj?.message === 'string' && errObj.message.length > 0 ? errObj.message : undefined;
    const detail = code && message
      ? `${code}: ${message}`
      : (code ?? message ?? 'unknown error');
    throw new Error(`${context}: gateway error envelope: ${detail}`);
  }
  if ('data' in body) {
    return body.data;
  }
  return body;
}

export async function parseTokenResponse(res: Response, context: string): Promise<TokenPair> {
  if (!res.ok) { throw new Error(`${context}: HTTP ${res.status}`); }
  const ct = res.headers.get('content-type') ?? '';
  if (!ct.includes('application/json')) {
    throw new Error(`${context}: unexpected content-type: ${ct}`);
  }
  const body: unknown = await res.json();
  const payload = unwrapGatewayEnvelope(body, context);
  const parsed = TokenPairSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(`${context}: invalid token response: ${parsed.error.message}`);
  }
  return parsed.data;
}

function assertSecureUrl(url: string, context: string): void {
  if (!url.startsWith('https://') && !url.startsWith('http://localhost') && !url.startsWith('http://127.0.0.1')) {
    throw new Error(`${context}: insecure URL rejected — must use HTTPS (got ${url})`);
  }
}

function resolveProjectWorkspaceDir(workspaceRoot: string, projectId: string): string {
  const normalizedRoot = resolve(workspaceRoot);
  const trimmedProjectId = projectId.trim();
  if (
    trimmedProjectId.length === 0 ||
    trimmedProjectId === '.' ||
    trimmedProjectId === '..' ||
    trimmedProjectId.includes('/') ||
    trimmedProjectId.includes('\\') ||
    trimmedProjectId.includes('\0')
  ) {
    throw new Error(`Invalid projectId for workspace resolution: "${projectId}"`);
  }
  const target = resolve(normalizedRoot, trimmedProjectId);
  if (!target.startsWith(normalizedRoot + sep)) {
    throw new Error(`Resolved project workspace escapes configured root: "${projectId}"`);
  }
  return target;
}

function sanitizePathSegment(value: string, label: string): string {
  const safe = value.trim().replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safe || safe === '.' || safe === '..') {
    throw new Error(`Invalid ${label} for clean-ref workspace: "${value}"`);
  }
  return safe;
}

/**
 * Execute a claimed cloud pull-lease task with physical workspace isolation:
 * - `none`: no workspace mounted
 * - `clean-ref` (`workflow`, `cron`, `webhook`): fresh ephemeral directory under
 *   `<workspaceRoot>/.kb-clean-ref/`, deleted in `finally` (never touches sticky workspace)
 * - `sticky`: project workspace with snapshot materialization and persistence
 */
export async function executeClaimedCloudLeaseTask(
  deps: {
    readonly workspaceRoot: string;
    readonly snapshotStoreDir: string;
    readonly executionHandler: Pick<ExecutionHandler, 'handle'>;
    readonly remoteSnapshotStore?: SnapshotRemoteStore;
  },
  task: ClaimedLeaseTask,
  signal?: AbortSignal,
): Promise<LeaseTaskExecutionResult> {
  const projectId = task.projectId?.trim() ?? '';
  const payload =
    typeof task.payload === 'object' && task.payload !== null && !Array.isArray(task.payload)
      ? (task.payload as Record<string, unknown>)
      : {};
  const executionArgs = {
    ...payload,
    executionId: typeof payload.executionId === 'string' ? payload.executionId : task.taskId,
    pluginId: typeof payload.pluginId === 'string' ? payload.pluginId : (task.pluginId ?? ''),
    handlerRef: typeof payload.handlerRef === 'string' ? payload.handlerRef : (task.handlerRef ?? ''),
    input: payload.input,
    descriptor: payload.descriptor,
    leaseId: task.leaseId,
    leaseEpoch: task.epoch,
    ...(task.workspaceMode ? { workspaceMode: task.workspaceMode } : {}),
    ...(task.workspaceRevision ? { workspaceRevision: task.workspaceRevision } : {}),
    ...(task.logExportPolicy ? { logExportPolicy: task.logExportPolicy } : {}),
    ...(task.logExportPermitUntil !== undefined ? { logExportPermitUntil: task.logExportPermitUntil } : {}),
  };

  if (task.workspaceMode === 'none') {
    const taskResult = await deps.executionHandler.handle(
      {
        type: 'call',
        requestId: task.taskId,
        adapter: 'execution',
        method: 'execute',
        args: [executionArgs],
      },
      signal,
    );
    return { result: taskResult };
  }

  if (task.workspaceMode === 'clean-ref') {
    if (!task.s3SnapshotKey || !task.workspaceRevision) {
      throw new Error(
        `Clean-ref execution for project "${projectId}" requires an immutable source snapshot revision (s3SnapshotKey and workspaceRevision).`,
      );
    }
    const normalizedRoot = resolve(deps.workspaceRoot);
    const cleanRefRoot = resolve(normalizedRoot, '.kb-clean-ref');
    const safeProject = sanitizePathSegment(projectId, 'projectId');
    const safeTask = sanitizePathSegment(task.taskId, 'taskId');
    const cleanRefDir = resolve(cleanRefRoot, `${safeProject}-${safeTask}-${randomUUID()}`);
    if (!cleanRefDir.startsWith(cleanRefRoot + sep)) {
      throw new Error(`Resolved clean-ref workspace escapes configured root: "${projectId}"`);
    }
    await mkdir(cleanRefDir, { recursive: true });
    try {
      await materializeWorkspaceSnapshot(cleanRefDir, deps.snapshotStoreDir, task.s3SnapshotKey, {
        expectedProjectId: projectId,
        expectedRevision: task.workspaceRevision,
        ...(deps.remoteSnapshotStore ? { remoteStore: deps.remoteSnapshotStore } : {}),
      });
      const taskResult = await deps.executionHandler.handle(
        {
          type: 'call',
          requestId: task.taskId,
          adapter: 'execution',
          method: 'execute',
          args: [{ ...executionArgs, workspaceDir: cleanRefDir }],
        },
        signal,
      );
      return { result: taskResult };
    } finally {
      await rm(cleanRefDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const workspaceDir = resolveProjectWorkspaceDir(deps.workspaceRoot, projectId);
  await mkdir(workspaceDir, { recursive: true });
  if (task.s3SnapshotKey) {
    await materializeWorkspaceSnapshot(workspaceDir, deps.snapshotStoreDir, task.s3SnapshotKey, {
      expectedProjectId: projectId,
      ...(task.workspaceRevision ? { expectedRevision: task.workspaceRevision } : {}),
      ...(deps.remoteSnapshotStore ? { remoteStore: deps.remoteSnapshotStore } : {}),
    });
  }

  const taskResult = await deps.executionHandler.handle(
    {
      type: 'call',
      requestId: task.taskId,
      adapter: 'execution',
      method: 'execute',
      args: [{ ...executionArgs, workspaceDir }],
    },
    signal,
  );

  if (signal?.aborted) {
    throw new Error('Lease aborted before snapshot commit');
  }
  const workspaceRevision = await computeWorkspaceRevision(workspaceDir);
  const s3SnapshotKey = await persistWorkspaceSnapshot(
    workspaceDir,
    deps.snapshotStoreDir,
    projectId,
    workspaceRevision,
    deps.remoteSnapshotStore ? { remoteStore: deps.remoteSnapshotStore } : undefined,
  );
  return {
    result: taskResult,
    workspaceRevision,
    s3SnapshotKey,
  };
}

async function fetchTokens(gatewayUrl: string, clientId: string, clientSecret: string): Promise<TokenPair> {
  assertSecureUrl(gatewayUrl, 'fetchTokens');
  const res = await fetch(`${gatewayUrl}/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  return parseTokenResponse(res, 'fetchTokens');
}

async function refreshTokens(gatewayUrl: string, refreshToken: string): Promise<TokenPair> {
  const res = await fetch(`${gatewayUrl}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });
  return parseTokenResponse(res, 'refreshTokens');
}

export interface StartDaemonOptions {
  readonly configPath?: string;
  readonly socketPath?: string;
}

export interface RegisterHostAgentCapabilityHandlersOptions {
  readonly hostType: 'local' | 'cloud';
  readonly workspacePaths: string[];
  readonly gatewayClient: Pick<GatewayClient, 'registerHandler'>;
  readonly executionHandler: Pick<ExecutionHandler, 'handle'>;
}

/**
 * Return the capabilities advertised to Gateway on connect.
 * Cloud nodes run untrusted tenant workloads and must not advertise host OS
 * filesystem, git, or loopback preview capabilities (F-SV-02).
 */
export function resolveAdvertisedCapabilities(hostType: 'local' | 'cloud'): string[] {
  if (hostType === 'cloud') {
    return ['execution'];
  }
  return ['filesystem', 'git', 'execution', 'preview'];
}

/**
 * Register Gateway capability handlers according to hostType.
 * Cloud nodes only register container-isolated `execution`; host OS handlers
 * (`filesystem`, `search`, `shell`, loopback `preview`) are restricted to
 * non-cloud workspace agents (F-SV-02).
 */
export function registerHostAgentCapabilityHandlers(
  options: RegisterHostAgentCapabilityHandlersOptions,
): void {
  const { hostType, workspacePaths, gatewayClient, executionHandler } = options;

  if (hostType !== 'cloud') {
    const fsHandler = new FilesystemHandler({ allowedPaths: workspacePaths });
    gatewayClient.registerHandler('filesystem', (call) => fsHandler.handle(call));

    const searchHandler = new SearchHandler({ allowedPaths: workspacePaths });
    gatewayClient.registerHandler('search', (call) => searchHandler.handle(call));

    const shellHandler = new ShellHandler({ allowedPaths: workspacePaths });
    gatewayClient.registerHandler('shell', (call) => shellHandler.handle(call));
  }

  gatewayClient.registerHandler('execution', (call) => executionHandler.handle(call));

  if (hostType !== 'cloud') {
    const previewHandler = new PreviewHandler();
    gatewayClient.registerHandler('preview', (call) => previewHandler.handle(call));
  }
}

export async function startDaemon(options?: StartDaemonOptions): Promise<void> {
  // 1. Load config
  const configPath = options?.configPath?.trim() || AGENT_CONFIG_PATH;
  const socketPath =
    options?.socketPath?.trim() || resolveDefaultSocketPath(configPath, Boolean(options?.configPath?.trim()));
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf-8');
  } catch {
    throw new Error(`Agent config not found at ${configPath}. Run 'kb-host-agent enroll' first.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Agent config at ${configPath} contains invalid JSON.`);
  }
  const result = AgentConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Agent config validation failed: ${result.error.message}`);
  }
  const config = result.data;

  if (config.hostType === 'cloud' && config.execution.mode !== 'container') {
    throw new Error(
      'Cloud host agents require execution.mode="container" for OS-level plugin isolation; "in-process" and "subprocess" are forbidden on cloud nodes.',
    );
  }

  // 2. Structured root logger + bounded rotating secret slots + HostLogShipper
  const activeSecrets = new Map<string, readonly string[]>();
  const getActiveSecrets = (): readonly string[] => {
    const out: string[] = [];
    for (const values of activeSecrets.values()) {
      for (const value of values) {
        if (value) {
          out.push(value);
        }
      }
    }
    return out;
  };
  const setSecretSlot = (slot: string, values: readonly (string | undefined)[]): void => {
    const filtered = values.filter((v): v is string => typeof v === 'string' && v.length > 0);
    if (filtered.length === 0) {
      activeSecrets.delete(slot);
    } else {
      activeSecrets.set(slot, filtered);
    }
    rootLogger.setSensitiveSlot?.(slot, filtered);
  };

  const rootLogger = createContextLogger(
    createStdoutLogger(getActiveSecrets),
    createProcessRootLogContext({
      applicationId: 'kb-host-agent',
      serviceId: 'host-agent',
      instanceId: `${hostname()}:${process.pid}`,
      layer: 'execution',
    }),
  ).with({ nodeId: config.hostId });

  setSecretSlot('static-auth', [
    config.machineToken,
    config.clientSecret,
    process.env.KB_ENROLL_TOKEN,
  ]);

  // Token manager (only when OAuth clientId + clientSecret are configured)
  let wsReconnect: (() => void) | null = null;
  const hasOAuthCreds = Boolean(config.clientId && config.clientSecret);
  let previousAccessToken: string | undefined;
  let previousRefreshToken: string | undefined;
  const logShipperRef: { current?: HostLogShipper } = {};

  const tokenManager = hasOAuthCreds
    ? new TokenManager({
        fetchTokens: async () => {
          const pair = await fetchTokens(config.gatewayUrl, config.clientId!, config.clientSecret!);
          setSecretSlot('oauth-tokens', [pair.accessToken, pair.refreshToken]);
          previousAccessToken = pair.accessToken;
          previousRefreshToken = pair.refreshToken;
          return pair;
        },
        refreshTokens: async (rt) => {
          const pair = await refreshTokens(config.gatewayUrl, rt);
          setSecretSlot('oauth-tokens', [
            pair.accessToken,
            pair.refreshToken,
            previousAccessToken,
            previousRefreshToken,
          ]);
          previousAccessToken = pair.accessToken;
          previousRefreshToken = pair.refreshToken;
          return pair;
        },
        onRefreshed: () => {
          // Token rotated — trigger WS reconnect so new token is used
          wsReconnect?.();
        },
        onRefreshFailed: () => {
          rootLogger.error('Token refresh permanently failed, exiting', undefined, {
            reasonCode: 'token_refresh_failed',
          });
          logShipperRef.current?.enqueueLifecycle('fatal', 'host-agent.stopped', {
            reasonCode: 'token_refresh_failed',
          });
          void (logShipperRef.current ? logShipperRef.current.shutdown(1_500) : Promise.resolve()).finally(() => {
            process.exit(1);
          });
        },
      })
    : undefined;

  const getToken = (): string => {
    if (tokenManager) {
      return tokenManager.accessToken;
    }
    if (config.machineToken) {
      return config.machineToken;
    }
    throw new Error('No authentication token available for host agent.');
  };

  const logShipper = new HostLogShipper({
    gatewayUrl: config.gatewayUrl,
    hostId: config.hostId,
    getMachineToken: getToken,
    getActiveSecrets,
  });
  logShipperRef.current = logShipper;
  const startedAt = Date.now();
  logShipper.enqueueLifecycle('info', 'host-agent.starting');

  // 3. Gateway WS client
  let connected = false;

  const hardware = collectNodeHardwarePassport();
  const gatewayClient = new GatewayClient({
    gatewayUrl: config.gatewayUrl,
    agentVersion: AGENT_VERSION,
    capabilities: resolveAdvertisedCapabilities(config.hostType),
    hostType: config.hostType,
    hardware,
    ...(config.projectId ? { projectId: config.projectId } : {}),
    ...(config.projectIds ? { projectIds: config.projectIds } : {}),
    getAccessToken: getToken,
    onConnected: (hostId, sessionId) => {
      connected = true;
      rootLogger.info('Connected to Gateway', { hostId, sessionId });
      logShipper?.enqueueLifecycle('info', 'host-agent.connected', { connected: true });
      logShipper?.enqueueLifecycle('info', 'host-agent.hardware_passport', {
        cpuCores: hardware.cpuCores,
        ramMb: hardware.memoryMb,
        diskGb: hardware.diskGb,
        hasGpu: Boolean(hardware.gpu && hardware.gpu.count > 0),
        runtimeEngine: hardware.runtimes.includes('docker')
          ? 'docker'
          : hardware.runtimes.length > 0
            ? 'unknown'
            : 'none',
      });
    },
    onDisconnected: () => {
      connected = false;
      rootLogger.warn('Disconnected from Gateway, reconnecting');
      logShipper?.enqueueLifecycle('warn', 'host-agent.disconnected', {
        connected: false,
        reconnecting: true,
      });
    },
    onTokenExpired: async () => {
      // Will be handled by TokenManager — no action needed
    },
  });

  wsReconnect = () => {
    gatewayClient.stop();
    void gatewayClient.connect();
  };

  // 4. Execution capability — Workspace Agent and Cloud Node can execute plugins
  const gatewayTransport = new GatewayTransport(gatewayClient, {
    namespaceId: config.namespaceId,
    hostId: config.hostId,
  });

  const executionHandler = new ExecutionHandler({
    gatewayTransport,
    allowedPaths: config.workspacePaths,
    executionMode: config.execution.mode,
    hostType: config.hostType,
    timeoutMs: config.execution.timeoutMs,
    allowedPlugins: config.execution.allowedPlugins,
    containerImage:
      config.execution.containerImage?.trim() ||
      process.env.KB_PLUGIN_CONTAINER_IMAGE?.trim() ||
      undefined,
    approvedPluginPins: config.execution.approvedPluginPins,
    trustedPublicKeyPem:
      config.execution.trustedPublicKeyPem?.trim() ||
      process.env.KB_TRUSTED_ARTIFACT_PUBLIC_KEY?.trim() ||
      undefined,
    runtimeProvenanceSignature:
      config.execution.runtimeProvenanceSignature?.trim() ||
      process.env.KB_RUNTIME_PROVENANCE_SIGNATURE?.trim() ||
      undefined,
    platformIntegrity:
      config.execution.platformIntegrity?.trim() ||
      process.env.KB_PLATFORM_INTEGRITY?.trim() ||
      undefined,
    marketplaceLockPath:
      config.execution.marketplaceLockPath?.trim() ||
      process.env.KB_MARKETPLACE_LOCK_PATH?.trim() ||
      undefined,
    extensionStoreRoot:
      config.execution.extensionStoreRoot?.trim() ||
      process.env.KB_EXTENSION_STORE_ROOT?.trim() ||
      undefined,
    platformRoot:
      config.execution.platformRoot?.trim() ||
      process.env.KB_PLATFORM_ROOT?.trim() ||
      undefined,
    runtimeBootstrapIntegrity:
      config.execution.runtimeBootstrapIntegrity?.trim() ||
      process.env.KB_RUNTIME_BOOTSTRAP_INTEGRITY?.trim() ||
      undefined,
    projectRootsById: config.execution.projectRootsById,
    logShipper,
    localLogger: rootLogger,
    getActiveSecrets,
  });

  // 5. Register capability handlers (cloud nodes omit host OS handlers, F-SV-02).
  registerHostAgentCapabilityHandlers({
    hostType: config.hostType,
    workspacePaths: config.workspacePaths,
    gatewayClient,
    executionHandler,
  });

  const remoteSnapshotStore =
    config.hostType === 'cloud'
      ? createGatewaySnapshotRemoteStore({
          gatewayUrl: config.gatewayUrl,
          hostId: config.hostId,
          getMachineToken: getToken,
        })
      : undefined;

  const leaseWorker =
    config.hostType === 'cloud'
      ? new PullLeaseWorker({
          gatewayUrl: config.gatewayUrl,
          hostId: config.hostId,
          getMachineToken: getToken,
          executeTask: async (task, signal) => {
            const workspaceRoot = config.workspacePaths[0]!;
            const snapshotStoreDir =
              process.env.KB_SNAPSHOT_STORE_DIR?.trim() || resolve(workspaceRoot, '.kb-snapshots');
            return executeClaimedCloudLeaseTask(
              {
                workspaceRoot,
                snapshotStoreDir,
                executionHandler,
                remoteSnapshotStore,
              },
              task,
              signal,
            );
          },
          onLifecycleEvent: (level, eventCode, params) => {
            logShipper?.enqueueLifecycle(level, eventCode, params);
          },
          onLogPermit: (task, permit) => {
            logShipper?.setExecutionPermit(
              {
                mode: 'lease',
                executionId: task.taskId,
                leaseId: task.leaseId,
                epoch: task.epoch,
              },
              permit,
            );
          },
          beforeComplete: async (task) => {
            await logShipper?.flushAttempt({
              mode: 'lease',
              executionId: task.taskId,
              leaseId: task.leaseId,
              epoch: task.epoch,
            });
          },
          onError: (err) => {
            // Do not forward raw project error messages into platform lifecycle logs.
            rootLogger.warn('Pull lease worker error', { reasonCode: 'lease_worker_error' });
            const statusMatch = /HTTP\s+(\d{3})/.exec(err.message);
            const httpStatus = statusMatch ? Number(statusMatch[1]) : undefined;
            logShipper?.enqueueLifecycle('warn', 'host-agent.lease_renew_failed', {
              reasonCode: 'lease_worker_error',
              ...(httpStatus && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
            });
          },
        })
      : undefined;

  // Periodic health heartbeat for shipper drop/queue visibility (no recursive drop logs).
  const healthTimer = setInterval(() => {
    const stats = logShipper?.getQueueStats();
    if (stats && (stats.droppedCount > 0 || stats.queueSize > 0)) {
      logShipper?.enqueueLifecycle('debug', 'host-agent.runtime_health', {
        queueSize: stats.queueSize,
        queueBytes: stats.queueBytes,
        droppedCount: stats.droppedCount,
        connected,
        uptimeMs: Math.max(0, Date.now() - startedAt),
      });
    }
  }, 60_000);
  healthTimer.unref?.();

  // 6. IPC server — transport auto-selects unix socket / named pipe / tcp by platform
  const ipcTransport = createTransport({ mode: 'auto', socketPath });
  const ipcServer = new IpcServer({
    transport: ipcTransport,
    getStatus: () => ({
      connected,
      hostId: config.hostId,
      gatewayUrl: config.gatewayUrl,
      reconnecting: !connected,
    }),
    gatewayClient,
  });

  // Start everything
  if (tokenManager) {
    await tokenManager.start();
    rootLogger.info('OAuth token acquired');
  } else {
    rootLogger.info('Using enrolled machineToken');
  }
  logShipper.enqueueLifecycle('info', 'host-agent.token_ready');

  await gatewayClient.connect();
  if (leaseWorker) {
    leaseWorker.start();
    rootLogger.info('Pull lease worker started');
  }
  await ipcServer.start();
  rootLogger.info('IPC transport started');

  // 7. Async graceful shutdown with deadline (flush shipper BEFORE stopping auth!)
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    clearInterval(healthTimer);
    rootLogger.info('Shutting down host agent');
    logShipper?.enqueueLifecycle('info', 'host-agent.draining');
    logShipper?.enqueueLifecycle('info', 'host-agent.stopping', {
      uptimeMs: Math.max(0, Date.now() - startedAt),
    });
    void (async () => {
      leaseWorker?.startDraining();
      if (leaseWorker) {
        await Promise.race([
          leaseWorker.stop().catch(() => {}),
          new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 2_000); }),
        ]);
      }
      executionHandler.stop();
      await logShipper?.shutdown(3_000).catch(() => {});
      tokenManager?.stop();
      gatewayClient.stop();
      ipcServer.stop();
      process.exit(0);
    })();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
