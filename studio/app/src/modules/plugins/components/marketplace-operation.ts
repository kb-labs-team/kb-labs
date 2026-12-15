// Keep in-flight requests independent of the page that started them.
const pending = new Map<string, Promise<unknown>>();

export function runMarketplaceOperation(key: string, execute: () => Promise<unknown>, refresh: () => void): Promise<unknown> {
  const existing = pending.get(key);
  if (existing) return existing;
  const operation = execute().then((result) => {
    refresh();
    return result;
  }).finally(() => { pending.delete(key); });
  pending.set(key, operation);
  return operation;
}
