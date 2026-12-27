/**
 * Child process environment sanitization helpers.
 *
 * Strips platform internal secrets and dangerous dynamic-loader / shell /
 * Node injection variables before spawning child processes.
 */

import { PermissionError } from '@kb-labs/plugin-contracts';
import {
  PLATFORM_SECRET_ENV_KEYS,
  HOST_SECRET_ENV_KEYS,
  SENSITIVE_HOST_ENV_KEYS,
  PLATFORM_SECRET_ENV_PREFIXES,
  SENSITIVE_HOST_ENV_SUFFIXES,
  isPlatformSecretEnvKey,
  isSensitiveHostEnvKey,
  filterSensitiveHostEnv,
} from '@kb-labs/core-platform';

export {
  PLATFORM_SECRET_ENV_KEYS,
  HOST_SECRET_ENV_KEYS,
  SENSITIVE_HOST_ENV_KEYS,
  PLATFORM_SECRET_ENV_PREFIXES,
  SENSITIVE_HOST_ENV_SUFFIXES,
  isPlatformSecretEnvKey,
  isSensitiveHostEnvKey,
  filterSensitiveHostEnv,
};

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

const DANGEROUS_INJECTION_ENV_SET = new Set(DANGEROUS_INJECTION_ENV_KEYS.map((key) => key.toUpperCase()));
const DANGEROUS_OVERRIDE_ONLY_ENV_SET = new Set(DANGEROUS_OVERRIDE_ONLY_ENV_KEYS.map((key) => key.toUpperCase()));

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
