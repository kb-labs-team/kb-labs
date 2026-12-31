/**
 * @module @kb-labs/quality/contracts/routes
 * REST API route constants for @kb-labs/quality v2
 */

export const QUALITY_BASE_PATH = '/v1/plugins/quality' as const;

export const QUALITY_ROUTES = {
  /** GET /overview?window=7d|30d|90d */
  OVERVIEW: '/overview',
  /** GET /architecture */
  ARCHITECTURE: '/architecture',
  /** GET /hotspots?window=...&filter=...&zone=...&search=... */
  HOTSPOTS: '/hotspots',
  /** GET /standards */
  STANDARDS: '/standards',
  /** GET /audit?refresh=true|1&only=csv&severity=error|warning|info */
  AUDIT: '/audit',
  /** GET /history?branch=...&limit=... */
  HISTORY: '/history',
  /** POST /providers/refresh */
  PROVIDERS_REFRESH: '/providers/refresh',
  /** GET / PUT /settings */
  SETTINGS: '/settings',
  /** POST /settings/preview */
  SETTINGS_PREVIEW: '/settings/preview',
  /** POST /ratchets */
  RATCHETS: '/ratchets',
  /** POST /ratchets/requests */
  RATCHET_REQUESTS: '/ratchets/requests',
  /** POST /ratchets/requests/sync */
  RATCHET_REQUESTS_SYNC: '/ratchets/requests/sync',
  /** GET /references/standards/:id */
  REFERENCE_STANDARD: '/references/standards/:id',
} as const;

export const QUALITY_FULL_ROUTES = Object.fromEntries(
  Object.entries(QUALITY_ROUTES).map(([k, v]) => [k, `${QUALITY_BASE_PATH}${v}`]),
) as { [K in keyof typeof QUALITY_ROUTES]: string };

export type QualityRoute = (typeof QUALITY_ROUTES)[keyof typeof QUALITY_ROUTES];
