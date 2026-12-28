/**
 * Shared module resolution policy for CJS (`Module._load`) and ESM (`node:module` `register()`).
 *
 * Kept free of external dependencies and workspace imports so the ESM loader
 * hook worker can bundle it cleanly without host `node_modules`.
 */

export type SandboxMode = 'warn' | 'enforce' | 'compat';

export type ModuleViolationKind = 'module' | 'fs';

export interface ModuleImportPolicy {
  /** Specifiers explicitly denied (deny-first; overrides `allowed`). */
  blocked?: readonly string[];
  /** Specifiers explicitly permitted (with or without `node:` prefix). */
  allowed?: readonly string[];
}

export interface ModulePolicyPermissions {
  fs?: {
    read?: readonly string[];
    write?: readonly string[];
  };
  network?: {
    fetch?: readonly string[];
    tcp?: { connect?: readonly string[] };
    ws?: { connect?: readonly string[] };
  };
  shell?: {
    allow?: readonly string[];
  };
  imports?: ModuleImportPolicy;
}

export type ModulePolicyCategory =
  | 'explicit-blocked'
  | 'explicit-allowed'
  | 'blocked-builtin'
  | 'child-process'
  | 'fs'
  | 'http'
  | 'allowed';

export interface ModulePolicyDecision {
  allowed: boolean;
  decision: 'allow' | 'block';
  shouldThrow: boolean;
  shouldWarn: boolean;
  kind?: ModuleViolationKind;
  category: ModulePolicyCategory;
  normalizedSpecifier: string;
  message?: string;
}

/** Dangerous Node.js built-ins blocked by default in `enforce` and `compat` modes. */
export const BLOCKED_BUILTINS: readonly string[] = [
  'cluster',
  'dgram',
  'dns',
  'dns/promises',
  'http2',
  'inspector',
  'inspector/promises',
  'module',
  'net',
  'repl',
  'sqlite',
  'tls',
  'v8',
  'vm',
  'worker_threads',
];

export const FS_BUILTINS: readonly string[] = ['fs', 'fs/promises'];
export const HTTP_BUILTINS: readonly string[] = ['http', 'https'];
export const CHILD_PROCESS_BUILTINS: readonly string[] = ['child_process'];

const BLOCKED_BUILTIN_SET = new Set(BLOCKED_BUILTINS);
const FS_BUILTIN_SET = new Set(FS_BUILTINS);
const HTTP_BUILTIN_SET = new Set(HTTP_BUILTINS);
const CHILD_PROCESS_BUILTIN_SET = new Set(CHILD_PROCESS_BUILTINS);

/** Strip query/hash fragments and any leading `node:` scheme prefix. */
export function normalizeModuleSpecifier(specifier: string): string {
  const trimmed = specifier.trim();
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  return withoutQuery.startsWith('node:') ? withoutQuery.slice('node:'.length) : withoutQuery;
}

/**
 * Match a module specifier against a policy rule pattern.
 * Supports exact matches (ignoring `node:` prefix) and trailing `/*` prefix rules.
 */
export function matchesModuleSpecifier(specifier: string, pattern: string): boolean {
  const normalizedSpecifier = normalizeModuleSpecifier(specifier);
  const normalizedPattern = normalizeModuleSpecifier(pattern);
  if (normalizedPattern.length === 0) {
    return false;
  }
  if (normalizedPattern.endsWith('/*')) {
    const prefix = normalizedPattern.slice(0, -2);
    return normalizedSpecifier === prefix || normalizedSpecifier.startsWith(`${prefix}/`);
  }
  return normalizedSpecifier === normalizedPattern;
}

export function isBuiltinBlocked(specifier: string): boolean {
  return BLOCKED_BUILTIN_SET.has(normalizeModuleSpecifier(specifier));
}

export function getBlockedModuleAlternative(
  normalizedSpecifier: string,
  permissions?: ModulePolicyPermissions,
): string {
  if (normalizedSpecifier === 'dns' || normalizedSpecifier === 'dns/promises') {
    return 'Network DNS is blocked for security. Use fetch() with hostname instead.';
  }
  if (normalizedSpecifier === 'vm' || normalizedSpecifier === 'worker_threads') {
    return 'Code execution/isolation is not allowed in plugins.';
  }
  if (
    normalizedSpecifier === 'inspector' ||
    normalizedSpecifier === 'inspector/promises' ||
    normalizedSpecifier === 'v8'
  ) {
    return 'Runtime inspection/internals access is not allowed in plugins.';
  }
  if (normalizedSpecifier === 'net' || normalizedSpecifier === 'tls') {
    const tcpHosts = permissions?.network?.tcp?.connect ?? [];
    if (tcpHosts.length > 0) {
      return (
        `TCP permission is declared (${tcpHosts.join(', ')}) but the net/tls proxy is not yet implemented.\n` +
        `Tracked in: feat(sandbox): implement TCP net.connect proxy`
      );
    }
    return (
      'Low-level TCP access requires "network.tcp.connect" permission in the manifest.\n' +
      'If you need HTTP/HTTPS, use ctx.runtime.fetch() instead.'
    );
  }
  return 'If you need this functionality, request it via ctx.platform APIs.';
}

/**
 * Evaluate whether importing or requiring `specifier` is allowed under `permissions` and `mode`.
 *
 * Precedence:
 * 1. `permissions.imports.blocked` (deny-first; overrides `allowed`)
 * 2. `permissions.imports.allowed` (explicit grant)
 * 3. `BLOCKED_BUILTINS` (blocked in `enforce` and `compat`; warned in `warn`)
 * 4. `FS_BUILTINS`, `HTTP_BUILTINS`, `CHILD_PROCESS_BUILTINS` (blocked in `enforce`; warned in `compat`/`warn`)
 */
export function evaluateModulePolicy(
  specifier: string,
  permissions: ModulePolicyPermissions = {},
  mode: SandboxMode = 'enforce',
): ModulePolicyDecision {
  const normalizedSpecifier = normalizeModuleSpecifier(specifier);
  const blockedRules = permissions.imports?.blocked ?? [];
  const allowedRules = permissions.imports?.allowed ?? [];

  if (blockedRules.some((rule) => matchesModuleSpecifier(specifier, rule))) {
    const shouldThrow = mode === 'enforce' || mode === 'compat';
    return {
      allowed: !shouldThrow,
      decision: 'block',
      shouldThrow,
      shouldWarn: !shouldThrow,
      kind: 'module',
      category: 'explicit-blocked',
      normalizedSpecifier,
      message: `Module "${specifier}" is blocked by plugin import policy.`,
    };
  }

  if (allowedRules.some((rule) => matchesModuleSpecifier(specifier, rule))) {
    return {
      allowed: true,
      decision: 'allow',
      shouldThrow: false,
      shouldWarn: false,
      category: 'explicit-allowed',
      normalizedSpecifier,
    };
  }

  if (BLOCKED_BUILTIN_SET.has(normalizedSpecifier)) {
    const shouldThrow = mode === 'enforce' || mode === 'compat';
    const message =
      `Module "${specifier}" is blocked for security.\n` +
      getBlockedModuleAlternative(normalizedSpecifier, permissions);
    return {
      allowed: !shouldThrow,
      decision: 'block',
      shouldThrow,
      shouldWarn: !shouldThrow,
      kind: 'module',
      category: 'blocked-builtin',
      normalizedSpecifier,
      message,
    };
  }

  if (FS_BUILTIN_SET.has(normalizedSpecifier)) {
    if (mode === 'compat' || mode === 'warn') {
      return {
        allowed: true,
        decision: 'allow',
        shouldThrow: false,
        shouldWarn: true,
        kind: 'fs',
        category: 'fs',
        normalizedSpecifier,
        message: 'Direct fs access detected. Migrate to ctx.runtime.fs.',
      };
    }
    return {
      allowed: false,
      decision: 'block',
      shouldThrow: true,
      shouldWarn: false,
      kind: 'fs',
      category: 'fs',
      normalizedSpecifier,
      message:
        `Direct fs access is blocked. Use ctx.runtime.fs instead.\n` +
        `Example: await ctx.runtime.fs.readFile(path)\n` +
        `Docs: https://docs.kb-labs.dev/plugins/filesystem`,
    };
  }

  if (HTTP_BUILTIN_SET.has(normalizedSpecifier)) {
    const protocol = normalizedSpecifier === 'https' ? 'https' : 'http';
    if (mode === 'compat' || mode === 'warn') {
      return {
        allowed: true,
        decision: 'allow',
        shouldThrow: false,
        shouldWarn: true,
        kind: 'module',
        category: 'http',
        normalizedSpecifier,
        message: `Direct ${protocol} access detected. Migrate to ctx.runtime.fetch(url).`,
      };
    }
    return {
      allowed: false,
      decision: 'block',
      shouldThrow: true,
      shouldWarn: false,
      kind: 'module',
      category: 'http',
      normalizedSpecifier,
      message: `Direct ${protocol} access is blocked. Use ctx.runtime.fetch() instead.`,
    };
  }

  if (CHILD_PROCESS_BUILTIN_SET.has(normalizedSpecifier)) {
    if (mode === 'compat' || mode === 'warn') {
      return {
        allowed: true,
        decision: 'allow',
        shouldThrow: false,
        shouldWarn: true,
        kind: 'module',
        category: 'child-process',
        normalizedSpecifier,
        message: 'Direct child_process access detected. Migrate to ctx.api.shell.exec(command, args).',
      };
    }
    return {
      allowed: false,
      decision: 'block',
      shouldThrow: true,
      shouldWarn: false,
      kind: 'module',
      category: 'child-process',
      normalizedSpecifier,
      message:
        `Direct child_process access is blocked. Use ctx.api.shell instead.\n` +
        `Example: await ctx.api.shell.exec('git', ['status'])\n` +
        `Docs: https://docs.kb-labs.dev/plugins/shell`,
    };
  }

  return {
    allowed: true,
    decision: 'allow',
    shouldThrow: false,
    shouldWarn: false,
    category: 'allowed',
    normalizedSpecifier,
  };
}
