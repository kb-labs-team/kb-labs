import {
  isValidBcp47LocaleTag,
  sanitizePluginI18nDictionary,
  type PluginI18nDictionaryV1,
  type StudioPluginI18nV2,
} from '@kb-labs/plugin-contracts/i18n';

const dictionaryCache = new Map<string, PluginI18nDictionaryV1 | null>();
const inFlight = new Map<string, Promise<PluginI18nDictionaryV1 | null>>();

export interface LocaleFetchScope {
  pluginId: string;
  projectId: string | null;
  i18n?: StudioPluginI18nV2;
  identityScope?: string;
}

function buildCacheKey(scope: LocaleFetchScope, locale: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'ssr';
  return JSON.stringify([
    origin,
    scope.identityScope ?? 'default',
    scope.projectId ?? '_none',
    scope.pluginId,
    scope.i18n?.revision ?? '0',
    locale,
  ]);
}

function buildLocaleUrl(i18n: StudioPluginI18nV2, locale: string): string {
  const base = i18n.resourcesBaseUrl.replace(/\/$/, '');
  return `${base}/${encodeURIComponent(locale)}.json?v=${encodeURIComponent(i18n.revision)}`;
}

/** Return cached dictionary (`undefined` if not yet fetched, `null` if unavailable/invalid). */
export function getCachedPluginLocaleDictionary(
  scope: LocaleFetchScope,
  locale: string,
): PluginI18nDictionaryV1 | null | undefined {
  if (!scope.i18n || !isValidBcp47LocaleTag(locale)) {
    return null;
  }
  return dictionaryCache.get(buildCacheKey(scope, locale));
}

/**
 * Lazily fetch, validate, and cache a plugin's `kb.plugin-i18n/1` dictionary.
 * Deduplicates concurrent requests and fails safe (`null`) on 404/network/invalid JSON.
 */
export function loadPluginLocaleDictionary(
  scope: LocaleFetchScope,
  locale: string,
  options?: { token?: string; fetchImpl?: typeof fetch },
): Promise<PluginI18nDictionaryV1 | null> {
  if (!scope.i18n || !isValidBcp47LocaleTag(locale) || !scope.i18n.locales.includes(locale)) {
    return Promise.resolve(null);
  }
  const key = buildCacheKey(scope, locale);
  if (dictionaryCache.has(key)) {
    return Promise.resolve(dictionaryCache.get(key) ?? null);
  }
  const existing = inFlight.get(key);
  if (existing) {
    return existing;
  }

  const doFetch = options?.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options?.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const promise = doFetch(buildLocaleUrl(scope.i18n, locale), {
    headers,
    credentials: 'include',
  })
    .then(async (res) => {
      if (!res.ok) {
        return null;
      }
      const json = await res.json() as unknown;
      const payload = (json && typeof json === 'object' && 'ok' in json && 'data' in json)
        ? (json as { data: unknown }).data
        : json;
      return sanitizePluginI18nDictionary(payload);
    })
    .catch(() => null)
    .then((result) => {
      dictionaryCache.set(key, result);
      inFlight.delete(key);
      return result;
    });

  inFlight.set(key, promise);
  return promise;
}

/** Clear cached plugin dictionaries (e.g. on sign-out or test teardown). */
export function clearPluginLocaleCache(): void {
  dictionaryCache.clear();
  inFlight.clear();
}
