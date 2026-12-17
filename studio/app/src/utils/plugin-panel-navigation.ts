import type { StudioPanelDestination } from '@kb-labs/plugin-contracts';

export function buildPanelDestinationUrl(
  destination: StudioPanelDestination,
  query?: Readonly<Record<string, string>>,
): string | null {
  if (!destination.path.startsWith('/p/') || /[?#\\]/.test(destination.path)) { return null; }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (!destination.queryKeys?.includes(key) || typeof value !== 'string') { return null; }
    params.set(key, value);
  }
  const search = params.toString();
  return destination.path + (search ? '?' + search : '');
}
