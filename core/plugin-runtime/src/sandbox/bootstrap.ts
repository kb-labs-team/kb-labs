/** Child entry point for subprocess and container executions. */

import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStdioChannel } from '@kb-labs/core-ipc';
import type { StdioFrame } from '@kb-labs/core-ipc';
import type { UIFacade } from '@kb-labs/plugin-contracts';
import type { PlatformServices } from '@kb-labs/plugin-contracts';
import { PluginError, platformContext } from '@kb-labs/plugin-contracts';
import { serializeError, toErrorEnvelope } from '@kb-labs/core-platform';
import { createBaseStdoutUI, NOOP_PROMPTS, setJsonMode } from '@kb-labs/shared-cli-ui';
import { createPluginContextV3 } from '../context/index.js';
import { rehydrateWSInput } from '../ws/sender.js';
import type { WSInputReference } from '@kb-labs/plugin-contracts';
import { executeCleanup, type EventEmitterFn } from '../api/index.js';
import type { CleanupFn } from '@kb-labs/plugin-contracts';
import { applySandboxPatches, type SandboxMode } from './harden.js';
import { registerEsmSandbox, type EsmSandboxHandle } from './esm-register.js';
import { setGlobalContext, clearGlobalContext } from './context-holder.js';
import { connectToPlatform, disconnectFromPlatform } from './platform-client.js';
import type { ExecuteMessage } from './ipc-protocol.js';
import { installPlatformResolveHook } from '../platform-resolve/index.js';
import { createDefaultProcessExecutor } from '../process/index.js';

const rawStdout = process.stdout;
const writeRawStdout = rawStdout.write.bind(rawStdout);
const frameWriter = new Writable({
  write(chunk, _encoding, callback) {
    writeRawStdout(chunk, callback);
  },
});
const channel = createStdioChannel(process.stdin, frameWriter);
const abortController = new AbortController();
let started = false;

function capturePluginStdout(): void {
  const capturedWrite: typeof process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) => {
    const encoding = typeof encodingOrCallback === 'string' ? encodingOrCallback : 'utf8';
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    const message = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(encoding);
    const frame: StdioFrame = { type: 'log', level: 'info', message, stream: 'stdout' };
    void channel.send(frame).then(() => done?.()).catch((error: unknown) => {
      const diagnostic = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Plugin stdout could not be framed: ${diagnostic}\n`);
      process.exitCode = 1;
    });
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capturedWrite;
}

capturePluginStdout();
channel.onError((error) => {
  process.stderr.write(`Invalid child control stream: ${error.message}\n`);
  process.exitCode = 1;
  abortController.abort();
});
process.stdin.on('end', () => {
  abortController.abort();
  process.exit();
});

channel.on('execution:cancel', () => abortController.abort());

channel.on('execution:start', (frame) => {
  if (started) {
    process.exitCode = 1;
    process.stderr.write('Received more than one execution start frame.\n');
    return;
  }
  started = true;
  void execute(frame.requestId, frame.payload as ExecuteMessage);
});

void channel.send({ type: 'runtime:ready' }).catch((error: unknown) => {
  const diagnostic = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Runtime readiness frame could not be written: ${diagnostic}\n`);
  process.exitCode = 1;
});

function resolveEsmSandboxMode(): SandboxMode {
  const esmModeEnv = process.env.KB_ESM_SANDBOX_MODE?.trim();
  if (esmModeEnv === 'enforce' || esmModeEnv === 'compat' || esmModeEnv === 'warn') {
    return esmModeEnv;
  }
  if (process.env.KB_SANDBOX_MODE?.trim() === 'enforce') {
    return 'enforce';
  }
  return 'compat';
}

function resolveHandlerImportTarget(modulePath: string, cwd: string): {
  importTarget: string;
  handlerFile: string | undefined;
} {
  const clean = modulePath.split(/[?#]/, 1)[0] ?? modulePath;
  const suffix = modulePath.slice(clean.length);
  if (/^file:/i.test(clean)) {
    try {
      const handlerFile = resolve(fileURLToPath(clean));
      return { importTarget: modulePath, handlerFile };
    } catch {
      return { importTarget: modulePath, handlerFile: undefined };
    }
  }
  if (isAbsolute(clean)) {
    const handlerFile = resolve(clean);
    const importTarget = existsSync(handlerFile)
      ? `${pathToFileURL(handlerFile).href}${suffix}`
      : modulePath;
    return { importTarget, handlerFile };
  }
  const candidate = resolve(cwd, clean);
  if (existsSync(candidate)) {
    return {
      importTarget: `${pathToFileURL(candidate).href}${suffix}`,
      handlerFile: candidate,
    };
  }
  return { importTarget: modulePath, handlerFile: undefined };
}

function resolvePluginRootUrl(modulePath: string, cwd: string, platformRoot?: string): string | undefined {
  const { handlerFile } = resolveHandlerImportTarget(modulePath, cwd);
  if (!handlerFile) {
    return undefined;
  }

  const stopRoot = platformRoot ? resolve(platformRoot) : undefined;
  const startDir = dirname(handlerFile);
  let current = startDir;
  for (;;) {
    if (stopRoot !== undefined && current === stopRoot) {
      break;
    }
    if (existsSync(join(current, 'package.json'))) {
      const parent = dirname(current);
      if (
        basename(current) === 'dist' &&
        parent !== current &&
        (stopRoot === undefined || parent !== stopRoot) &&
        existsSync(join(parent, 'package.json'))
      ) {
        current = parent;
        continue;
      }
      const url = pathToFileURL(current).href;
      return url.endsWith('/') ? url : `${url}/`;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  const fallbackUrl = pathToFileURL(startDir).href;
  return fallbackUrl.endsWith('/') ? fallbackUrl : `${fallbackUrl}/`;
}

async function execute(requestId: string, message: ExecuteMessage): Promise<void> {
  let platform: PlatformServices | undefined;
  let restoreSandbox: (() => void) | undefined;
  let esmSandbox: EsmSandboxHandle | undefined;
  let cleanupStack: CleanupFn[] = [];
  let result: unknown;
  let failure: unknown;
  let sandboxMode: SandboxMode = 'enforce';
  try {
    if (message.requestId !== requestId) {
      throw new Error('Execution start frame request id does not match its payload');
    }
    const { descriptor, handlerPath, input, cwd, outdir, strictFilesystemPermissions } = message;
    // The installed platform root is host execution metadata, not a plugin env
    // permission. Capture it before patchProcessEnv filters process.env for the
    // plugin, then keep it in this host-only local for module resolution.
    const platformRoot = message.platformRoot;
    platform = await connectToPlatform(channel);
    if (message.alreadyGoverned && !platform.processExecutor) {
      // Cooperative shell.allow executes locally inside the child/container
      // boundary and is never proxied back to the host.
      platform = { ...platform, processExecutor: createDefaultProcessExecutor(platform.logger) };
    }
    sandboxMode = (process.env.KB_SANDBOX_MODE || 'enforce') as SandboxMode;
    const esmSandboxMode = resolveEsmSandboxMode();
    restoreSandbox = applySandboxPatches({ permissions: descriptor.permissions, mode: sandboxMode });
    const inputFlags = 'flags' in (input as object) ? (input as { flags: Record<string, unknown> }).flags : {};
    if (Boolean(inputFlags.json)) { setJsonMode(true); }
    const ui: UIFacade = createBaseStdoutUI(NOOP_PROMPTS, () => {});
    const eventEmitter: EventEmitterFn = async (name, payload) => {
      if ((name === 'log.line' || name.endsWith(':log.line'))
        && typeof payload === 'object' && payload !== null) {
        const value = payload as Record<string, unknown>;
        await channel.send({
          type: 'log',
          level: typeof value.level === 'string' ? value.level : 'info',
          message: typeof value.line === 'string' ? value.line : '',
          stream: value.stream === 'stderr' ? 'stderr' : 'stdout',
          meta: typeof value.meta === 'object' && value.meta !== null ? value.meta as Record<string, unknown> : undefined,
        });
      }
    };
    const contextResult = createPluginContextV3({
      descriptor,
      platform,
      ui,
      signal: abortController.signal,
      eventEmitter,
      cwd,
      outdir,
      strictFilesystemPermissions,
      alreadyGoverned: message.alreadyGoverned,
    });
    cleanupStack = contextResult.cleanupStack;
    setGlobalContext(contextResult.context);
    if (descriptor.configSection) {
      const globalWithConfig = globalThis as typeof globalThis & { __KB_CONFIG_SECTION__?: string };
      globalWithConfig.__KB_CONFIG_SECTION__ = descriptor.configSection;
    }
    if (descriptor.pluginId && descriptor.pluginVersion && platform.analytics) {
      try {
        platform.analytics.setSource?.({ product: descriptor.pluginId, version: descriptor.pluginVersion });
      } catch (error) {
        platform.logger?.debug?.('Analytics scope injection skipped (analytics unavailable)', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (platformRoot) {
      installPlatformResolveHook({ platformRoot, anchors: [import.meta.url] });
    }
    const [modulePath = handlerPath, exportName] = handlerPath.split('#', 2);
    const { importTarget, handlerFile } = resolveHandlerImportTarget(modulePath, cwd);
    const pluginRootUrl = resolvePluginRootUrl(handlerFile ?? modulePath, cwd, platformRoot);
    if (pluginRootUrl) {
      esmSandbox = await registerEsmSandbox({
        pluginRootUrl,
        permissions: descriptor.permissions,
        mode: esmSandboxMode,
        onViolation: (event) => {
          const emoji = event.decision === 'block' ? '🚫' : '⚠️';
          const prefix = event.decision === 'block' ? '[SANDBOX BLOCK]' : '[SANDBOX WARN]';
          void channel.send({
            type: 'log',
            level: event.decision === 'block' ? 'error' : 'warn',
            message: `${emoji} ${prefix} ${event.kind}: ${event.message}`,
            stream: 'stderr',
          }).catch((error: unknown) => {
            const diagnostic = error instanceof Error ? error.message : String(error);
            process.stderr.write(`Sandbox violation log could not be framed: ${diagnostic}\n`);
          });
        },
      });
    } else if (esmSandboxMode === 'enforce') {
      throw Object.assign(
        new Error(`[SANDBOX] Unable to resolve plugin root URL for "${modulePath}" in enforce mode.`),
        {
          name: 'PermissionError',
          code: 'PERMISSION_DENIED' as const,
          specifier: modulePath,
          kind: 'module' as const,
        },
      );
    }
    const handlerModule = await import(importTarget);
    const handler = exportName ? handlerModule[exportName] : handlerModule.default ?? handlerModule;
    if (!handler || typeof handler.execute !== 'function') {
      throw new PluginError(`Handler at ${handlerPath} does not export an execute function`, 'KB_PLUGIN_LOAD_FAILED', { plugin: descriptor.pluginId });
    }
    const handlerInput = descriptor.hostType === 'ws'
      ? rehydrateWSInput(input as WSInputReference, platform.websocket)
      : input;
    result = await platformContext.run(contextResult.context.platform, () =>
      handler.execute(contextResult.context, handlerInput),
    );
  } catch (error) {
    failure = error;
  } finally {
    clearGlobalContext();
    const cleanupErrors: unknown[] = [];
    if (platform) {
      try { await executeCleanup(cleanupStack, platform.logger); } catch (error) { cleanupErrors.push(error); }
    }
    try { await esmSandbox?.deactivate(); } catch (error) { cleanupErrors.push(error); }
    try { restoreSandbox?.(); } catch (error) { cleanupErrors.push(error); }
    try { await disconnectFromPlatform(); } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length > 0) {
      failure = failure === undefined
        ? new AggregateError(cleanupErrors, 'Plugin execution cleanup failed')
        : new AggregateError([failure, ...cleanupErrors], 'Plugin execution and cleanup failed');
    }
  }
  if (failure !== undefined) {
    await channel.send({
      type: 'execution:error',
      requestId,
      payload: { envelope: toErrorEnvelope(failure), serializedError: serializeError(failure) },
    });
    return;
  }
  await channel.send({ type: 'execution:result', requestId, payload: result });
}
