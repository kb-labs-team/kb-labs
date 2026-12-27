/**
 * Sandbox hardening via monkey-patching
 *
 * NOTE: This is NOT 100% secure - a determined attacker can bypass.
 * For true isolation, use container mode (future).
 * This protects against accidental misuse and honest plugins.
 *
 * Key principles:
 * 1. Only patch in subprocess (child process)
 * 2. Make patches reversible (save originals)
 * 3. Start with egress (network) + loud logging
 * 4. Provide visibility via audit trail
 */

import type { PermissionSpec } from '@kb-labs/plugin-contracts';
import { selectPermittedEnvironment } from './environment.js';
import {
  HTTP_FETCH_PROTOCOLS,
  WEBSOCKET_PROTOCOLS,
  matchesNetworkUrlPattern,
} from '../runtime/network-url-pattern.js';
import { createRequire } from 'node:module';

import {
  evaluateModulePolicy,
  type ModuleImportPolicy,
  type SandboxMode,
} from './module-policy.js';

export type { SandboxMode };

export interface SandboxPatchOptions {
  permissions: PermissionSpec & { imports?: ModuleImportPolicy };
  mode?: SandboxMode;
  onViolation?: (event: SandboxViolationEvent) => void;
}

export interface SandboxViolationEvent {
  kind: 'module' | 'fetch' | 'env' | 'exit' | 'fs' | 'tcp' | 'ws';
  target: string;
  decision: 'allow' | 'block';
  message: string;
}

interface PatchRestore {
  (): void;
}

// Store original functions for restoration
const originals = new Map<string, any>();

/**
 * Apply all sandbox patches
 *
 * Returns cleanup function to restore original behavior
 */
export function applySandboxPatches(options: SandboxPatchOptions): PatchRestore {
  const { permissions, mode = 'enforce', onViolation } = options;

  const restoreFns: PatchRestore[] = [];

  // Determine if stack trace should be shown
  // KB_SANDBOX_TRACE=1 - force enable
  // KB_SANDBOX_TRACE=0 - force disable
  // Default: enabled for 'enforce', disabled for 'compat'/'warn'
  const shouldShowTrace = (() => {
    const traceEnv = process.env.KB_SANDBOX_TRACE;
    if (traceEnv === '1') {return true;}
    if (traceEnv === '0') {return false;}
    return mode === 'enforce'; // Default: trace only in enforce mode
  })();

  // Helper to emit violation events
  const emitViolation = (event: SandboxViolationEvent) => {
    // Log to stderr (visible even if stdout captured)
    const emoji = event.decision === 'block' ? '🚫' : '⚠️';
    const prefix = mode === 'enforce' ? '[SANDBOX BLOCK]' : '[SANDBOX WARN]';
    console.error(`${emoji} ${prefix} ${event.kind}: ${event.message}`);

    // Show stack trace to help locate the violation (if enabled)
    if (shouldShowTrace) {
      const stack = new Error().stack;
      if (stack) {
        // Skip first 3 lines (Error, emitViolation, patchXXX function)
        const stackLines = stack.split('\n').slice(3, 8); // Show top 5 frames
        console.error('\n📍 Violation location:');
        stackLines.forEach(line => console.error(`  ${line.trim()}`));
        console.error('');
      }
    }

    // Call custom handler if provided
    onViolation?.(event);
  };

  // 1. Patch require() and process.getBuiltinModule() to block dangerous modules
  restoreFns.push(patchRequire(permissions, mode, emitViolation));
  restoreFns.push(patchGetBuiltinModule(permissions, mode, emitViolation));

  // 2. Patch fetch() for network access control (EGRESS)
  restoreFns.push(patchFetch(permissions, mode, emitViolation));

  // 3. Patch process.env (filter by permissions)
  restoreFns.push(patchProcessEnv(permissions, mode, emitViolation));

  // 4. Patch process.exit() (prevent killing CLI)
  restoreFns.push(patchProcessExit(permissions, mode, emitViolation));

  // 5. Patch process.chdir() (prevent directory escape)
  restoreFns.push(patchProcessChdir(permissions, mode, emitViolation));

  // 6. Patch globalThis.WebSocket (Node 22+ built-in WS egress control)
  restoreFns.push(patchWebSocket(permissions, mode, emitViolation));

  // Return cleanup function
  return () => {
    for (const restore of restoreFns) {
      restore();
    }
    originals.clear();
  };
}

/**
 * Patch Module._load to block dangerous modules using the shared module policy.
 */
function patchRequire(
  permissions: PermissionSpec & { imports?: ModuleImportPolicy },
  mode: SandboxMode,
  emitViolation: (event: SandboxViolationEvent) => void
): PatchRestore {
  // Use createRequire for ESM compatibility
  const require = createRequire(import.meta.url);
  const Module = require('node:module') as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = Module._load;

  if (!originals.has('moduleLoad')) {
    originals.set('moduleLoad', originalLoad);
  }

  Module._load = function sandboxedModuleLoad(request: string, parent: unknown, isMain: boolean) {
    const decision = evaluateModulePolicy(request, permissions, mode);

    if (decision.decision === 'block') {
      const message = decision.message ?? `Module "${request}" is blocked by sandbox policy.`;
      emitViolation({ kind: decision.kind ?? 'module', target: request, decision: 'block', message });
      if (decision.shouldThrow) {
        throw new Error(`[SANDBOX] ${message}`);
      }
    } else if (decision.shouldWarn) {
      if (decision.category === 'fs') {
        console.warn('⚠️  [COMPAT] Direct fs access detected. Using native fs.');
        console.warn('   Migrate to: await ctx.runtime.fs.readFile(path)');
        console.warn('   Set KB_SANDBOX_MODE=enforce to block this in future');
      } else if (decision.category === 'http') {
        const protocol = decision.normalizedSpecifier === 'https' ? 'https' : 'http';
        console.warn(`⚠️  [COMPAT] Direct ${protocol} access detected. Using native ${protocol}.`);
        console.warn('   Migrate to: await ctx.runtime.fetch(url)');
        console.warn('   Set KB_SANDBOX_MODE=enforce to block this in future');
      } else if (decision.category === 'child-process') {
        console.warn('⚠️  [COMPAT] Direct child_process access detected. Using native child_process.');
        console.warn('   Migrate to: await ctx.api.shell.exec(command, args)');
        console.warn('   Set KB_SANDBOX_MODE=enforce to block this in future');
      }
    }

    return originalLoad.call(this, request, parent, isMain);
  };

  // Return restore function
  return () => {
    Module._load = originalLoad;
  };
}

type GetBuiltinModuleFn = (id: string) => unknown;

interface ProcessWithGetBuiltinModule {
  getBuiltinModule?: GetBuiltinModuleFn;
}

/**
 * Patch process.getBuiltinModule() (Node 22.3+/24) to enforce the shared module policy.
 */
function patchGetBuiltinModule(
  permissions: PermissionSpec & { imports?: ModuleImportPolicy },
  mode: SandboxMode,
  emitViolation: (event: SandboxViolationEvent) => void
): PatchRestore {
  const proc = process as unknown as ProcessWithGetBuiltinModule;
  const originalGetBuiltinModule = proc.getBuiltinModule;
  if (typeof originalGetBuiltinModule !== 'function') {
    return () => {};
  }

  if (!originals.has('getBuiltinModule')) {
    originals.set('getBuiltinModule', originalGetBuiltinModule);
  }

  const descriptor = Object.getOwnPropertyDescriptor(process, 'getBuiltinModule');
  const sandboxedGetBuiltinModule: GetBuiltinModuleFn = function sandboxedGetBuiltinModule(id: string) {
    if (typeof id === 'string') {
      const decision = evaluateModulePolicy(id, permissions, mode);
      if (decision.decision === 'block') {
        const message = decision.message ?? `Module "${id}" is blocked by sandbox policy.`;
        emitViolation({ kind: decision.kind ?? 'module', target: id, decision: 'block', message });
        if (decision.shouldThrow) {
          throw Object.assign(new Error(`[SANDBOX] ${message}`), {
            name: 'PermissionError',
            code: 'PERMISSION_DENIED' as const,
            specifier: id,
            kind: decision.kind ?? 'module',
          });
        }
      } else if (decision.shouldWarn) {
        emitViolation({
          kind: decision.kind ?? 'module',
          target: id,
          decision: 'allow',
          message: decision.message ?? `Direct access to "${id}" is deprecated.`,
        });
      }
    }
    return originalGetBuiltinModule.call(process, id);
  };

  proc.getBuiltinModule = sandboxedGetBuiltinModule;

  return () => {
    if (descriptor) {
      Object.defineProperty(process, 'getBuiltinModule', descriptor);
    } else {
      proc.getBuiltinModule = originalGetBuiltinModule;
    }
  };
}

/**
 * Patch globalThis.fetch for network egress control
 */
function patchFetch(
  permissions: PermissionSpec,
  mode: SandboxMode,
  emitViolation: (event: SandboxViolationEvent) => void
): PatchRestore {
  const originalFetch = globalThis.fetch;

  if (!originalFetch) {
    // fetch not available, nothing to patch
    return () => {};
  }

  if (!originals.has('fetch')) {
    originals.set('fetch', originalFetch);
  }

  globalThis.fetch = async function sandboxedFetch(
    input: string | URL | Request,
    init?: RequestInit
  ) {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
    let urlObj: URL | undefined;
    try {
      urlObj = new URL(url);
    } catch {
      urlObj = undefined;
    }
    const targetHost = urlObj?.hostname || url;

    // Check if network access is allowed
    const allowedPatterns = permissions?.network?.fetch ?? [];

    if (allowedPatterns.length === 0) {
      const message = `Network access is blocked. Add "network.fetch" permission to manifest.\nTried to fetch: ${url}`;

      emitViolation({
        kind: 'fetch',
        target: targetHost,
        decision: 'block',
        message,
      });

      if (mode === 'enforce') {
        throw new Error(`[SANDBOX] ${message}`);
      }
    } else {
      const allowed =
        urlObj !== undefined &&
        allowedPatterns.some((pattern: string) =>
          matchesNetworkUrlPattern(url, pattern, HTTP_FETCH_PROTOCOLS)
        );

      if (!allowed) {
        const message =
          `Fetch to "${targetHost}" is not allowed.\n` +
          `Allowed patterns: ${allowedPatterns.join(', ')}\n` +
          `Add to manifest: permissions.network.fetch`;

        emitViolation({
          kind: 'fetch',
          target: targetHost,
          decision: 'block',
          message,
        });

        if (mode === 'enforce') {
          throw new Error(`[SANDBOX] ${message}`);
        }
      }
    }

    return originalFetch(input, init);
  } as typeof fetch;

  // Return restore function
  return () => {
    globalThis.fetch = originalFetch;
  };
}

/**
 * Patch process.env to filter environment variables
 */
function patchProcessEnv(
  permissions: PermissionSpec,
  _mode: SandboxMode,
  _emitViolation: (event: SandboxViolationEvent) => void
): PatchRestore {
  const originalEnv = process.env;

  if (!originals.has('env')) {
    originals.set('env', originalEnv);
  }

  Object.defineProperty(process, 'env', {
    get() {
      return selectPermittedEnvironment(permissions, originalEnv);
    },
    configurable: true, // Allow restoration
    enumerable: true,
  });

  // Return restore function
  return () => {
    Object.defineProperty(process, 'env', {
      value: originalEnv,
      configurable: true,
      enumerable: true,
      writable: false,
    });
  };
}

/**
 * Patch process.exit() to prevent plugins from killing CLI
 */
function patchProcessExit(
  permissions: PermissionSpec,
  mode: SandboxMode,
  emitViolation: (event: SandboxViolationEvent) => void
): PatchRestore {
  const originalExit = process.exit;

  if (!originals.has('exit')) {
    originals.set('exit', originalExit);
  }

  process.exit = function sandboxedExit(code?: number) {
    const message =
      `process.exit() is blocked. Return from handler instead.\n` +
      `Use: return { ok: ${code === 0 ? 'true' : 'false'} }`;

    emitViolation({
      kind: 'exit',
      target: `exit(${code ?? 0})`,
      decision: 'block',
      message,
    });

    if (mode === 'enforce') {
      throw new Error(`[SANDBOX] ${message}`);
    }
  } as typeof process.exit;

  // Return restore function
  return () => {
    process.exit = originalExit;
  };
}

/**
 * Match a URL string against a ws permission pattern.
 *
 * Supported patterns:
 *   '*'                    – allow any WebSocket URL
 *   'wss://*.slack.com'    – protocol + wildcard subdomain
 *   'wss://api.openai.com' – exact protocol + hostname
 *   '*.slack.com'          – any protocol, wildcard subdomain
 *   'api.openai.com'       – any protocol, exact hostname
 */
function matchesWsPattern(pattern: string, url: string): boolean {
  return matchesNetworkUrlPattern(url, pattern, WEBSOCKET_PROTOCOLS);
}

/**
 * Patch globalThis.WebSocket to enforce network.ws.connect[] permissions.
 *
 * Covers Node.js 22+ built-in WebSocket (undici-backed).
 * TODO: does NOT cover the `ws` npm package — it uses net.connect which is
 *   already blocked by patchRequire. A full ws-proxy shim is tracked in:
 *   feat(sandbox): implement TCP net.connect proxy
 */
function patchWebSocket(
  permissions: PermissionSpec,
  mode: SandboxMode,
  emitViolation: (event: SandboxViolationEvent) => void
): PatchRestore {
  const OriginalWebSocket = (globalThis as Record<string, unknown>).WebSocket as
    | (new (...args: unknown[]) => unknown)
    | undefined;

  if (!OriginalWebSocket) {
    // Built-in WebSocket not available (Node < 22), nothing to patch
    return () => {};
  }

  if (!originals.has('WebSocket')) {
    originals.set('WebSocket', OriginalWebSocket);
  }

  const allowedPatterns = permissions.network?.ws?.connect ?? [];

  class SandboxedWebSocket extends (OriginalWebSocket as typeof WebSocket) {
    constructor(url: string | URL, protocols?: string | string[]) {
      const urlStr = url.toString();

      const isAllowed =
        allowedPatterns.length > 0 &&
        allowedPatterns.some(pattern => matchesWsPattern(pattern, urlStr));

      if (!isAllowed) {
        const message =
          allowedPatterns.length === 0
            ? `WebSocket connection to "${urlStr}" is blocked. Add "network.ws.connect" permission to manifest.`
            : `WebSocket connection to "${urlStr}" is not allowed.\n` +
              `Allowed patterns: ${allowedPatterns.join(', ')}\n` +
              `Add to manifest: permissions.network.ws.connect`;

        emitViolation({ kind: 'ws', target: urlStr, decision: 'block', message });

        if (mode === 'enforce') {
          throw new Error(`[SANDBOX] ${message}`);
        }
      }

      super(url, protocols as string);
    }
  }

  (globalThis as Record<string, unknown>).WebSocket = SandboxedWebSocket;

  return () => {
    (globalThis as Record<string, unknown>).WebSocket = OriginalWebSocket;
  };
}

/**
 * Patch process.chdir() to prevent directory escape
 */
function patchProcessChdir(
  permissions: PermissionSpec,
  mode: SandboxMode,
  emitViolation: (event: SandboxViolationEvent) => void
): PatchRestore {
  const originalChdir = process.chdir;

  if (!originals.has('chdir')) {
    originals.set('chdir', originalChdir);
  }

  process.chdir = function sandboxedChdir(directory: string) {
    const message =
      `process.chdir() is blocked. Working directory changes are not allowed.\n` +
      `Current directory is locked to: ${process.cwd()}`;

    emitViolation({
      kind: 'exit', // Reuse 'exit' kind for process control
      target: `chdir(${directory})`,
      decision: 'block',
      message,
    });

    if (mode === 'enforce') {
      throw new Error(`[SANDBOX] ${message}`);
    }
  } as typeof process.chdir;

  // Return restore function
  return () => {
    process.chdir = originalChdir;
  };
}
