import { randomUUID } from 'node:crypto';
import type { ICache } from '@kb-labs/sdk';
import { CACHE_KEYS, CACHE_TTLS } from '../contracts/index.js';

const inProcessFlights = new Map<string, Promise<unknown>>();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Coordinates singleflight computation across in-process callers and cross-worker
 * processes sharing `ICache` (`setIfNotExists` + `deleteIfEquals`).
 */
export async function withSingleflight<T>(
  cache: ICache | undefined,
  lockName: string,
  resultCacheKey: string | undefined,
  compute: () => Promise<T>,
): Promise<T> {
  const existingFlight = inProcessFlights.get(lockName) as Promise<T> | undefined;
  if (existingFlight) {
    return existingFlight;
  }

  const run = (async (): Promise<T> => {
    if (!cache) {
      return compute();
    }

    const lockKey = `${CACHE_KEYS.LOCK_PREFIX}${lockName}`;
    const token = randomUUID();
    let acquired = false;

    try {
      acquired = await cache.setIfNotExists(lockKey, token, CACHE_TTLS.LOCK_MS);
    } catch {
      return compute();
    }

    if (!acquired && resultCacheKey) {
      const waitStepsMs = [40, 80, 150, 250, 400, 600];
      for (const waitMs of waitStepsMs) {
        await delay(waitMs);
        try {
          const cached = await cache.get<T>(resultCacheKey);
          if (cached !== null && cached !== undefined) {
            return cached;
          }
        } catch {
          break;
        }
      }
    }

    try {
      return await compute();
    } finally {
      if (acquired) {
        try {
          if (typeof cache.deleteIfEquals === 'function') {
            await cache.deleteIfEquals(lockKey, token);
          } else {
            await cache.delete(lockKey);
          }
        } catch {
          // Best-effort lock release; 30s TTL prevents stuck locks.
        }
      }
    }
  })();

  inProcessFlights.set(lockName, run);
  try {
    return await run;
  } finally {
    if (inProcessFlights.get(lockName) === run) {
      inProcessFlights.delete(lockName);
    }
  }
}
