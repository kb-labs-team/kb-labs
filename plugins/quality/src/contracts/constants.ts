/**
 * Constants, cache keys, error codes, and RBAC permission IDs for @kb-labs/quality v2
 */

export const QUALITY_POLICY_SCHEMA = 'kb.quality-policy/1' as const;
export const QUALITY_CONFIG_SECTION = 'plugins.quality' as const;
export const QUALITY_HISTORY_COLLECTION = 'history' as const;
export const QUALITY_EXCEPTION_REQUESTS_COLLECTION = 'exception_requests' as const;
export const QUALITY_RATCHETS_COLLECTION = 'ratchets' as const;
export const QUALITY_SETTINGS_COLLECTION = 'settings_state' as const;
export const QUALITY_HISTORY_MAX_ENTRIES = 500;
export const QUALITY_ACTIVITY_REF_KIND = 'quality-standard' as const;
export const QUALITY_ACTIVITY_CHOICES = ['approve-freeze', 'reject-decompose'] as const;

export const QUALITY_CACHE_PREFIX = 'quality:' as const;

export const CACHE_KEYS = {
  FILE_INDEX: 'quality:file-index:v2',
  GIT_LOG_90D: 'quality:snap:git-log-90d',
  OVERVIEW: 'quality:snap:overview',
  ARCHITECTURE: 'quality:snap:architecture',
  HOTSPOTS: 'quality:snap:hotspots',
  STANDARDS: 'quality:snap:standards',
  DEVKIT_DEPS: 'quality:snap:devkit-deps',
  DEVKIT_CHECK: 'quality:snap:devkit-check',
  DEVKIT_AUDIT: 'quality:snap:devkit-audit',
  KNIP: 'quality:snap:knip',
  PROVIDER_EPOCH: 'quality:provider-epoch',
  LOCK_PREFIX: 'quality:lock:',
} as const;

export const CACHE_TTLS = {
  FAST_MS: 5 * 60_000,
  DEVKIT_MS: 30 * 60_000,
  KNIP_MS: 30 * 60_000,
  FILE_INDEX_MS: 6 * 60 * 60_000,
  LOCK_MS: 30_000,
} as const;

export const QUALITY_ERROR_CODES = {
  GATE_FAILED: 'QUALITY_GATE_FAILED',
  INVALID_INPUT: 'KB_RUNTIME_INPUT_INVALID',
  NOT_FOUND: 'KB_RUNTIME_RESOURCE_NOT_FOUND',
  PROVIDER_UNAVAILABLE: 'QUALITY_PROVIDER_UNAVAILABLE',
  ACTIVITY_UNAVAILABLE: 'QUALITY_ACTIVITY_UNAVAILABLE',
} as const;

export const QUALITY_RBAC_PERMISSIONS = {
  /** Allows downward debt-ceiling tightening and triggering provider scan refreshes (`developer` + `admin`). */
  RATCHET_TIGHTEN: 'ratchet-tighten',
  /** Allows editing `kb.config.jsonc` (`plugins.quality`) budgets/zones/guards and freezing/raising debt ceilings (`admin` only). */
  MANAGE: 'manage',
} as const;

export const QUALITY_SCAN_LIMITS = {
  MAX_FILES: 50_000,
  MAX_FILE_BYTES: 2 * 1024 * 1024,
  FILE_READ_CONCURRENCY: 64,
  GIT_LOG_MAX_COMMITS: 1_500,
  GIT_SHELL_MAX_OUTPUT_BYTES: 32 * 1024 * 1024,
  KNIP_TIMEOUT_MS: 60_000,
  DEVKIT_TIMEOUT_MS: 30_000,
} as const;
