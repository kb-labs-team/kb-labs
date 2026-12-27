/**
 * Pure, browser-safe environment secret classification and filtering helpers.
 *
 * Zero Node built-ins or external dependencies so `@kb-labs/core-platform`
 * remains safe to import from both Node runtimes and browser bundles.
 */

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

const PLATFORM_SECRET_ENV_SET = new Set(PLATFORM_SECRET_ENV_KEYS.map((key) => key.toUpperCase()));
const SENSITIVE_HOST_ENV_SET = new Set(SENSITIVE_HOST_ENV_KEYS.map((key) => key.toUpperCase()));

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
 * Return a copy of `env` with undefined values, platform secrets, and
 * sensitive host suffixes (`_INTERNAL_SECRET`, `_PRIVATE_KEY`) removed.
 * Ordinary host credentials such as `OPENAI_API_KEY` are preserved when
 * explicitly passed by the caller.
 */
export function filterPlatformSecretEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (
      isPlatformSecretEnvKey(upper) ||
      SENSITIVE_HOST_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix))
    ) {
      continue;
    }
    filtered[key] = value;
  }
  return filtered;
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
