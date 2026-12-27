/**
 * Cooperative ESM `node:module` `register()` loader hooks for plugin sandboxing.
 *
 * Runs inside Node's module loader worker thread and must stay completely
 * self-contained (Node built-ins + `./module-policy.js` only).
 *
 * Only enforces policy when `context.parentURL` resolves inside the active
 * `pluginRootUrl` boundary (with separator and `realpath` checks so sibling
 * prefixes like `/plugins/foo-evil` never match `/plugins/foo`).
 */

import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { MessagePort } from 'node:worker_threads';
import {
  evaluateModulePolicy,
  type ModulePolicyPermissions,
  type ModuleViolationKind,
  type SandboxMode,
} from './module-policy.js';

export interface EsmLoaderInitData {
  pluginRootUrl?: string;
  permissions?: ModulePolicyPermissions;
  mode?: SandboxMode;
  port?: MessagePort;
  enabled?: boolean;
}

export interface EsmViolationTelemetry {
  type: 'sandbox:violation';
  kind: ModuleViolationKind;
  target: string;
  decision: 'allow' | 'block';
  message: string;
  parentURL: string;
  specifier: string;
  mode: SandboxMode;
}

export type EsmControlMessage =
  | {
      type: 'update-policy';
      seq: number;
      pluginRootUrl?: string;
      permissions?: ModulePolicyPermissions;
      mode?: SandboxMode;
      enabled?: boolean;
    }
  | {
      type: 'set-enabled';
      seq: number;
      enabled: boolean;
    };

export interface EsmPermissionError extends Error {
  code: 'PERMISSION_DENIED';
  specifier: string;
  parentURL?: string;
  kind: ModuleViolationKind;
}

interface NormalizedRoot {
  rawUrl: string;
  dirUrlPrefix: string;
  dirs: readonly string[];
}

interface ResolveHookContext {
  conditions?: readonly string[];
  importAttributes?: Readonly<Record<string, string>>;
  parentURL?: string;
}

interface ResolveHookOutput {
  url: string;
  format?: string | null;
  importAttributes?: Readonly<Record<string, string>>;
  shortCircuit?: boolean;
}

type NextResolveFn = (
  specifier: string,
  context?: ResolveHookContext,
) => ResolveHookOutput | Promise<ResolveHookOutput>;

interface LoaderState {
  enabled: boolean;
  root: NormalizedRoot | undefined;
  permissions: ModulePolicyPermissions;
  mode: SandboxMode;
  port: MessagePort | undefined;
}

const state: LoaderState = {
  enabled: false,
  root: undefined,
  permissions: {},
  mode: 'enforce',
  port: undefined,
};

const IS_CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

function normalizePathForCompare(pathValue: string): string {
  return IS_CASE_INSENSITIVE_FS ? pathValue.toLowerCase() : pathValue;
}

function isFileUrl(value: string): boolean {
  return /^file:/i.test(value);
}

function normalizePluginRoot(pluginRootUrl: string | undefined): NormalizedRoot | undefined {
  if (!pluginRootUrl || pluginRootUrl.trim().length === 0) {
    return undefined;
  }
  const trimmed = pluginRootUrl.trim();
  const clean = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  let dirPath: string;
  try {
    dirPath = isFileUrl(clean) ? resolve(fileURLToPath(clean)) : resolve(clean);
  } catch {
    return undefined;
  }
  const dirs: string[] = [dirPath];
  try {
    const real = realpathSync(dirPath);
    if (real !== dirPath) {
      dirs.push(real);
    }
  } catch {
    // Root may not exist in synthetic unit tests; keep lexical path check.
  }
  const rawUrl = pathToFileURL(dirPath).href;
  const dirUrlPrefix = rawUrl.endsWith('/') ? rawUrl : `${rawUrl}/`;
  return { rawUrl, dirUrlPrefix, dirs };
}

function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizePathForCompare(rootDir);
  const normCandidate = normalizePathForCompare(candidatePath);
  if (normCandidate === normRoot) {
    return true;
  }
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate.startsWith(prefix);
}

/**
 * Check whether `parentURL` resolves inside `pluginRootUrl` without matching
 * sibling directory prefixes (e.g. `/plugins/foo-evil` vs `/plugins/foo`).
 */
export function isParentInsidePluginRoot(
  parentURL: string | undefined,
  root: NormalizedRoot | undefined,
): boolean {
  if (!parentURL || !root) {
    return false;
  }
  const cleanParent = parentURL.split(/[?#]/, 1)[0] ?? parentURL;
  if (!isFileUrl(cleanParent)) {
    const normParent = normalizePathForCompare(cleanParent);
    const normRawUrl = normalizePathForCompare(root.rawUrl);
    const normDirUrlPrefix = normalizePathForCompare(root.dirUrlPrefix);
    return normParent === normRawUrl || normParent.startsWith(normDirUrlPrefix);
  }
  let candidatePath: string;
  try {
    candidatePath = resolve(fileURLToPath(cleanParent));
  } catch {
    return false;
  }
  if (root.dirs.some((dir) => isInsideDir(dir, candidatePath))) {
    return true;
  }
  try {
    const realCandidate = realpathSync(candidatePath);
    return root.dirs.some((dir) => isInsideDir(dir, realCandidate));
  } catch {
    return false;
  }
}

function createPermissionDeniedError(
  message: string,
  specifier: string,
  parentURL: string | undefined,
  kind: ModuleViolationKind,
): EsmPermissionError {
  return Object.assign(new Error(`[SANDBOX] ${message}`), {
    name: 'PermissionError',
    code: 'PERMISSION_DENIED' as const,
    specifier,
    parentURL,
    kind,
  });
}

function applyControlMessage(message: EsmControlMessage): void {
  if (message.type === 'set-enabled') {
    state.enabled = message.enabled;
    state.port?.postMessage({ type: 'policy-updated', seq: message.seq });
    return;
  }
  if (message.type === 'update-policy') {
    const nextEnabled = message.enabled !== undefined ? message.enabled : state.enabled;
    let nextRoot = state.root;
    if ('pluginRootUrl' in message) {
      const normalized = normalizePluginRoot(message.pluginRootUrl);
      if (normalized !== undefined) {
        nextRoot = normalized;
      } else if (nextEnabled) {
        state.port?.postMessage({
          type: 'policy-updated',
          seq: message.seq,
          error: 'Cannot clear or set an invalid pluginRootUrl while the ESM sandbox is enabled.',
        });
        return;
      } else {
        nextRoot = undefined;
      }
    }
    state.root = nextRoot;
    if (message.permissions !== undefined) {
      state.permissions = message.permissions;
    }
    if (message.mode !== undefined) {
      state.mode = message.mode;
    }
    state.enabled = nextEnabled;
    state.port?.postMessage({ type: 'policy-updated', seq: message.seq });
  }
}

function isControlMessage(value: unknown): value is EsmControlMessage {
  if (typeof value !== 'object' || value === null || !('type' in value) || !('seq' in value)) {
    return false;
  }
  return (
    typeof value.seq === 'number' &&
    (value.type === 'update-policy' || value.type === 'set-enabled')
  );
}

/** Node.js `module.register()` hook initializer. */
export function initialize(data?: EsmLoaderInitData): void {
  state.root = normalizePluginRoot(data?.pluginRootUrl);
  state.permissions = data?.permissions ?? {};
  state.mode = data?.mode ?? 'enforce';
  state.enabled = data?.enabled ?? state.root !== undefined;
  state.port = data?.port;

  if (state.port) {
    state.port.on('message', (message: unknown) => {
      if (isControlMessage(message)) {
        applyControlMessage(message);
      }
    });
  }
}

/** Node.js `module.register()` resolve hook enforcing shared plugin module policy. */
export async function resolveModule(
  specifier: string,
  context: ResolveHookContext,
  nextResolve: NextResolveFn,
): Promise<ResolveHookOutput> {
  if (!state.enabled || !isParentInsidePluginRoot(context.parentURL, state.root)) {
    return nextResolve(specifier, context);
  }

  const parentURL = context.parentURL ?? '';
  const trimmedSpecifier = specifier.trim();
  if (/^(?:data|blob):/i.test(trimmedSpecifier)) {
    const scheme = trimmedSpecifier.slice(0, trimmedSpecifier.indexOf(':') + 1).toLowerCase();
    const message = `Dynamic "${scheme}" URL imports are blocked inside the plugin sandbox.`;
    const telemetry: EsmViolationTelemetry = {
      type: 'sandbox:violation',
      kind: 'module',
      target: specifier,
      decision: 'block',
      message,
      parentURL,
      specifier,
      mode: state.mode,
    };
    state.port?.postMessage(telemetry);
    throw createPermissionDeniedError(message, specifier, context.parentURL, 'module');
  }

  const decision = evaluateModulePolicy(specifier, state.permissions, state.mode);

  if (decision.decision === 'block') {
    const message = decision.message ?? `Module "${specifier}" is blocked by sandbox policy.`;
    const kind: ModuleViolationKind = decision.kind ?? 'module';
    const telemetry: EsmViolationTelemetry = {
      type: 'sandbox:violation',
      kind,
      target: specifier,
      decision: 'block',
      message,
      parentURL,
      specifier,
      mode: state.mode,
    };
    state.port?.postMessage(telemetry);
    if (decision.shouldThrow) {
      throw createPermissionDeniedError(message, specifier, context.parentURL, kind);
    }
  } else if (decision.shouldWarn) {
    const kind: ModuleViolationKind = decision.kind ?? 'module';
    const message = decision.message ?? `Direct import of "${specifier}" is deprecated.`;
    const telemetry: EsmViolationTelemetry = {
      type: 'sandbox:violation',
      kind,
      target: specifier,
      decision: 'allow',
      message,
      parentURL,
      specifier,
      mode: state.mode,
    };
    state.port?.postMessage(telemetry);
  }

  return nextResolve(specifier, context);
}

export { resolveModule as resolve };
