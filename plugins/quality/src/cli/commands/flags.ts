export const briefShowFlags = {
  paths: {
    type: 'string' as const,
    description: 'Comma-separated relative file paths to inspect before editing.',
  },
  package: {
    type: 'string' as const,
    description: 'Workspace package name to inspect source files for.',
  },
  json: {
    type: 'boolean' as const,
    description: 'Return structured JSON payload.',
  },
};

export interface BriefShowFlags {
  paths?: string;
  package?: string;
  json?: boolean;
}

export const diffFlags = {
  base: {
    type: 'string' as const,
    description: 'Explicit Git base ref or commit SHA for merge-base comparison.',
  },
  staged: {
    type: 'boolean' as const,
    description: 'Check staged Git index blobs against HEAD instead of the working tree.',
  },
  strict: {
    type: 'boolean' as const,
    description: 'Fail on any violation in touched files even when covered by an active debt ceiling.',
  },
  json: {
    type: 'boolean' as const,
    description: 'Return structured JSON payload.',
  },
};

export interface DiffFlags {
  base?: string;
  staged?: boolean;
  strict?: boolean;
  json?: boolean;
}

export const debtListFlags = {
  kind: {
    type: 'string' as const,
    choices: ['all', 'hotspots', 'ratchets', 'dead-code'] as const,
    description: 'Debt category filter (all, hotspots, ratchets, dead-code).',
  },
  zone: {
    type: 'string' as const,
    description: 'Filter items by architectural zone ID.',
  },
  limit: {
    type: 'number' as const,
    description: 'Maximum number of prioritized debt items to return.',
  },
  json: {
    type: 'boolean' as const,
    description: 'Return structured JSON payload.',
  },
};

export interface DebtListFlags {
  kind?: string;
  zone?: string;
  limit?: number;
  json?: boolean;
}

export const overviewShowFlags = {
  window: {
    type: 'string' as const,
    choices: ['7d', '30d', '90d'] as const,
    description: 'Git activity and trend lookback window (7d, 30d, 90d).',
  },
  json: {
    type: 'boolean' as const,
    description: 'Return structured JSON payload.',
  },
};

export interface OverviewShowFlags {
  window?: string;
  json?: boolean;
}

export const ratchetUpdateFlags = {
  action: {
    type: 'string' as const,
    choices: ['tighten', 'freeze', 'lock-strict'] as const,
    required: true,
    description: 'Ceiling mutation action: tighten (downward only), freeze (capture current), or lock-strict (0).',
  },
  standard: {
    type: 'string' as const,
    required: true,
    description: 'Standard identifier (e.g. budgets:prod-file-error, arch:zone-boundaries).',
  },
  reason: {
    type: 'string' as const,
    description: 'Optional audit rationale recorded with the debt ceiling.',
  },
  json: {
    type: 'boolean' as const,
    description: 'Return structured JSON payload.',
  },
};

export interface RatchetUpdateFlags {
  action?: string;
  /** Back-compat alias accepted by in-process command tests. */
  mode?: string;
  standard?: string;
  reason?: string;
  json?: boolean;
  'dry-run'?: boolean;
}

export const ratchetRequestFlags = {
  standard: {
    type: 'string' as const,
    required: true,
    description: 'Breached standard identifier (e.g. budgets:prod-file-error, arch:zone-boundaries).',
  },
  reason: {
    type: 'string' as const,
    required: true,
    description: 'Engineering justification shown to the human operator in Studio Activity Inbox.',
  },
  json: {
    type: 'boolean' as const,
    description: 'Return structured JSON payload.',
  },
};

export interface RatchetRequestFlags {
  standard?: string;
  reason?: string;
  json?: boolean;
}

export const ratchetSyncFlags = {
  'request-id': {
    type: 'string' as const,
    description: 'Optional specific Activity interaction ID to reconcile.',
  },
  json: {
    type: 'boolean' as const,
    description: 'Return structured JSON payload.',
  },
};

export interface RatchetSyncFlags {
  'request-id'?: string;
  json?: boolean;
}

export const auditShowFlags = {
  only: {
    type: 'string' as const,
    description: 'Comma-separated detector IDs to include (dead-checks, uncovered-surface, zone-drift, ci-semantics).',
  },
  severity: {
    type: 'string' as const,
    choices: ['error', 'warning', 'info'] as const,
    description: 'Filter findings by severity (error, warning, info).',
  },
  refresh: {
    type: 'boolean' as const,
    description: 'Bypass cached audit snapshot and rerun kb-devkit audit.',
  },
  strict: {
    type: 'boolean' as const,
    description: 'Fail with exit code 1 when any active error, warning, or unavailable/error audit state occurs.',
  },
  'no-baseline': {
    type: 'boolean' as const,
    description: 'Ignore .kb/devkit-audit-baseline.json and report all findings as active.',
  },
  'include-baselined': {
    type: 'boolean' as const,
    description: 'Include baselined findings in returned lists while preserving summary counts.',
  },
  json: {
    type: 'boolean' as const,
    description: 'Return structured JSON payload.',
  },
};

export interface AuditShowFlags {
  only?: string;
  severity?: string;
  refresh?: boolean;
  strict?: boolean;
  'no-baseline'?: boolean;
  'include-baselined'?: boolean;
  json?: boolean;
}
