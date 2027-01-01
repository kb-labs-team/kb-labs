/**
 * Sandbox runner for executing plugins
 *
 * Supports two modes:
 * - In-process: For trusted plugins or development
 * - Subprocess: For sandboxed execution
 *
 * Runner layer is host-agnostic - it returns RunResult<T> with raw data.
 * Host layer (CLI, REST, etc.) wraps this into host-specific format.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createSensitiveStreamCapture, createSensitiveTextStream, getRequestSensitiveValues, SerializedErrorEnvelopeError } from '@kb-labs/core-platform';
import type { ErrorEnvelope, SerializedError } from '@kb-labs/core-platform';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import { createStdioChannel, StdioPlatformServer } from '@kb-labs/core-ipc';
import {
  matchesPermissionPattern,
  webSocketFrameTopic,
  platformContext,
  runtimeContext,
} from '@kb-labs/plugin-contracts';
import type {
  PluginContextDescriptor,
  PlatformServices,
  UIFacade,
  RunResult,
  ExecutionMeta,
} from '@kb-labs/plugin-contracts';
import { PluginError, TimeoutError, AbortError, createExecutionMeta } from '@kb-labs/plugin-contracts';
import type { ExecuteMessage } from './ipc-protocol.js';
import { createPluginContextV3 } from '../context/index.js';
import { rehydrateWSInput } from '../ws/sender.js';
import type { WSInputReference } from '@kb-labs/plugin-contracts';
import { executeCleanup, type PluginInvokerFn, type EventEmitterFn } from '../api/index.js';
import type { LoadedMiddleware } from '../platform/pipeline.js';
import { installPlatformResolveHook } from '../platform-resolve/index.js';
import { createHostGovernedIpcPlatform } from '../platform/host-ipc-governance.js';
import { createDefaultProcessExecutor } from '../process/index.js';
import { sanitizeChildEnv } from './sanitize-env.js';

/**
 * Create execution metadata from descriptor and timing
 */
function buildExecutionMeta(
  descriptor: PluginContextDescriptor,
  startTime: number
): ExecutionMeta {
  return createExecutionMeta({
    pluginId: descriptor.pluginId,
    pluginVersion: descriptor.pluginVersion,
    handlerId: descriptor.handlerId,
    requestId: descriptor.requestId,
    tenantId: descriptor.tenantId,
    startTime,
  });
}

export interface RunInProcessOptions {
  descriptor: PluginContextDescriptor;
  platform: PlatformServices;
  ui: UIFacade;
  pluginInvoker?: PluginInvokerFn;
  eventEmitter?: EventEmitterFn;
  handlerPath: string;
  input: unknown;
  signal?: AbortSignal;
  cwd: string;
  outdir?: string;
  environment?: Record<string, string | undefined>;
  /** Host-only platform root for resolving platform peers from store entries. */
  platformRoot?: string;
  /** Resolved adapter middlewares to apply before governance. */
  adapterMiddlewares?: LoadedMiddleware[];
  /** True when the host already applied ExecutionScope prefixing over IPC. */
  alreadyGoverned?: boolean;
  onBackgroundResponse?: (data: unknown) => void;
}

export interface RunInSubprocessOptions {
  descriptor: PluginContextDescriptor;
  platform: IPlatformAdapters;
  handlerPath: string;
  input: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  cwd: string;
  outdir?: string;
  environment?: Record<string, string | undefined>;
  /** Host-only platform root sent over IPC, never exposed through plugin env. */
  platformRoot?: string;
  onLog?: (entry: { level: string; message: string; stream: 'stdout' | 'stderr'; lineNo: number; timestamp: string; meta?: Record<string, unknown> }) => void;
}

/**
 * Run plugin handler in the current process (no sandbox)
 *
 * Returns raw handler result wrapped in RunResult with execution metadata.
 * Host layer is responsible for transforming this into host-specific format.
 *
 * @returns RunResult<T> with raw data from handler and execution metadata
 */
export async function runInProcess<T = unknown>(
  options: RunInProcessOptions
): Promise<RunResult<T>> {
  const { descriptor, platform: inputPlatform, ui, pluginInvoker, eventEmitter, handlerPath, input, signal, cwd, outdir, environment, platformRoot: hostPlatformRoot, adapterMiddlewares, alreadyGoverned } = options;
  const startTime = Date.now();
  const platform = alreadyGoverned && !inputPlatform.processExecutor
    ? { ...inputPlatform, processExecutor: createDefaultProcessExecutor(inputPlatform.logger) }
    : inputPlatform;

  // Create context
  const { context, cleanupStack, waitUntilPromises } = createPluginContextV3({
    descriptor,
    platform,
    ui,
    signal,
    pluginInvoker,
    eventEmitter,
    cwd,
    outdir,
    environment,
    platformRoot: hostPlatformRoot ?? process.env.KB_PLATFORM_ROOT,
    adapterMiddlewares,
    alreadyGoverned,
  });

  const drainWaitUntil = async (): Promise<void> => {
    let idx = 0;
    while (idx < waitUntilPromises.length) {
      const batch = waitUntilPromises.slice(idx);
      idx = waitUntilPromises.length;
      await Promise.allSettled(batch);
    }
  };
  const events = descriptor.permissions.platform?.events;
  if (options.onBackgroundResponse && events && (descriptor.hostType === 'rest' || descriptor.hostType === 'ws')) {
    Object.assign(context, {
      async publishWebSocketFrames(channel: string, key: string, frames: readonly import('@kb-labs/plugin-contracts').WSMessage[]) {
        const topic = webSocketFrameTopic(descriptor, channel, key);
        if (events !== true && !events.publish?.some(pattern => matchesPermissionPattern(topic, pattern))) {
          throw new Error('WebSocket frame publication is not allowed');
        }
        await context.platform.eventBus.publish(topic, frames);
      },
    });
  }
  const continuations = new Set<Promise<void>>();
  const acknowledge = descriptor.hostType === 'rest' ? options.onBackgroundResponse : undefined;
  if (acknowledge) {
    Object.assign(context, {
      waitUntil(work: Promise<void>) {
        const tracked = work.catch(error => {
          platform.logger.error('REST background work failed', error instanceof Error ? error : new Error(String(error)));
        }).finally(() => continuations.delete(tracked));
        continuations.add(tracked);
      },
    });
  }

  // Analytics scope injection for plugin execution
  // Save original source before overriding (for in-process mode)
  let originalSource: { product: string; version: string } | undefined;
  let deferCleanup = false;

  try {
    // Override analytics source with plugin-specific source
    // This ensures events tracked by the plugin show the correct source
    if (descriptor.pluginId && descriptor.pluginVersion && platform.analytics) {
      try {
        // Save original source for restore (in-process mode)
        originalSource = platform.analytics.getSource?.();

        // Override source to plugin source
        platform.analytics.setSource?.({
          product: descriptor.pluginId,
          version: descriptor.pluginVersion,
        });

        platform.logger?.debug?.('Analytics source overridden', {
          from: originalSource?.product,
          to: descriptor.pluginId,
        });
      } catch (error) {
        originalSource = undefined;
        platform.logger?.debug?.('Analytics scope injection skipped (analytics unavailable)', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Plugin code can be outside the installed platform tree (for example, a
    // Marketplace store entry). Resolve its platform packages from the one
    // platform copy in this process before importing the handler.
    // The host passes this root as execution metadata, not plugin environment.
    // Do not depend on the process-global value: project commands can run with
    // a correct resolved root that was never exported into the caller's shell.
    const platformRoot = hostPlatformRoot ?? process.env.KB_PLATFORM_ROOT;
    if (platformRoot) {
      installPlatformResolveHook({ platformRoot, anchors: [import.meta.url] });
    }

    // Import and execute handler
    const [modulePath = handlerPath, exportName] = handlerPath.split('#', 2);
    const handlerModule = await import(modulePath);
    const handler = exportName ? handlerModule[exportName] : handlerModule.default ?? handlerModule;

    if (typeof handler.execute !== 'function') {
      throw new PluginError(
        `Handler at ${handlerPath} does not export an execute function`,
        'KB_PLUGIN_LOAD_FAILED',
        { plugin: descriptor.pluginId },
      );
    }

    // Pre-resolve immutable execution-scoped config snapshot before invoking handler
    // so both `ctx.config` and `await useConfig()` see the same snapshot with zero
    // cross-plugin / cross-user global state mutation (ADR-0065).
    if (descriptor.configSection && context.platform.config) {
      const snapshot = await context.platform.config.getConfig(descriptor.configSection);
      (context as { config?: unknown }).config = snapshot;
    }

    // Execute handler within platform + runtime contexts (AsyncLocalStorage).
    // platformContext → usePlatform()/useLLM()/useConfig()/etc. return governed platform
    // runtimeContext → useEnv()/useFS()/useFetch() return sandboxed shims
    const handlerInput = descriptor.hostType === 'ws'
      ? rehydrateWSInput(input as WSInputReference, platform.websocket)
      : input;
    const data = await platformContext.run(context.platform, () =>
      runtimeContext.run(context.runtime, () =>
        handler.execute(context, handlerInput)
      )
    ) as T;

    if (continuations.size) {
      acknowledge?.(data);
    } else if (waitUntilPromises.length > 0) {
      deferCleanup = true;
      const backgroundCompletion = (async (): Promise<void> => {
        try {
          await drainWaitUntil();
        } finally {
          await executeCleanup(cleanupStack, platform.logger);
        }
      })();
      return {
        ok: true,
        data,
        executionMeta: buildExecutionMeta(descriptor, startTime),
        backgroundCompletion,
      };
    }
    // Return raw result with execution metadata
    return {
      ok: true,
      data,
      executionMeta: buildExecutionMeta(descriptor, startTime),
    };
  } finally {
    while (continuations.size) { await Promise.allSettled(continuations); }
    // Restore original analytics source (for in-process mode)
    // In subprocess mode, this is not needed (process dies after handler)
    // But for in-process mode, we must restore to avoid cross-plugin contamination
    if (originalSource && platform.analytics) {
      try {
        platform.analytics.setSource?.(originalSource);
        platform.logger?.debug?.('Analytics source restored', {
          to: originalSource.product,
        });
      } catch (error) {
        platform.logger?.debug?.('Analytics source restore skipped (analytics unavailable)', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Execute cleanups synchronously unless handed off to backgroundCompletion
    if (!deferCleanup) {
      await drainWaitUntil();
      await executeCleanup(cleanupStack, platform.logger);
    }
  }
}

/**
 * Run plugin handler in a subprocess (sandboxed)
 *
 * Returns raw handler result wrapped in RunResult with execution metadata.
 * Host layer is responsible for transforming this into host-specific format.
 *
 * @returns RunResult<T> with raw data from handler and execution metadata
 */
export async function runInSubprocess<T = unknown>(
  options: RunInSubprocessOptions
): Promise<RunResult<T>> {
  const {
    descriptor,
    platform,
    handlerPath,
    input,
    timeoutMs = 30000,
    signal,
  } = options;

  if (signal?.aborted) { throw new AbortError(); }

  const startTime = Date.now();
  // Capture the trusted host root before merging invocation/plugin environment
  // values into the child process environment.
  const platformRoot = options.platformRoot ?? process.env.KB_PLATFORM_ROOT;

  return new Promise((resolve, reject) => {
    // Path to bootstrap script
    // Strategy: try multiple locations to find bootstrap.js
    // 1. Same dir as current module (production: cli-bin/dist/bootstrap.js)
    // 2. Sandbox subdir (development: runtime-v3/dist/sandbox/bootstrap.js)
    // 3. Relative to cwd (fallback)

    const BOOTSTRAP = 'bootstrap.js';
    const currentDir = path.dirname(new URL(import.meta.url).pathname);
    const possiblePaths = [
      path.join(currentDir, BOOTSTRAP),                    // Production (same dir)
      path.join(currentDir, 'sandbox', BOOTSTRAP),         // Nested sandbox dir
      path.join(process.cwd(), 'dist', 'sandbox', BOOTSTRAP), // Test/dev mode
      path.join(process.cwd(), 'dist', BOOTSTRAP),         // Fallback
      path.join(process.cwd(), 'packages', 'plugin-runtime', 'dist', 'sandbox', BOOTSTRAP), // Monorepo test mode
    ];

    let bootstrapPath: string | undefined;
    for (const p of possiblePaths) {
      try {
        fs.accessSync(p, fs.constants.R_OK);
        bootstrapPath = p;
        break;
      } catch {
        continue;
      }
    }

    if (!bootstrapPath) {
      throw new Error(
        `[V3] Could not find bootstrap.js. Tried:\n${possiblePaths.join('\n')}`
      );
    }

    const childEnv = sanitizeChildEnv(process.env, options.environment);
    if (process.env.GATEWAY_INTERNAL_SECRET) {
      childEnv.KB_SECURED_MODE = 'true';
    }
    const { governed: governedPlatform, allowedAdapters } = createHostGovernedIpcPlatform(platform, descriptor);
    const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [bootstrapPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    let completed = false;
    let finishPromise: Promise<void> | undefined;
    let outputActive = true;
    const stderrCapture = createSensitiveStreamCapture(getRequestSensitiveValues(), (message) => {
      if (!outputActive) { return; }
      options.onLog?.({ level: 'error', message, stream: 'stderr', lineNo: 0, timestamp: new Date().toISOString() });
    });
    const timeoutId: { timer?: ReturnType<typeof setTimeout> } = {};
    let cancelId: ReturnType<typeof setTimeout> | undefined;
    const channel = createStdioChannel(child.stdout, child.stdin);
    const platformServer = new StdioPlatformServer(channel, governedPlatform, { allowedAdapters });
    let logLineNo = 0;
    const logCaptures = new Map<'stdout' | 'stderr', { write: (chunk: string) => string; flush: () => string; level: string }>();
    const emitLogText = (stream: 'stdout' | 'stderr', level: string, message: string) => {
      if (!outputActive || !message) { return; }
      options.onLog?.({ level, message, stream, lineNo: ++logLineNo, timestamp: new Date().toISOString() });
    };
    const getLogCapture = (stream: 'stdout' | 'stderr', level: string) => {
      let capture = logCaptures.get(stream);
      if (!capture) {
        const redactor = createSensitiveTextStream(getRequestSensitiveValues());
        capture = { write: (chunk) => redactor.write(chunk), flush: () => redactor.flush(), level };
        logCaptures.set(stream, capture);
      }
      capture.level = level;
      return capture;
    };
    const flushLogCaptures = () => {
      for (const [stream, capture] of logCaptures) { emitLogText(stream, capture.level, capture.flush()); }
    };
    const finish = (): Promise<void> => {
      if (finishPromise) { return finishPromise; }
      completed = true;
      flushLogCaptures();
      stderrCapture.flush();
      outputActive = false;
      clearTimeout(timeoutId.timer);
      clearTimeout(cancelId);
      signal?.removeEventListener('abort', abortHandler);
      finishPromise = platformServer.close().catch(() => {}).finally(() => {
        channel.close();
        child.stdin.end();
      });
      return finishPromise;
    };
    const fail = (error: Error) => {
      if (completed) { return; }
      void finish().finally(() => {
        child.kill('SIGKILL');
        reject(error);
      });
    };

    // Handle abort signal
    const abortHandler = () => {
      if (!completed) {
        void channel.send({ type: 'execution:cancel', requestId: descriptor.requestId ?? '' })
          .catch(() => {})
          .finally(() => child.stdin.end());
        cancelId = setTimeout(() => fail(new AbortError()), 1000);
      }
    };

    if (signal) {
      signal.addEventListener('abort', abortHandler);
    }

    channel.onError((error) => fail(error));

    child.stderr.on('data', (chunk: Buffer) => stderrCapture.write(chunk));
    child.stderr.once('end', () => stderrCapture.flush());

    // Set timeout

    timeoutId.timer = setTimeout(() => {
      if (!completed) {
        fail(new TimeoutError(`Plugin execution timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    const requestId = descriptor.requestId ?? '';
    const executeMsg: ExecuteMessage = {
      requestId,
      descriptor,
      handlerPath,
      input,
      cwd: options.cwd,
      strictFilesystemPermissions: false,
      outdir: options.outdir,
      platformRoot,
      alreadyGoverned: true,
    };
    void channel.send({ type: 'execution:start', requestId, payload: executeMsg }).catch((error: unknown) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });
    channel.on('log', (frame) => {
      const capture = getLogCapture(frame.stream, frame.level);
      emitLogText(frame.stream, frame.level, capture.write(frame.message));
    });
    channel.on('execution:result', (frame) => {
      if (frame.requestId !== requestId) { fail(new Error('Execution result request id does not match')); return; }
      void finish().then(() => resolve({
        ok: true,
        data: (frame.payloadUndefined ? undefined : frame.payload) as T,
        executionMeta: buildExecutionMeta(descriptor, startTime),
      }));
    });
    channel.on('execution:error', (frame) => {
      if (frame.requestId !== requestId) { fail(new Error('Execution error request id does not match')); return; }
      const payload = frame.payload;
      if (typeof payload !== 'object' || payload === null || !('envelope' in payload)) {
        fail(new Error('Execution error frame did not contain an error envelope'));
        return;
      }
      if (!('serializedError' in payload) || typeof payload.serializedError !== 'object' || payload.serializedError === null
        || !('name' in payload.serializedError) || typeof payload.serializedError.name !== 'string'
        || !('message' in payload.serializedError) || typeof payload.serializedError.message !== 'string') {
        fail(new Error('Execution error frame did not contain a serialized error'));
        return;
      }
      const errorPayload = payload as { envelope: ErrorEnvelope; serializedError: SerializedError };
      void finish().then(() => reject(new SerializedErrorEnvelopeError(errorPayload.envelope, errorPayload.serializedError)));
    });

    // Handle child exit
    child.on('exit', (code) => {
      if (!completed) {
        void finish().then(() => {
          if (signal?.aborted) {
            reject(new AbortError());
          } else {
            reject(new PluginError(
              `Plugin process exited with code ${code}`,
              'KB_PLUGIN_CRASHED',
              { plugin: descriptor.pluginId }
            ));
          }
        });
      }
    });

    // Handle child error
    child.on('error', (error) => {
      if (!completed) {
        fail(error);
      }
    });
  });
}
