/**
 * @module @kb-labs/gateway-auth/tx-runner
 *
 * Serialized transaction coordinator over `IDocumentDatabase`.
 *
 * Ensures all participating collections have their schemas registered BEFORE
 * `docs.transaction(...)` snapshots state (required by in-memory drivers for
 * complete rollback fidelity) and serializes concurrent transactions per
 * database instance in-process while preserving native driver transactions.
 */

import type {
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';

export type DocumentWriteTarget = IDocumentDatabase | IDocumentTransaction;

const txQueues = new WeakMap<IDocumentDatabase, Promise<void>>();

export async function runInDocumentTransaction<T>(
  docs: IDocumentDatabase,
  ensureSchemas: ReadonlyArray<() => Promise<void>>,
  fn: (tx: IDocumentTransaction) => Promise<T>,
): Promise<T> {
  for (const ensure of ensureSchemas) {
    await ensure();
  }

  const previous = txQueues.get(docs) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => currentGate);
  txQueues.set(docs, chained);

  await previous;
  try {
    return await docs.transaction(fn);
  } finally {
    releaseCurrent();
    if (txQueues.get(docs) === chained) {
      txQueues.delete(docs);
    }
  }
}
