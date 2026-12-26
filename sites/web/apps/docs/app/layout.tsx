import type { Metadata } from 'next';
import { SITE_URL } from '@/lib/resolved-docs';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return children;
}
