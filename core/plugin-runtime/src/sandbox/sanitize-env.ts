/**
 * Child process environment sanitization helpers.
 *
 * Strips platform internal secrets and dangerous dynamic-loader / shell /
 * Node injection variables before spawning child processes.
 */

import { PermissionError } from '@kb-labs/plugin-contracts';

export const PLATFORM_SECRET_ENV_KEYS: readonly string[] = Object.freeze([
  'GATEWAY_INTERNAL_SECRET',
  'GATEWAY_JWT_SECRET',
  'KB_STATE_DAEMON_SECRET',
  'KB_HOST_CONTROL_TOKEN',
  'KB_REGISTRY_SIGNING_KEY',
  'KB_INTERNAL_SECRET',
  'KB_PLATFORM_SOCKET_TOKEN',
  'KB_PLATFORM_SOCKET_PATH',
  'KB_AUTH_SECRET',
  'KB_PROJECT_RUNTIME_TOKEN',
  'KB_RUNTIME_TOKEN',
  'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD',
]);

export const HOST_SECRET_ENV_KEYS: readonly string[] = Object.freeze([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DATABASE_URL',
  'REDIS_URL',
  'MONGODB_URI',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);

export const SENSITIVE_HOST_ENV_KEYS: readonly string[] = Object.freeze([
  ...PLATFORM_SECRET_ENV_KEYS,
  ...HOST_SECRET_ENV_KEYS,
]);

export const PLATFORM_SECRET_ENV_PREFIXES: readonly string[] = Object.freeze([
  'GATEWAY_',
  'KB_MCP_VAULT_',
  'KB_MCP_OAUTH_',
  'SOPS_AGE_KEY',
]);

export const SENSITIVE_HOST_ENV_SUFFIXES: readonly string[] = Object.freeze([
  '_INTERNAL_SECRET',
  '_PRIVATE_KEY',
]);

export const DANGEROUS_INJECTION_ENV_KEYS: readonly string[] = Object.freeze([
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
]);

/**
 * Variables preserved from the host environment but blocked from explicit
 * child-process overrides because redirecting them hijacks executed binaries.
 */
export const DANGEROUS_OVERRIDE_ONLY_ENV_KEYS: readonly string[] = Object.freeze([
  'PATH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_SSH',
  'GIT_ASKPASS',
  'GIT_EXTERNAL_DIFF',
  'NODE_PATH',
  'PYTHONPATH',
  'ZDOTDIR',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'IFS',
  'CDPATH',
  'LESSOPEN',
  'LESSCLOSE',
]);

const PLATFORM_SECRET_ENV_SET = new Set(PLATFORM_SECRET_ENV_KEYS.map((key) => key.toUpperCase()));
const SENSITIVE_HOST_ENV_SET = new Set(SENSITIVE_HOST_ENV_KEYS.map((key) => key.toUpperCase()));
const DANGEROUS_INJECTION_ENV_SET = new Set(DANGEROUS_INJECTION_ENV_KEYS.map((key) => key.toUpperCase()));
const DANGEROUS_OVERRIDE_ONLY_ENV_SET = new Set(DANGEROUS_OVERRIDE_ONLY_ENV_KEYS.map((key) => key.toUpperCase()));

/**
 * Returns true if `key` is a KB Labs platform secret (case-insensitive) that
 * must never be exposed to plugins or overridden in child processes.
 */
export function isPlatformSecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    PLATFORM_SECRET_ENV_SET.has(upper) ||
    PLATFORM_SECRET_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    upper.endsWith('_INTERNAL_SECRET')
  );
}

/**
 * Returns true if `key` is a sensitive host credential or platform secret
 * (case-insensitive) that must be blocked from wildcard `env.read: ['*']`
 * forwarding and implicit host `process.env` inheritance.
 */
export function isSensitiveHostEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    isPlatformSecretEnvKey(upper) ||
    SENSITIVE_HOST_ENV_SET.has(upper) ||
    SENSITIVE_HOST_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix))
  );
}

/**
 * Return a copy of `env` with undefined values, host credentials, and platform
 * secrets removed. Non-secret variables (e.g. `NODE_ENV`, `PATH`, `FOO`) are kept.
 */
export function filterSensitiveHostEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isSensitiveHostEnvKey(key)) {
      continue;
    }
    filtered[key] = value;
  }
  return filtered;
}

function isDangerousInjectionEnvKey(key: string): boolean {
  return DANGEROUS_INJECTION_ENV_SET.has(key.toUpperCase());
}

function isDangerousOverrideOnlyEnvKey(key: string): boolean {
  return DANGEROUS_OVERRIDE_ONLY_ENV_SET.has(key.toUpperCase());
}

export interface AssertSafeChildEnvOverridesOptions {
  pluginId?: string;
  permission?: string;
  blockPlatformSecrets?: boolean;
}

/**
 * Validate explicit environment overrides passed by a plugin or command.
 * Throws PermissionError when a dangerous injection variable (or, when
 * `blockPlatformSecrets` is true, a platform secret variable) is overridden.
 */
export function assertSafeChildEnvOverrides(
  overrides?: Readonly<Record<string, string | undefined>>,
  options: AssertSafeChildEnvOverridesOptions = {},
): void {
  if (!overrides) {
    return;
  }

  const plugin = options.pluginId ?? 'unknown';
  const permission = options.permission ?? 'plugin.shell.env';

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      continue;
    }
    if (isDangerousInjectionEnvKey(key) || isDangerousOverrideOnlyEnvKey(key)) {
      throw new PermissionError(
        `Dangerous environment variable override blocked: ${key}`,
        { plugin, permission },
      );
    }
    if (options.blockPlatformSecrets && isPlatformSecretEnvKey(key)) {
      throw new PermissionError(
        `Platform secret environment variable override blocked: ${key}`,
        { plugin, permission },
      );
    }
  }
}

/**
 * Build a sanitized environment dictionary for spawned child processes.
 *
 * - Strips platform secret keys, any `*_INTERNAL_SECRET` key, and dangerous
 *   injection keys from `baseEnv`.
 * - Rejects dangerous injection keys present in `overrides` with PermissionError
 *   (case-insensitive).
 * - Strips platform secret keys (and `*_INTERNAL_SECRET`) from `overrides`
 *   before merging.
 */
export function sanitizeChildEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (isSensitiveHostEnvKey(key) || isDangerousInjectionEnvKey(key)) {
      continue;
    }
    sanitized[key] = value;
  }

  if (overrides) {
    assertSafeChildEnvOverrides(overrides);
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        continue;
      }
      if (isPlatformSecretEnvKey(key)) {
        continue;
      }
      sanitized[key] = value;
    }
  }

  return sanitized;
}
