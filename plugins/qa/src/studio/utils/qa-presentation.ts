import type {
  LocaleTranslateParams,
  UIBadgeVariant,
  UIMetricBandItem,
  UIStatusMarkTone,
  UITagVariant,
} from '@kb-labs/sdk/studio';
import type {
  E2eErrorCategory,
  QAAttentionMode,
  QACaseCategory,
  QACatalogDefaultScope,
  QAGatesConfig,
  QAIndexCompleteness,
  QAModuleSummary,
  QAOverviewCounts,
  QAProposal,
  QAProposalStatus,
  QAProposalTrigger,
  QAReadinessVerdict,
  QAReleaseProfileConfig,
  QARunFailureItem,
  QASurfaceKind,
  QAVerificationStatus,
} from '../../contracts/index.js';

export type TranslateFn = (
  key: string,
  params?: LocaleTranslateParams,
  fallback?: string,
) => string;

export interface VerdictPresentation {
  tone: UIStatusMarkTone;
  label: string;
}

export function resolveVerdictPresentation(
  verdict: QAReadinessVerdict,
  completeness: QAIndexCompleteness,
  counts: QAOverviewCounts,
  t: TranslateFn,
): VerdictPresentation {
  if (counts.totalCases === 0 || verdict === 'empty') {
    return {
      tone: 'default',
      label: t('overview.verdict.empty', undefined, 'No product cases configured'),
    };
  }
  if (completeness === 'incomplete' || verdict === 'incomplete') {
    return {
      tone: 'error',
      label: t(
        'overview.verdict.incomplete',
        undefined,
        'Catalog incomplete · verification blocked',
      ),
    };
  }
  if (verdict === 'ready' && counts.releaseBlockerCases === 0) {
    return {
      tone: 'success',
      label: t('overview.verdict.ready', undefined, 'Ready for release'),
    };
  }
  return {
    tone: 'error',
    label: t(
      'overview.verdict.blocked',
      { count: counts.releaseBlockerCases },
      '{count, plural, =0 {Not ready for release} one {Not ready for release · # blocker} other {Not ready for release · # blockers}}',
    ),
  };
}

export function buildOverviewMetricItems(
  counts: QAOverviewCounts,
  scope: QACatalogDefaultScope,
  t: TranslateFn,
): UIMetricBandItem[] {
  const activeCases = Math.max(0, counts.totalCases - counts.archivedCases);
  const isAllScope = scope === 'all';

  const verifiedValue = isAllScope
    ? `${counts.verifiedAllCases} / ${activeCases}`
    : `${counts.verifiedReleaseCases} / ${counts.inReleaseCases}`;

  const blockerCount = isAllScope ? counts.unverifiedAllCases : counts.releaseBlockerCases;

  return [
    {
      key: 'verified',
      label: t('overview.metrics.verified', undefined, 'Verified'),
      value: verifiedValue,
      unit: isAllScope
        ? t('overview.metrics.verifiedAllUnit', undefined, 'active cases')
        : t('overview.metrics.verifiedReleaseUnit', undefined, 'in release'),
      hint: t(
        'overview.metrics.verifiedReleaseHint',
        {
          verified: counts.verifiedObligations,
          total: counts.releaseObligations,
        },
        '{verified} of {total} release obligations verified',
      ),
    },
    {
      key: 'blockers',
      label: isAllScope
        ? t('overview.metrics.unverifiedAll', undefined, 'Unverified')
        : t('overview.metrics.blockers', undefined, 'Release blockers'),
      value: blockerCount,
      unit: isAllScope
        ? t('overview.metrics.unverifiedUnit', undefined, 'pending evidence')
        : t('overview.metrics.blockersUnit', undefined, 'failed · skipped · no run'),
      tone: blockerCount > 0 ? 'error' : 'default',
    },
    {
      key: 'outsideRelease',
      label: t('overview.metrics.outsideRelease', undefined, 'Outside release'),
      value: counts.outsideReleaseCases,
      unit: t(
        'overview.metrics.outsideReleaseUnit',
        {
          debt: counts.releaseDebtCases,
          backlog: counts.backlogCases,
          internal: counts.internalCases + counts.unclassifiedCases,
        },
        '{debt} debt · {backlog} backlog · {internal} internal',
      ),
      hint: t(
        'overview.metrics.outsideReleaseHint',
        {
          inRelease: counts.inReleaseCases,
          outside: counts.outsideReleaseCases,
          archived: counts.archivedCases,
          total: counts.totalCases,
        },
        'Total catalog: {inRelease} in release + {outside} outside release + {archived} archived = {total} cases',
      ),
    },
    {
      key: 'unmapped',
      label: t('overview.metrics.unmapped', undefined, 'Unmapped surfaces'),
      value: counts.unmappedSurfaces,
      unit: t('overview.metrics.unmappedUnit', undefined, 'commands · routes · plugins'),
      tone: counts.unmappedSurfaces > 0 ? 'warning' : 'default',
      hint: t(
        'overview.metrics.unmappedHint',
        undefined,
        'Discovered public surfaces without a governing product case',
      ),
    },
  ];
}

export function sortModulesByPriority(modules: readonly QAModuleSummary[]): QAModuleSummary[] {
  return [...modules].sort((a, b) => {
    if (b.blockerCases !== a.blockerCases) {
      return b.blockerCases - a.blockerCases;
    }
    if (b.unmappedSurfaces !== a.unmappedSurfaces) {
      return b.unmappedSurfaces - a.unmappedSurfaces;
    }
    if (b.inReleaseCases !== a.inReleaseCases) {
      return b.inReleaseCases - a.inReleaseCases;
    }
    return a.label.localeCompare(b.label);
  });
}

export function resolveVerificationPresentation(
  status: QAVerificationStatus,
  t: TranslateFn,
): { variant: UIBadgeVariant; label: string } {
  switch (status) {
    case 'verified':
      return {
        variant: 'success',
        label: t('status.verified', undefined, 'Verified'),
      };
    case 'failed':
      return {
        variant: 'error',
        label: t('status.failed', undefined, 'Failed'),
      };
    case 'skipped':
      return {
        variant: 'warning',
        label: t('status.skipped', undefined, 'Skipped'),
      };
    case 'no-run':
      return {
        variant: 'warning',
        label: t('status.noRun', undefined, 'No run'),
      };
    case 'unit-only':
      return {
        variant: 'warning',
        label: t('status.unitOnly', undefined, 'Unit only'),
      };
    case 'uncovered':
      return {
        variant: 'error',
        label: t('status.uncovered', undefined, 'Uncovered'),
      };
    case 'archived':
    default:
      return {
        variant: 'default',
        label: t('status.archived', undefined, 'Archived'),
      };
  }
}

export function resolveStepProfileTone(
  result: 'verified' | 'failed' | 'skipped' | 'no-run' | 'not-required',
  t: TranslateFn,
): { tone: UIStatusMarkTone; label: string; muted?: boolean } {
  switch (result) {
    case 'verified':
      return { tone: 'success', label: t('status.verified', undefined, 'Verified') };
    case 'failed':
      return { tone: 'error', label: t('status.failed', undefined, 'Failed') };
    case 'skipped':
      return { tone: 'warning', label: t('status.skipped', undefined, 'Skipped') };
    case 'no-run':
      return { tone: 'warning', label: t('status.noRun', undefined, 'No run') };
    case 'not-required':
    default:
      return {
        tone: 'default',
        label: t('status.notRequired', undefined, 'Not required'),
        muted: true,
      };
  }
}

export function resolveCategoryPresentation(
  category: QACaseCategory,
  t: TranslateFn,
): { variant: UITagVariant; label: string } {
  switch (category) {
    case 'in-release':
      return { variant: 'info', label: t('category.in-release', undefined, 'In release') };
    case 'release-debt':
      return { variant: 'warning', label: t('category.release-debt', undefined, 'Release debt') };
    case 'backlog':
      return { variant: 'default', label: t('category.backlog', undefined, 'Backlog') };
    case 'internal':
      return { variant: 'neutral', label: t('category.internal', undefined, 'Internal') };
    case 'archived':
      return { variant: 'default', label: t('category.archived', undefined, 'Archived') };
    case 'unclassified':
    default:
      return { variant: 'default', label: t('category.unclassified', undefined, 'Unclassified') };
  }
}

const CANONICAL_MODULES: ReadonlyArray<{ id: string; enLabel: string }> = [
  { id: 'qa', enLabel: 'QA & Verification' },
  { id: 'installer', enLabel: 'Installer & Updates' },
  { id: 'cli', enLabel: 'CLI & Launcher' },
  { id: 'gateway-auth', enLabel: 'Gateway, Auth & RBAC' },
  { id: 'runtime-host', enLabel: 'Host, Runtime & Sandbox' },
  { id: 'marketplace', enLabel: 'Marketplace & Registry' },
  { id: 'plugins-config', enLabel: 'Plugins & Configuration' },
  { id: 'workflows', enLabel: 'Workflows & Automation' },
  { id: 'agents-delivery', enLabel: 'Agents, Commit & Review' },
  { id: 'mind', enLabel: 'Mind & Knowledge' },
  { id: 'studio', enLabel: 'Studio Shell & UI' },
  { id: 'adapters', enLabel: 'Adapters & Data' },
  { id: 'ops-deploy', enLabel: 'Observability, Ops & Deploy' },
  { id: 'platform', enLabel: 'Host, Runtime & Sandbox' },
  { id: 'general', enLabel: 'General' },
];

const MODULE_BY_ID = new Map(CANONICAL_MODULES.map((m) => [m.id, m]));
const MODULE_BY_LABEL_LOWER = new Map(
  CANONICAL_MODULES.map((m) => [m.enLabel.toLowerCase(), m]),
);

export function resolveLocalizedModuleLabel(
  moduleIdOrLabel: string | undefined | null,
  t: TranslateFn,
): string {
  const raw = moduleIdOrLabel?.trim() ?? '';
  if (!raw) {
    return t('module.general', undefined, 'General');
  }
  const byId = MODULE_BY_ID.get(raw.toLowerCase());
  if (byId) {
    return t(`module.${byId.id}`, undefined, byId.enLabel);
  }
  const byLabel = MODULE_BY_LABEL_LOWER.get(raw.toLowerCase());
  if (byLabel) {
    return t(`module.${byLabel.id}`, undefined, byLabel.enLabel);
  }
  return raw;
}

export function formatSurfaceTargetLabel(surfaceId?: string | null): string {
  const trimmed = surfaceId?.trim() ?? '';
  if (!trimmed) {
    return '';
  }
  return trimmed.replace(/^(?:cli|rest|http|plugin|adapter|kb-create|e2e):/i, '').trim() || trimmed;
}

export function resolveSurfaceKindLabel(kind: QASurfaceKind, t: TranslateFn): string {
  switch (kind) {
    case 'cli':
      return t('surfaceKind.cli', undefined, 'CLI command');
    case 'rest':
      return t('surfaceKind.rest', undefined, 'REST route');
    case 'plugin':
      return t('surfaceKind.plugin', undefined, 'Plugin');
    case 'adapter':
      return t('surfaceKind.adapter', undefined, 'Adapter');
    case 'kb-create':
      return t('surfaceKind.kb-create', undefined, 'Installer');
    case 'e2e':
    default:
      return t('surfaceKind.e2e', undefined, 'E2E suite');
  }
}

export function resolveTriggerPresentation(
  trigger: QAProposalTrigger,
  t: TranslateFn,
): { variant: UITagVariant; label: string } {
  switch (trigger) {
    case 'expectation_change':
      return {
        variant: 'warning',
        label: t('trigger.expectation_change', undefined, 'Expectation update'),
      };
    case 'scope_relaxation':
      return {
        variant: 'warning',
        label: t('trigger.scope_relaxation', undefined, 'Scope change'),
      };
    case 'unmapped_surface':
      return {
        variant: 'info',
        label: t('trigger.unmapped_surface', undefined, 'Unmapped surface'),
      };
    case 'new_case':
    default:
      return {
        variant: 'default',
        label: t('trigger.new_case', undefined, 'New case'),
      };
  }
}

export function resolveProposalStatusPresentation(
  status: QAProposalStatus,
  t: TranslateFn,
): { variant: UIBadgeVariant; label: string } {
  switch (status) {
    case 'accepted':
      return { variant: 'success', label: t('proposalStatus.accepted', undefined, 'Accepted') };
    case 'deferred':
      return { variant: 'default', label: t('proposalStatus.deferred', undefined, 'Deferred') };
    case 'superseded':
      return { variant: 'default', label: t('proposalStatus.superseded', undefined, 'Superseded') };
    case 'pending':
    default:
      return { variant: 'warning', label: t('proposalStatus.pending', undefined, 'Pending') };
  }
}

export function resolveFailureReasonPresentation(
  reason: QARunFailureItem['reason'],
  t: TranslateFn,
): { variant: UIBadgeVariant; label: string } {
  switch (reason) {
    case 'skipped':
      return { variant: 'warning', label: t('status.skipped', undefined, 'Skipped') };
    case 'blocked':
      return { variant: 'error', label: t('status.blocked', undefined, 'Blocked') };
    case 'non-zero-exit':
      return { variant: 'error', label: t('status.nonZeroExit', undefined, 'Process error') };
    case 'failed':
    default:
      return { variant: 'error', label: t('status.failed', undefined, 'Failed') };
  }
}

export function resolveFlakyCategoryLabel(category: E2eErrorCategory, t: TranslateFn): string {
  switch (category) {
    case 'infra-timeout':
      return t('runs.flakyCategory.infra-timeout', undefined, 'Infrastructure timeout');
    case 'assertion-race':
      return t('runs.flakyCategory.assertion-race', undefined, 'Timing sensitivity');
    case 'ws-flake':
      return t('runs.flakyCategory.ws-flake', undefined, 'Transport reconnect');
    case 'unknown':
    default:
      return t('runs.flakyCategory.unknown', undefined, 'Unclassified');
  }
}

export function resolveDefaultProposalOption(
  proposal: Pick<QAProposal, 'selectedOption' | 'options'>,
): string {
  if (proposal.selectedOption) {
    return proposal.selectedOption;
  }
  const recommended = proposal.options.find((opt) => opt.recommended);
  if (recommended) {
    return recommended.value;
  }
  return proposal.options[0]?.value ?? '';
}

export function resolveQaRestEndpoint(projectId: string | null, pluginEndpoint: string): string {
  if (!projectId || !pluginEndpoint.startsWith('/v1/plugins/')) {
    return pluginEndpoint;
  }
  const suffix = pluginEndpoint.slice('/v1/'.length).replace(/^\/+/, '');
  return `/api/v1/projects/${encodeURIComponent(projectId)}/rest/${suffix}`;
}

const HEX_DIGEST_RE = /^[0-9a-f]{16,}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatRunIdentifier(runId: string): string {
  const trimmed = runId.trim();
  if (!trimmed) {
    return '—';
  }
  if (HEX_DIGEST_RE.test(trimmed) || UUID_RE.test(trimmed)) {
    return trimmed.slice(0, 8);
  }
  if (trimmed.length <= 32) {
    return trimmed;
  }
  return `${trimmed.slice(0, 14)}…${trimmed.slice(-12)}`;
}

export function stripRedundantTargetPrefix(
  title: string,
  ...targetIds: Array<string | null | undefined>
): string {
  let current = title.trim();
  if (!current) {
    return current;
  }
  current = current.replace(/^Unmapped\s+/i, '').trim();

  const candidates = new Set<string>();
  let hasCaseOrStepTarget = false;
  for (const raw of targetIds) {
    const t = raw?.trim();
    if (!t) {
      continue;
    }
    candidates.add(t);
    const cleaned = formatSurfaceTargetLabel(t);
    if (cleaned) {
      candidates.add(cleaned);
    }
    if (/^S-\d+/i.test(t)) {
      hasCaseOrStepTarget = true;
    }
  }

  for (const candidate of candidates) {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stripped = current
      .replace(new RegExp(`^${escaped}\\s*(?:[—–:-]|·)\\s*`, 'i'), '')
      .trim();
    if (stripped.length > 0 && stripped !== current) {
      current = stripped;
    }
  }

  if (hasCaseOrStepTarget) {
    const strippedCaseOrStep = current
      .replace(/^S-\d+(?:\.\d+)?\s*(?:[—–:-]|·)\s*/i, '')
      .trim();
    if (strippedCaseOrStep.length > 0) {
      current = strippedCaseOrStep;
    }
  }

  return current;
}

function normalizeComparableCopy(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[.!?;:…]+$/g, '')
    .trim()
    .toLowerCase();
}

export function isProposalReasonRedundantWithTitle(
  displayTitle: string,
  reason: string,
): boolean {
  const normTitle = normalizeComparableCopy(displayTitle);
  const normReason = normalizeComparableCopy(reason);
  if (!normTitle || !normReason) {
    return false;
  }
  return normTitle === normReason;
}

export interface SettingsWirePayload {
  values?: Record<string, unknown>;
  ownLayer?: Record<string, unknown>;
  effectiveValues?: Record<string, unknown>;
  effective?: Record<string, unknown>;
  provenance?: Record<string, { layer?: string; source?: string; file?: string }>;
  revision?: string;
  expectedRevision?: string;
  fileRevision?: string;
  registrationId?: string;
}

export interface NormalizedSettingsDocument {
  ownValues: Record<string, unknown>;
  effectiveValues: Record<string, unknown>;
  provenance: Record<string, { layer?: string; source?: string; file?: string }>;
  expectedRevision: string;
  registrationId?: string;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function normalizeSettingsWireDocument(raw: SettingsWirePayload): NormalizedSettingsDocument {
  return {
    ownValues: isPlainRecord(raw.values)
      ? raw.values
      : isPlainRecord(raw.ownLayer)
        ? raw.ownLayer
        : {},
    effectiveValues: isPlainRecord(raw.effectiveValues)
      ? raw.effectiveValues
      : isPlainRecord(raw.effective)
        ? raw.effective
        : {},
    provenance: isPlainRecord(raw.provenance) ? raw.provenance : {},
    expectedRevision: raw.expectedRevision ?? raw.revision ?? raw.fileRevision ?? '',
    ...(typeof raw.registrationId === 'string' && raw.registrationId
      ? { registrationId: raw.registrationId }
      : {}),
  };
}

export interface QAUserSettingsDraft {
  defaultScope: QACatalogDefaultScope;
  attentionMode: QAAttentionMode;
}

export interface QAProjectSettingsDraft {
  casesPath: string;
  profiles: Record<string, QAReleaseProfileConfig>;
  gates: QAGatesConfig;
}

export function computeUserSettingsPatch(
  base: QAUserSettingsDraft,
  draft: QAUserSettingsDraft,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (draft.defaultScope !== base.defaultScope) {
    patch.defaultScope = draft.defaultScope;
  }
  if (draft.attentionMode !== base.attentionMode) {
    patch.attentionMode = draft.attentionMode;
  }
  return patch;
}

export function computeProjectSettingsPatch(
  base: QAProjectSettingsDraft,
  draft: QAProjectSettingsDraft,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const trimmedPath = draft.casesPath.trim();
  if (trimmedPath !== base.casesPath.trim()) {
    patch.casesPath = trimmedPath;
  }
  if (JSON.stringify(draft.profiles) !== JSON.stringify(base.profiles)) {
    patch.profiles = draft.profiles;
  }
  if (JSON.stringify(draft.gates) !== JSON.stringify(base.gates)) {
    patch.gates = draft.gates;
  }
  return patch;
}
