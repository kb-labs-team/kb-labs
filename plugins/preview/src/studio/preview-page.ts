import type { ManifestV3, StudioMenuEntry, StudioPageEntry } from '@kb-labs/sdk';
import {
  PREVIEW_BASE_PATH,
  PREVIEW_ROUTES,
  type PreviewTunnel,
  type PreviewTunnelStatus,
} from '../contracts/index.js';

export interface PreviewTunnelView {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly target: string;
  readonly path: string;
  readonly status: PreviewTunnelStatus;
  readonly expiresAt: string;
  readonly stoppedAt?: string;
}

export interface PreviewPageDescriptor {
  readonly pluginId: string;
  readonly pageId: string;
  readonly title: string;
  readonly route: string;
  readonly section: 'delivery';
  readonly apiBasePath: typeof PREVIEW_BASE_PATH;
  readonly routes: typeof PREVIEW_ROUTES;
  readonly page?: StudioPageEntry;
  readonly menu?: StudioMenuEntry;
}

export function buildPreviewPageDescriptor(manifest: ManifestV3): PreviewPageDescriptor {
  const page = manifest.studio?.pages.find((entry) => entry.id === 'preview.overview');
  const menu = manifest.studio?.menus?.find((entry) => entry.id === 'preview');

  return {
    pluginId: manifest.id,
    pageId: page?.id ?? 'preview.overview',
    title: page?.title ?? 'Preview',
    route: page?.route ?? '/p/preview',
    section: 'delivery',
    apiBasePath: PREVIEW_BASE_PATH,
    routes: PREVIEW_ROUTES,
    page,
    menu,
  };
}

export function toPreviewTunnelView(tunnel: PreviewTunnel): PreviewTunnelView {
  return {
    id: tunnel.id,
    name: tunnel.name,
    url: tunnel.url,
    target: `${tunnel.targetHost}:${tunnel.targetPort}`,
    path: tunnel.path,
    status: tunnel.status,
    expiresAt: tunnel.expiresAt,
    ...(tunnel.stoppedAt ? { stoppedAt: tunnel.stoppedAt } : {}),
  };
}
