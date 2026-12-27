/**
 * Registers the cooperative ESM `node:module` `register()` loader hook once per
 * worker/subprocess and updates its policy idempotently over a `MessagePort`.
 */

import * as nodeModule from 'node:module';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import type {
  EsmLoaderInitData,
  EsmPermissionError,
  EsmViolationTelemetry,
} from './esm-loader-hooks.js';
import type { ModulePolicyPermissions, SandboxMode } from './module-policy.js';

export interface RegisterEsmSandboxOptions {
  pluginRootUrl: string;
  permissions: ModulePolicyPermissions;
  mode?: SandboxMode;
  /** Override loader hook module URL (defaults to sibling `./esm-loader-hooks.js`). */
  hooksUrl?: string | URL;
  /** Throw a `PERMISSION_DENIED` error if hooks cannot be registered. Defaults to `mode === 'enforce'`. */
  failClosed?: boolean;
  /** Optional telemetry listener for blocked/warned ESM module resolutions. */
  onViolation?: (event: EsmViolationTelemetry) => void;
}

export interface EsmSandboxHandle {
  readonly active: boolean;
  readonly reason?: 'register-unavailable' | 'register-failed';
  readonly updated?: boolean;
  readonly mode: SandboxMode;
  deactivate(): Promise<void>;
}

const CONTROL_ACK_TIMEOUT_MS = 5_000;

interface PendingAck {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveEsmSandbox {
  port: MessagePort;
  nextSeq: number;
  policyKey: string;
  mode: SandboxMode;
  enabled: boolean;
  onViolation: ((event: EsmViolationTelemetry) => void) | undefined;
  pendingAcks: Map<number, PendingAck>;
  controlChain: Promise<void>;
}

let activeState: ActiveEsmSandbox | undefined;

function createSandboxError(message: string, specifier: string, cause?: unknown): EsmPermissionError {
  const error = Object.assign(new Error(`[SANDBOX] ${message}`), {
    name: 'PermissionError',
    code: 'PERMISSION_DENIED' as const,
    specifier,
    kind: 'module' as const,
    ...(cause !== undefined ? { cause } : {}),
  });
  return error;
}

function isViolationTelemetry(value: unknown): value is EsmViolationTelemetry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'sandbox:violation'
  );
}

function isPolicyUpdatedAck(
  value: unknown,
): value is { type: 'policy-updated'; seq: number; error?: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'policy-updated' &&
    'seq' in value &&
    typeof value.seq === 'number'
  );
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

function serializePolicy(
  pluginRootUrl: string,
  permissions: ModulePolicyPermissions,
  mode: SandboxMode,
): string {
  return JSON.stringify(
    canonicalizeValue({
      pluginRootUrl,
      mode,
      permissions: permissions ?? {},
    }),
  );
}

function defaultViolationReporter(event: EsmViolationTelemetry): void {
  const emoji = event.decision === 'block' ? '🚫' : '⚠️';
  const prefix = event.decision === 'block' ? '[SANDBOX BLOCK]' : '[SANDBOX WARN]';
  process.stderr.write(`${emoji} ${prefix} ${event.kind}: ${event.message}\n`);
}

function runControlSerialized<T>(state: ActiveEsmSandbox, task: () => Promise<T>): Promise<T> {
  const result = state.controlChain.then(task, task);
  state.controlChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function sendControlAndWait(
  state: ActiveEsmSandbox,
  payload:
    | {
        type: 'update-policy';
        pluginRootUrl: string;
        permissions: ModulePolicyPermissions;
        mode: SandboxMode;
        enabled: boolean;
      }
    | {
        type: 'set-enabled';
        enabled: boolean;
      },
): Promise<void> {
  const seq = state.nextSeq++;
  state.port.ref();
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (state.pendingAcks.delete(seq)) {
          reject(
            new Error(
              `Timed out after ${CONTROL_ACK_TIMEOUT_MS}ms waiting for ESM sandbox ack (${payload.type}, seq=${seq}).`,
            ),
          );
        }
      }, CONTROL_ACK_TIMEOUT_MS);
      state.pendingAcks.set(seq, { resolve, reject, timer });
      try {
        state.port.postMessage({ ...payload, seq });
      } catch (error) {
        if (state.pendingAcks.delete(seq)) {
          clearTimeout(timer);
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  } finally {
    state.port.unref();
  }
}

function createHandle(state: ActiveEsmSandbox, mode: SandboxMode, updated: boolean): EsmSandboxHandle {
  return {
    active: true,
    updated,
    mode,
    async deactivate(): Promise<void> {
      await runControlSerialized(state, async () => {
        if (activeState !== state || !state.enabled) {
          return;
        }
        await sendControlAndWait(state, { type: 'set-enabled', enabled: false });
        state.enabled = false;
        state.policyKey = '';
      });
    },
  };
}

/**
 * Register the ESM loader sandbox hook (or update its active policy if already
 * registered in this worker/subprocess).
 */
export async function registerEsmSandbox(
  options: RegisterEsmSandboxOptions,
): Promise<EsmSandboxHandle> {
  const mode: SandboxMode = options.mode ?? 'enforce';
  const failClosed = options.failClosed ?? mode === 'enforce';
  const policyKey = serializePolicy(options.pluginRootUrl, options.permissions, mode);

  if (activeState) {
    const state = activeState;
    return runControlSerialized(state, async () => {
      if (state.enabled && state.policyKey === policyKey) {
        state.onViolation = options.onViolation;
        state.mode = mode;
        return createHandle(state, mode, false);
      }
      await sendControlAndWait(state, {
        type: 'update-policy',
        pluginRootUrl: options.pluginRootUrl,
        permissions: options.permissions,
        mode,
        enabled: true,
      });
      state.policyKey = policyKey;
      state.enabled = true;
      state.mode = mode;
      state.onViolation = options.onViolation;
      return createHandle(state, mode, true);
    });
  }

  const registerFn = nodeModule.register;
  if (typeof registerFn !== 'function') {
    const message =
      'ESM sandbox requires node:module register(), which is unavailable in this runtime.';
    if (failClosed) {
      throw createSandboxError(message, options.pluginRootUrl);
    }
    process.stderr.write(`⚠️ [SANDBOX WARN] ${message}\n`);
    return {
      active: false,
      reason: 'register-unavailable',
      mode,
      async deactivate() {},
    };
  }

  const hooksUrl = options.hooksUrl ?? new URL('./esm-loader-hooks.js', import.meta.url);
  const { port1, port2 } = new MessageChannel();

  const state: ActiveEsmSandbox = {
    port: port2,
    nextSeq: 1,
    policyKey,
    mode,
    enabled: true,
    onViolation: options.onViolation,
    pendingAcks: new Map(),
    controlChain: Promise.resolve(),
  };

  port2.on('message', (message: unknown) => {
    if (isPolicyUpdatedAck(message)) {
      const pending = state.pendingAcks.get(message.seq);
      if (pending) {
        state.pendingAcks.delete(message.seq);
        clearTimeout(pending.timer);
        if (typeof message.error === 'string' && message.error.length > 0) {
          pending.reject(new Error(`ESM sandbox policy update rejected: ${message.error}`));
        } else {
          pending.resolve();
        }
      }
      return;
    }
    if (isViolationTelemetry(message)) {
      const reporter = state.onViolation ?? defaultViolationReporter;
      reporter(message);
    }
  });

  port2.on('close', () => {
    for (const [seq, pending] of state.pendingAcks) {
      state.pendingAcks.delete(seq);
      clearTimeout(pending.timer);
      pending.reject(new Error('ESM sandbox control port closed before policy update was acknowledged.'));
    }
  });

  port2.unref();

  const initData: EsmLoaderInitData = {
    pluginRootUrl: options.pluginRootUrl,
    permissions: options.permissions,
    mode,
    port: port1,
    enabled: true,
  };

  try {
    registerFn(hooksUrl, {
      parentURL: import.meta.url,
      data: initData,
      transferList: [port1],
    });
  } catch (error) {
    port1.close();
    port2.close();
    const detail = error instanceof Error ? error.message : String(error);
    const message = `Failed to register ESM sandbox loader hook (${String(hooksUrl)}): ${detail}`;
    if (failClosed) {
      throw createSandboxError(message, options.pluginRootUrl, error);
    }
    process.stderr.write(`⚠️ [SANDBOX WARN] ${message}\n`);
    return {
      active: false,
      reason: 'register-failed',
      mode,
      async deactivate() {},
    };
  }

  activeState = state;
  return createHandle(state, mode, false);
}
