/**
 * Sandboxed environment variable access
 */

import { matchesPermissionPattern } from '@kb-labs/plugin-contracts';
import type { PermissionSpec, EnvShim } from '@kb-labs/plugin-contracts';
import { isPlatformSecretEnvKey, isSensitiveHostEnvKey } from '../sandbox/sanitize-env.js';

/**
 * Environment variables that are always allowed (safe)
 */
const ALWAYS_ALLOWED = [
  'NODE_ENV',
  'CI',
  'DEBUG',
  'TZ',
  'LANG',
  'LC_ALL',
];

export interface CreateEnvShimOptions {
  permissions: PermissionSpec;
  environment?: Record<string, string | undefined>;
}

/**
 * Create a sandboxed env access function
 *
 * Non-whitelisted vars return undefined (no error thrown).
 * Platform secrets are never exposed; sensitive host credentials are blocked
 * from wildcard grants (e.g. `*` or `OPENAI_*`).
 */
export function createEnvShim(options: CreateEnvShimOptions): EnvShim {
  const { permissions, environment } = options;
  const allowedPatterns = permissions.env?.read ?? [];

  return (key: string): string | undefined => {
    // Check always allowed
    if (ALWAYS_ALLOWED.includes(key)) {
      return environment?.[key] ?? process.env[key];
    }

    // Never expose platform secrets even when explicitly requested
    if (isPlatformSecretEnvKey(key)) {
      return undefined;
    }

    // Check whitelist patterns
    const matchingPatterns = allowedPatterns.filter(pattern => matchesPermissionPattern(key, pattern));

    if (matchingPatterns.length === 0) {
      // Return undefined for non-allowed vars (no error)
      return undefined;
    }

    // Block sensitive host credentials from wildcard grants
    const hasExplicitGrant = matchingPatterns.some(pattern => !pattern.endsWith('*'));
    if (!hasExplicitGrant && isSensitiveHostEnvKey(key)) {
      return undefined;
    }

    return environment?.[key] ?? process.env[key];
  };
}
