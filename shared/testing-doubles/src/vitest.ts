import { startTestServicesPool, type TestServicesPool } from './process.js';
import type {
  AcquireInstanceRequest,
  InstanceInfo,
  StartTestServicesPoolOptions,
} from './types.js';

export interface TestServicesFixture {
  pool: TestServicesPool;
  acquire: (spec: AcquireInstanceRequest) => Promise<InstanceInfo>;
  release: (id: string) => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Convenience wrapper for test suites (no Vitest runtime dependency).
 * Tracks every acquired instance and releases/stops everything on `dispose()`.
 */
export async function createTestServicesFixture(
  options?: StartTestServicesPoolOptions,
): Promise<TestServicesFixture> {
  const pool = await startTestServicesPool(options);
  const acquiredIds = new Set<string>();
  let disposed = false;

  const acquire = async (spec: AcquireInstanceRequest): Promise<InstanceInfo> => {
    const instance = await pool.client.acquire(spec);
    acquiredIds.add(instance.id);
    return instance;
  };

  const release = async (id: string): Promise<void> => {
    if (!acquiredIds.delete(id)) {
      await pool.client.release(id);
      return;
    }
    await pool.client.release(id);
  };

  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    const ids = Array.from(acquiredIds);
    acquiredIds.clear();
    await Promise.allSettled(ids.map((id) => pool.client.release(id)));
    await pool.stop();
  };

  return { pool, acquire, release, dispose };
}

/**
 * Run a callback with a managed `kb-testservices` fixture that is always disposed in `finally`.
 */
export async function withTestServices<T>(
  fn: (fixture: TestServicesFixture) => Promise<T>,
  options?: StartTestServicesPoolOptions,
): Promise<T> {
  const fixture = await createTestServicesFixture(options);
  try {
    return await fn(fixture);
  } finally {
    await fixture.dispose();
  }
}
