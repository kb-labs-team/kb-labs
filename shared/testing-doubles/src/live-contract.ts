/**
 * Dual-target live provider contract helpers.
 *
 * By default (`KB_LIVE_CONTRACT` unset) integration tests run against the local
 * `kb-testservices` protocol-double pool. When `KB_LIVE_CONTRACT=1` (or `true`),
 * suites run the same positive/auth contract assertions against real sandbox
 * endpoints configured through environment variables.
 */

export type LiveContractTarget<K extends string> =
  | { readonly mode: 'double' }
  | { readonly mode: 'skip'; readonly missing: readonly K[] }
  | { readonly mode: 'live'; readonly env: Record<K, string> };

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

export function isLiveContractMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyFlag(env.KB_LIVE_CONTRACT);
}

export function isLiveContractRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyFlag(env.KB_LIVE_CONTRACT_REQUIRED);
}

export function resolveLiveContractTarget<K extends string>(
  provider: string,
  requiredKeys: readonly K[],
  env: NodeJS.ProcessEnv = process.env,
): LiveContractTarget<K> {
  if (!isLiveContractMode(env)) {
    return { mode: 'double' };
  }

  const missing: K[] = [];
  const resolved = {} as Record<K, string>;

  for (const key of requiredKeys) {
    const raw = env[key]?.trim();
    if (!raw) {
      missing.push(key);
    } else {
      resolved[key] = raw;
    }
  }

  if (missing.length > 0) {
    if (isLiveContractRequired(env)) {
      throw new Error(
        `Live contract mode is required for "${provider}", but missing env vars: ${missing.join(', ')}`,
      );
    }
    return { mode: 'skip', missing };
  }

  return { mode: 'live', env: resolved };
}
