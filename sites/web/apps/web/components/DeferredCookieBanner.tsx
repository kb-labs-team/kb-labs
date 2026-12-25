'use client';

import dynamic from 'next/dynamic';
import { useRuntimeConfig } from './RuntimeConfigProvider';

// Loaded after hydration — not needed for initial paint
const CookieBanner = dynamic(
  () => import('./CookieBanner').then((m) => m.CookieBanner),
  { ssr: false, loading: () => null },
);

export function DeferredCookieBanner() {
  const { features } = useRuntimeConfig();
  if (!features.cookieBannerEnabled) return null;
  return <CookieBanner />;
}
