type HistoryStorage = Pick<Storage, 'getItem' | 'setItem'>;
type Destination = { key: string; url: string };

function storageKey(scope: string | undefined, section: string) {
  return JSON.stringify(['kb-studio-section-history', scope, section]);
}

export function readNavigationHistory(storage: HistoryStorage | undefined, scope: string | undefined, section: string): Destination | undefined {
  try {
    const raw = (storage ?? globalThis.sessionStorage).getItem(storageKey(scope, section));
    if (!raw) { return undefined; }
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && 'key' in value && 'url' in value &&
      typeof value.key === 'string' && typeof value.url === 'string' &&
      value.url.startsWith('/') && !value.url.startsWith('//')) {
      return { key: value.key, url: value.url };
    }
  } catch { /* Storage may be disabled or contain an invalid value. */ }
  return undefined;
}

export function writeNavigationHistory(storage: HistoryStorage | undefined, scope: string | undefined, section: string, destination: Destination): void {
  try {
    (storage ?? globalThis.sessionStorage).setItem(storageKey(scope, section), JSON.stringify(destination));
  } catch { /* Navigation remains available without browser storage. */ }
}
