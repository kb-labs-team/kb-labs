/**
 * Browser-safe predicate matching `@kb-labs/plugin-contracts`'s `isProcessIdentity`.
 * Used exclusively by Rspack browser bundling (`'@kb-labs/plugin-contracts$'`) so
 * `@kb-labs/workflow-contracts` does not pull Node-only `fs`/`child_process`/`async_hooks`
 * helpers from `@kb-labs/plugin-contracts`'s root barrel into the federated Studio remote.
 */
export function isProcessIdentity(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const identity = value as { pid?: unknown; startTime?: unknown };
  return (
    typeof identity.pid === 'number' &&
    Number.isSafeInteger(identity.pid) &&
    identity.pid > 0 &&
    typeof identity.startTime === 'string' &&
    identity.startTime.length > 0
  );
}
