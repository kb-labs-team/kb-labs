import { useQuery } from '@tanstack/react-query';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import type {
  PluginI18nManifestOverlay,
  StudioManifestI18nBundleV1,
  SupportedStudioLocale,
} from '@kb-labs/plugin-contracts/i18n';
import { studioConfig } from '@/config/studio.config';

const EMPTY_PLUGINS: StudioManifestI18nBundleV1['plugins'] = {};

async function fetchManifestI18nBundle(
  url: string,
  signal: AbortSignal,
  token?: string,
): Promise<StudioManifestI18nBundleV1['plugins']> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { headers, credentials: 'include', signal });
  if (!res.ok) {
    return EMPTY_PLUGINS;
  }
  const json = await res.json() as { ok?: boolean; data?: StudioManifestI18nBundleV1 } | StudioManifestI18nBundleV1;
  const payload = ('data' in json && json.data) ? json.data : json as StudioManifestI18nBundleV1;
  return payload?.plugins ?? EMPTY_PLUGINS;
}

/**
 * Fetches the compact aggregated manifest localization bundle for the active locale
 * without touching or re-initializing `StudioRegistryV2` / Module Federation.
 */
export function useManifestI18nBundle(
  projectId: string | null,
  locale: SupportedStudioLocale,
  apiBaseUrl = studioConfig.apiBaseUrl,
): Record<string, { revision: string; manifest: PluginI18nManifestOverlay }> {
  const enabled = Boolean(projectId && locale !== 'en');
  const path = projectId ? projectServicePath(projectId, 'rest', `studio/i18n/${encodeURIComponent(locale)}.json`) : '';
  const url = path ? `${apiBaseUrl.replace(/\/$/, '')}${path.slice('/api/v1'.length)}` : '';

  const { data } = useQuery({
    queryKey: ['studio-manifest-i18n', url, locale],
    queryFn: ({ signal }) => fetchManifestI18nBundle(url, signal, studioConfig.gatewayToken),
    enabled,
    staleTime: 30_000,
    gcTime: 120_000,
    retry: 1,
  });

  return enabled && data ? data : EMPTY_PLUGINS;
}
