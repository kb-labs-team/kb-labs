/**
 * @module @kb-labs/studio-app/pages/admin-quotas-page
 *
 * Quotas & Limits Hub (`/admin/platform/quotas`) implementing ADR-0075 (Rev 10):
 *   - 6 UI states: loading, empty (calm local usage), populated, partial failure
 *     (unpriced calls), degraded (volatile KV warning), error (with Retry).
 *   - 4-tier scope filter (Installation when operator/local, Organization,
 *     Project defaults, Member defaults).
 *   - Hairline grouped sections: AI & Models, Data & Storage, Workspace & Operations.
 *   - Preset Diff Preview Modal (Monitor only, Balanced Team, Strict Sandbox)
 *     + Undo / Restore previous revision showing monotonic policyRevision.
 *   - UIDrawer Policy Editor with dual-unit inputs, Honest Historical Backtest,
 *     Effective Bottleneck Explain, +25% boost, Reset window, Reconcile, and Delete.
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIBadge,
  UIButton,
  UIConfirmModal,
  UIDrawer,
  UIDropdown,
  UIField,
  UIIcon,
  UIInput,
  UIModal,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISkeletonTable,
  UITabs,
  UITag,
  type UIDropdownProps,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import {
  ModelPricingPanel,
  type PricingDeepLinkTarget,
} from '@/modules/admin/model-pricing-panel';
import {
  applyQuotaPreset,
  boostAdminQuotaPolicy,
  bytesToEditable,
  computeBarSegments,
  computeBoostPlus25Canonical,
  createAdminQuotaPolicy,
  deleteAdminQuotaPolicy,
  extractQuotaErrorMessage,
  fetchAdminQuotas,
  fetchQuotaBacktest,
  formatCanonicalValue,
  formatNanoUsd,
  formatUtcResetShort,
  getAllowedWindowsForMetric,
  getDefaultMetricForResource,
  getQuotaMetricMeta,
  nanoUsdToEditableString,
  parseBytesToCanonical,
  parseDecimalUsdToNano,
  previewQuotaPreset,
  QUOTA_METRICS_META,
  reconcileAdminQuotas,
  resetAdminQuotaWindow,
  safeBigInt,
  undoQuotaPolicyRevision,
  updateAdminQuotaPolicy,
  type AdminQuotasResponseDto,
  type PricingResourceDto,
  type QuotaBacktestResponseDto,
  type QuotaBalanceViewDto,
  type QuotaCategoryKey,
  type QuotaMetric,
  type QuotaMode,
  type QuotaPolicyDto,
  type QuotaPolicyMutationPayload,
  type QuotaPresetId,
  type QuotaPresetPreviewResponseDto,
  type QuotaScopeType,
  type QuotaUnpricedModelPolicy,
  type QuotaWindow,
} from '@/modules/admin/quotas-api';
import styles from './quotas.module.css';

type ScopeFilter = 'installation' | 'tenant' | 'project_default' | 'user_default' | 'overrides';
type OverrideScopeType = 'app' | 'user' | 'automation' | 'project';

const OVERRIDE_SCOPE_TYPES: readonly OverrideScopeType[] = ['app', 'user', 'automation', 'project'];

function isOverrideScopeType(value: string | null): value is OverrideScopeType {
  return value === 'app' || value === 'user' || value === 'automation' || value === 'project';
}

const CATEGORY_ORDER: readonly QuotaCategoryKey[] = ['ai', 'data', 'workspace'];

const WINDOW_FALLBACKS: Record<QuotaWindow, string> = {
  minute: 'Per minute',
  hour: 'Per hour',
  day: 'Daily (UTC)',
  calendar_month: 'Monthly (UTC)',
  per_call: 'Per request',
  per_execution: 'Per execution',
  gauge: 'Current total',
};

const SCOPE_FALLBACKS: Record<QuotaScopeType, string> = {
  installation: 'Installation',
  tenant: 'Organization',
  project_default: 'Project defaults',
  project: 'Project',
  user_default: 'Member defaults',
  user: 'Member',
  automation: 'Automation',
  app: 'Platform app',
};

const PRESET_ORDER: readonly QuotaPresetId[] = [
  'monitor-only',
  'balanced-team',
  'strict-sandbox',
];

function parseThresholds(input: string): number[] | null {
  const parts = input
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return [80, 100];
  }
  const nums: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isFinite(n) || n <= 0 || n > 100) {
      return null;
    }
    nums.push(Math.round(n));
  }
  return [...new Set(nums)].sort((a, b) => a - b);
}

function defaultEditableUnit(metric: QuotaMetric, limitCanonical: string): { value: string; unit: 'GiB' | 'MiB' | 'B' | 'k' | 'raw' } {
  const meta = getQuotaMetricMeta(metric);
  if (meta.unitKind === 'usd') {
    return { value: nanoUsdToEditableString(limitCanonical), unit: 'raw' };
  }
  if (meta.unitKind === 'bytes') {
    return bytesToEditable(limitCanonical);
  }
  if (meta.unitKind === 'vectors') {
    const val = safeBigInt(limitCanonical);
    if (val >= 1000n && val % 1000n === 0n) {
      return { value: (val / 1000n).toString(), unit: 'k' };
    }
    return { value: val.toString(), unit: 'raw' };
  }
  return { value: limitCanonical || '0', unit: 'raw' };
}

function parseEditableToCanonical(
  metric: QuotaMetric,
  valueInput: string,
  unit: 'GiB' | 'MiB' | 'B' | 'k' | 'raw',
): { ok: true; canonical: string; usd?: string } | { ok: false } {
  const meta = getQuotaMetricMeta(metric);
  const trimmed = valueInput.trim();
  if (!trimmed) {
    return { ok: false };
  }
  if (meta.unitKind === 'usd') {
    const nano = parseDecimalUsdToNano(trimmed);
    if (nano === null) {
      return { ok: false };
    }
    return { ok: true, canonical: nano, usd: trimmed.replace(/^\$/, '').replace(/,/g, '') };
  }
  if (meta.unitKind === 'bytes') {
    const byteUnit = unit === 'GiB' || unit === 'MiB' || unit === 'B' ? unit : 'GiB';
    const bytes = parseBytesToCanonical(trimmed, byteUnit);
    if (bytes === null) {
      return { ok: false };
    }
    return { ok: true, canonical: bytes };
  }
  if (meta.unitKind === 'vectors' && unit === 'k') {
    if (!/^\d+(?:\.\d{1,3})?$/.test(trimmed)) {
      return { ok: false };
    }
    const [whole = '0', frac = ''] = trimmed.split('.');
    const count = BigInt(whole) * 1000n + BigInt(frac.padEnd(3, '0'));
    return { ok: true, canonical: count.toString() };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false };
  }
  return { ok: true, canonical: BigInt(trimmed).toString() };
}

interface EditorState {
  mode: 'create' | 'edit';
  policy: QuotaPolicyDto | null;
  scopeType: ScopeFilter;
  overrideScopeType: OverrideScopeType;
  overrideScopeId: string;
  metric: QuotaMetric;
  window: QuotaWindow;
  policyMode: QuotaMode;
  limitValue: string;
  limitUnit: 'GiB' | 'MiB' | 'B' | 'k' | 'raw';
  thresholdsText: string;
  unpricedModelPolicy: QuotaUnpricedModelPolicy;
  maxFallbackRatePer1MUsd: string;
}

export function AdminQuotasPage() {
  const { t } = useLocale();
  const [searchParams, setSearchParams] = useSearchParams();
  const auth = useAuth();
  const access = getStudioAccess(auth);
  const canWrite =
    auth.status === 'authenticated' &&
    (Boolean(access.isLocalOperator) ||
      auth.permissions.has(WILDCARD_PERMISSION) ||
      auth.permissions.has('quotas:write'));
  const handledDeepLinkRef = React.useRef<string>('');
  const didInitScopeRef = React.useRef(false);

  const [data, setData] = React.useState<AdminQuotasResponseDto | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [scopeFilter, setScopeFilter] = React.useState<ScopeFilter>(
    access.isLocalOperator ? 'installation' : 'tenant',
  );
  const [pricingTabActive, setPricingTabActive] = React.useState<boolean>(
    () => searchParams.get('tab') === 'pricing',
  );
  const [pricingDeepLink, setPricingDeepLink] = React.useState<PricingDeepLinkTarget | null>(null);
  const [pricingCreateSignal, setPricingCreateSignal] = React.useState(0);
  const [pricingResetAllSignal, setPricingResetAllSignal] = React.useState(0);
  const [pricingMeta, setPricingMeta] = React.useState<{
    catalogRevision: string;
    canWritePricing: boolean;
    hasOverrides: boolean;
  }>({ catalogRevision: '1', canWritePricing: false, hasOverrides: false });
  const [hasUndoTarget, setHasUndoTarget] = React.useState(false);

  // Preset preview / apply state
  const [moreMenuOpen, setMoreMenuOpen] = React.useState(false);
  const [presetPreview, setPresetPreview] = React.useState<QuotaPresetPreviewResponseDto | null>(null);
  const [presetPreviewLoading, setPresetPreviewLoading] = React.useState<QuotaPresetId | null>(null);
  const [presetApplying, setPresetApplying] = React.useState(false);
  const [undoing, setUndoing] = React.useState(false);
  const [reconciling, setReconciling] = React.useState(false);

  // Drawer editor state
  const [editor, setEditor] = React.useState<EditorState | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [drawerError, setDrawerError] = React.useState<string | null>(null);
  const [drawerBusy, setDrawerBusy] = React.useState<'boost' | 'reset' | 'reconcile' | 'delete' | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = React.useState(false);

  // Backtest state inside drawer
  const [backtest, setBacktest] = React.useState<QuotaBacktestResponseDto | null>(null);
  const [backtestLoading, setBacktestLoading] = React.useState(false);
  const [backtestError, setBacktestError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetchAdminQuotas();
      setData(response);
      if (response.policyRevision > 0) {
        setHasUndoTarget(true);
      }
      if (!didInitScopeRef.current) {
        didInitScopeRef.current = true;
        const hasInst = response.policies.some((p) => p.scopeType === 'installation');
        const showInst =
          Boolean(access.isLocalOperator) ||
          Boolean(response.canManageInstallation && (response.multiTenant || hasInst));
        if (!showInst) {
          setScopeFilter('tenant');
        } else if (
          access.isLocalOperator &&
          !hasInst &&
          response.policies.some((p) => p.scopeType === 'tenant')
        ) {
          setScopeFilter('tenant');
        }
      }
    } catch (err) {
      setLoadError(
        extractQuotaErrorMessage(
          err,
          t('admin.quotas.loadError', undefined, 'Failed to load quotas and limits.'),
        ),
      );
    } finally {
      setLoading(false);
    }
  }, [access.isLocalOperator, t]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const dataSources = React.useContext(DataSourcesContext);
  const [projectNames, setProjectNames] = React.useState<Record<string, string>>({});

  React.useEffect(() => {
    const projectsApi = dataSources?.projects;
    if (!projectsApi?.listProjects) {
      return;
    }
    let cancelled = false;
    void projectsApi
      .listProjects()
      .then((res) => {
        if (cancelled) {
          return;
        }
        const raw = res as
          | Array<{ id?: string; projectId?: string; name?: string }>
          | {
              items?: Array<{ id?: string; projectId?: string; name?: string }>;
              projects?: Array<{ id?: string; projectId?: string; name?: string }>;
            };
        const items = Array.isArray(raw) ? raw : (raw?.items ?? raw?.projects ?? []);
        const map: Record<string, string> = {};
        for (const item of items) {
          const key = item?.id ?? item?.projectId;
          if (key && item.name) {
            map[key] = item.name;
          }
        }
        setProjectNames(map);
      })
      .catch(() => {
        // Optional enrichment; keep scopeId fallback if unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, [dataSources]);

  const resolveEntityLabel = React.useCallback(
    (id: string): string => data?.entityLabels?.[id] ?? projectNames[id] ?? id,
    [data?.entityLabels, projectNames],
  );

  const hasInstallationPolicies = React.useMemo(
    () => Boolean(data?.policies.some((p) => p.scopeType === 'installation')),
    [data?.policies],
  );

  const showInstallationScope = Boolean(
    access.isLocalOperator ||
      (data?.canManageInstallation && (data?.multiTenant || hasInstallationPolicies)),
  );

  const metricLabel = React.useCallback(
    (metric: QuotaMetric): string => {
      const meta = getQuotaMetricMeta(metric);
      return t(meta.labelKey, undefined, meta.fallbackLabel);
    },
    [t],
  );

  const windowLabel = React.useCallback(
    (win: QuotaWindow): string => t(`admin.quotas.windows.${win}`, undefined, WINDOW_FALLBACKS[win]),
    [t],
  );

  const scopeLabel = React.useCallback(
    (scopeType: QuotaScopeType | 'overrides'): string => {
      if (scopeType === 'overrides') {
        return t('admin.quotas.overridesTab', undefined, 'Overrides');
      }
      if (scopeType === 'installation' && access.isLocalOperator) {
        return t('admin.quotas.scopes.localGuardrails', undefined, 'Personal guardrails');
      }
      return t(`admin.quotas.scopes.${scopeType}`, undefined, SCOPE_FALLBACKS[scopeType]);
    },
    [access.isLocalOperator, t],
  );

  const categoryTitle = React.useCallback(
    (cat: QuotaCategoryKey): string =>
      cat === 'ai'
        ? t('admin.quotas.categories.ai', undefined, 'AI & Models')
        : cat === 'data'
          ? t('admin.quotas.categories.data', undefined, 'Data & Storage')
          : t('admin.quotas.categories.workspace', undefined, 'Workspace & Operations'),
    [t],
  );

  const presetLabel = React.useCallback(
    (presetId: QuotaPresetId, fallback: string): string =>
      t(`admin.quotas.presets.${presetId}.label`, undefined, fallback),
    [t],
  );

  const balanceByPolicyId = React.useMemo(() => {
    const map = new Map<string, QuotaBalanceViewDto>();
    for (const b of data?.balances ?? []) {
      map.set(b.policyId, b);
    }
    return map;
  }, [data?.balances]);

  const totalUnpricedCalls = React.useMemo(() => {
    const fromBalances = (data?.balances ?? []).reduce((sum, b) => sum + (b.unpricedCalls ?? 0), 0);
    const fromObserved = data?.observedSummary?.last30d?.unpricedCalls ?? 0;
    return Math.max(fromBalances, fromObserved);
  }, [data?.balances, data?.observedSummary]);

  const visiblePolicies = React.useMemo(
    () =>
      (data?.policies ?? []).filter((p) =>
        scopeFilter === 'overrides'
          ? isOverrideScopeType(p.scopeType)
          : p.scopeType === scopeFilter,
      ),
    [data?.policies, scopeFilter],
  );

  const groupedPolicies = React.useMemo(() => {
    return CATEGORY_ORDER.map((category) => ({
      category,
      policies: visiblePolicies.filter((p) => getQuotaMetricMeta(p.metric).category === category),
    })).filter((g) => g.policies.length > 0);
  }, [visiblePolicies]);

  const openCreateDrawer = React.useCallback((
    initialScope?: ScopeFilter,
    opts?: { overrideScopeType?: OverrideScopeType; overrideScopeId?: string; metric?: QuotaMetric },
  ) => {
    const targetScope = initialScope ?? scopeFilter;
    const defaultMetric: QuotaMetric = opts?.metric ?? 'ai.cost_nano_usd';
    const meta = getQuotaMetricMeta(defaultMetric);
    setDrawerError(null);
    setActionError(null);
    setBacktest(null);
    setBacktestError(null);
    setEditor({
      mode: 'create',
      policy: null,
      scopeType: targetScope,
      overrideScopeType: opts?.overrideScopeType ?? 'app',
      overrideScopeId: opts?.overrideScopeId ?? '',
      metric: defaultMetric,
      window: meta.defaultWindow,
      policyMode: 'warn',
      limitValue: meta.unitKind === 'usd' ? '50' : meta.unitKind === 'bytes' ? '10' : '100',
      limitUnit: meta.unitKind === 'bytes' ? 'GiB' : meta.unitKind === 'vectors' ? 'k' : 'raw',
      thresholdsText: '50, 80, 100',
      unpricedModelPolicy: 'deny',
      maxFallbackRatePer1MUsd: '',
    });
  }, [scopeFilter]);

  const openEditDrawer = React.useCallback((policy: QuotaPolicyDto) => {
    const editable = defaultEditableUnit(policy.metric, policy.limitCanonical);
    setDrawerError(null);
    setActionError(null);
    setBacktest(null);
    setBacktestError(null);
    const override = isOverrideScopeType(policy.scopeType);
    setEditor({
      mode: 'edit',
      policy,
      scopeType: override ? 'overrides' : (policy.scopeType as ScopeFilter),
      overrideScopeType: isOverrideScopeType(policy.scopeType) ? policy.scopeType : 'app',
      overrideScopeId: override ? policy.scopeId : '',
      metric: policy.metric,
      window: policy.window,
      policyMode: policy.mode,
      limitValue: editable.value,
      limitUnit: editable.unit,
      thresholdsText: (policy.thresholdsPct ?? [80, 100]).join(', '),
      unpricedModelPolicy: policy.unpricedModelPolicy ?? 'deny',
      maxFallbackRatePer1MUsd: policy.maxFallbackRatePer1MUsd ?? '',
    });
  }, []);

  // Auto-open Hub deep-links from Spokes:
  // - Pricing tab: ?tab=pricing&pricingResource=llm|embeddings&pricingModel=<id>&pricingProvider=<key>
  // - Policy overrides: ?scope=app|user|automation|project&scopeId=... or ?resource=...
  React.useEffect(() => {
    const queryKey = searchParams.toString();
    if (!queryKey) {
      handledDeepLinkRef.current = '';
      return;
    }
    const tabParam = searchParams.get('tab');
    if (tabParam === 'pricing') {
      if (handledDeepLinkRef.current === queryKey) {
        return;
      }
      handledDeepLinkRef.current = queryKey;
      setPricingTabActive(true);
      const pResource = searchParams.get('pricingResource');
      const pModel = searchParams.get('pricingModel')?.trim();
      const pProvider = searchParams.get('pricingProvider')?.trim();
      if ((pResource === 'llm' || pResource === 'embeddings') && pModel) {
        setPricingDeepLink({
          resource: pResource as PricingResourceDto,
          model: pModel,
          ...(pProvider ? { provider: pProvider } : {}),
        });
      }
      return;
    }
    if (loading || loadError || !data) {
      return;
    }
    if (handledDeepLinkRef.current === queryKey) {
      return;
    }
    const scopeParam = searchParams.get('scope');
    const scopeIdParam = searchParams.get('scopeId')?.trim() ?? '';
    const resourceParam = searchParams.get('resource')?.trim() ?? '';

    if (isOverrideScopeType(scopeParam) && scopeIdParam && !access.isLocalOperator) {
      handledDeepLinkRef.current = queryKey;
      setScopeFilter('overrides');
      const match = data.policies.find(
        (p) => p.scopeType === scopeParam && p.scopeId === scopeIdParam,
      );
      if (match) {
        openEditDrawer(match);
      } else if (canWrite) {
        openCreateDrawer('overrides', {
          overrideScopeType: scopeParam,
          overrideScopeId: scopeIdParam,
        });
      }
      setSearchParams({}, { replace: true });
      return;
    }

    if (resourceParam) {
      const resourceMetric = getDefaultMetricForResource(resourceParam);
      if (resourceMetric) {
        handledDeepLinkRef.current = queryKey;
        const match = data.policies.find((p) => p.resource === resourceParam);
        if (match) {
          setScopeFilter(isOverrideScopeType(match.scopeType) ? 'overrides' : (match.scopeType as ScopeFilter));
          openEditDrawer(match);
        } else if (canWrite) {
          openCreateDrawer(showInstallationScope ? 'installation' : 'tenant', { metric: resourceMetric });
        }
        setSearchParams({}, { replace: true });
      }
    }
  }, [access.isLocalOperator, canWrite, data, loadError, loading, openCreateDrawer, openEditDrawer, searchParams, setSearchParams, showInstallationScope]);

  const handleRunBacktest = async () => {
    if (!editor) {
      return;
    }
    const parsedLimit = parseEditableToCanonical(editor.metric, editor.limitValue, editor.limitUnit);
    if (!parsedLimit.ok) {
      setBacktestError(t('admin.quotas.validation.invalidLimit', undefined, 'Enter a valid non-negative limit value first.'));
      return;
    }
    setBacktestLoading(true);
    setBacktestError(null);
    try {
      const result = await fetchQuotaBacktest({
        metric: editor.metric,
        limit: parsedLimit.usd ?? parsedLimit.canonical,
        window: editor.window,
      });
      setBacktest(result);
    } catch (err) {
      setBacktestError(
        extractQuotaErrorMessage(
          err,
          t('admin.quotas.backtest.error', undefined, 'Could not run historical backtest.'),
        ),
      );
    } finally {
      setBacktestLoading(false);
    }
  };

  const handleSavePolicy = async () => {
    if (!editor) {
      return;
    }
    const parsedLimit = parseEditableToCanonical(editor.metric, editor.limitValue, editor.limitUnit);
    if (!parsedLimit.ok) {
      setDrawerError(t('admin.quotas.validation.invalidLimit', undefined, 'Enter a valid non-negative limit value.'));
      return;
    }
    const thresholdsPct = parseThresholds(editor.thresholdsText);
    if (!thresholdsPct) {
      setDrawerError(
        t('admin.quotas.validation.invalidThresholds', undefined, 'Thresholds must be numbers between 1 and 100 (e.g. 50, 80, 100).'),
      );
      return;
    }
    if (
      editor.policyMode === 'hard' &&
      editor.unpricedModelPolicy === 'configured_max_rate' &&
      !editor.maxFallbackRatePer1MUsd.trim()
    ) {
      setDrawerError(
        t(
          'admin.quotas.validation.fallbackRateRequired',
          undefined,
          'Enter a maximum fallback rate (USD per 1M tokens) or switch unpriced model handling to Deny.',
        ),
      );
      return;
    }

    if (editor.mode === 'create' && editor.scopeType === 'overrides' && !editor.overrideScopeId.trim()) {
      setDrawerError(t('admin.quotas.targetIdRequired', undefined, 'Enter a target ID for this override.'));
      return;
    }

    const meta = getQuotaMetricMeta(editor.metric);
    const effectiveScopeType: QuotaScopeType =
      editor.mode === 'edit' && editor.policy
        ? editor.policy.scopeType
        : editor.scopeType === 'overrides'
          ? editor.overrideScopeType
          : editor.scopeType;
    const effectiveScopeId: string | undefined =
      editor.mode === 'edit' && editor.policy
        ? editor.policy.scopeId
        : editor.scopeType === 'overrides'
          ? editor.overrideScopeId.trim()
          : undefined;
    const payload: QuotaPolicyMutationPayload = {
      scopeType: effectiveScopeType,
      ...(effectiveScopeId ? { scopeId: effectiveScopeId } : {}),
      resource: meta.resource,
      metric: editor.metric,
      window: editor.window,
      mode: editor.policyMode,
      ...(parsedLimit.usd !== undefined
        ? { limitUsd: parsedLimit.usd }
        : { limitCanonical: parsedLimit.canonical }),
      thresholdsPct,
      unpricedModelPolicy: editor.unpricedModelPolicy,
      ...(editor.unpricedModelPolicy === 'configured_max_rate' && editor.maxFallbackRatePer1MUsd.trim()
        ? { maxFallbackRatePer1MUsd: editor.maxFallbackRatePer1MUsd.trim() }
        : {}),
    };

    setSaving(true);
    setDrawerError(null);
    setActionError(null);
    try {
      if (editor.mode === 'create') {
        await createAdminQuotaPolicy(payload);
        setStatusMessage(
          t('admin.quotas.savedCreated', { metric: metricLabel(editor.metric) }, 'Limit created for {metric}.'),
        );
      } else if (editor.policy) {
        await updateAdminQuotaPolicy(editor.policy.policyId, payload);
        setStatusMessage(
          t('admin.quotas.savedUpdated', { metric: metricLabel(editor.metric) }, 'Limit updated for {metric}.'),
        );
      }
      setEditor(null);
      setHasUndoTarget(true);
      await load();
    } catch (err) {
      setDrawerError(
        extractQuotaErrorMessage(err, t('admin.quotas.saveError', undefined, 'Failed to save quota policy.')),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleBoostPlus25 = async () => {
    if (!editor?.policy) {
      return;
    }
    const deltaCanonical = computeBoostPlus25Canonical(editor.policy.limitCanonical);
    setDrawerBusy('boost');
    setDrawerError(null);
    try {
      await boostAdminQuotaPolicy(editor.policy.policyId, {
        deltaCanonical,
        reason: 'studio_plus_25_boost',
      });
      setStatusMessage(
        t('admin.quotas.boostedNotice', { metric: metricLabel(editor.policy.metric) }, 'Granted +25% boost for {metric} for this period.'),
      );
      setEditor(null);
      await load();
    } catch (err) {
      setDrawerError(
        extractQuotaErrorMessage(err, t('admin.quotas.boostError', undefined, 'Failed to grant temporary boost.')),
      );
    } finally {
      setDrawerBusy(null);
    }
  };

  const handleResetWindow = async () => {
    if (!editor?.policy) {
      return;
    }
    setDrawerBusy('reset');
    setDrawerError(null);
    try {
      await resetAdminQuotaWindow(editor.policy.policyId, 'studio_manual_reset');
      setStatusMessage(
        t('admin.quotas.resetNotice', { metric: metricLabel(editor.policy.metric) }, 'Usage window reset for {metric}.'),
      );
      setEditor(null);
      await load();
    } catch (err) {
      setDrawerError(
        extractQuotaErrorMessage(err, t('admin.quotas.resetError', undefined, 'Failed to reset quota window.')),
      );
    } finally {
      setDrawerBusy(null);
    }
  };

  const handleReconcile = async (fromDrawer = false) => {
    if (fromDrawer) {
      setDrawerBusy('reconcile');
      setDrawerError(null);
    } else {
      setReconciling(true);
      setActionError(null);
    }
    try {
      const res = await reconcileAdminQuotas();
      const total =
        res.expiredUnstarted.length +
        res.movedToPendingReconciliation.length +
        res.finalizedConservativeCeiling.length;
      setStatusMessage(
        t(
          'admin.quotas.reconciledNotice',
          { count: total },
          'Reconciliation completed ({count} reservations updated).',
        ),
      );
      await load();
    } catch (err) {
      const msg = extractQuotaErrorMessage(
        err,
        t('admin.quotas.reconcileError', undefined, 'Failed to reconcile quota ledger.'),
      );
      if (fromDrawer) {
        setDrawerError(msg);
      } else {
        setActionError(msg);
      }
    } finally {
      if (fromDrawer) {
        setDrawerBusy(null);
      } else {
        setReconciling(false);
      }
    }
  };

  const handleConfirmDelete = async () => {
    if (!editor?.policy) {
      return;
    }
    setDrawerBusy('delete');
    setDrawerError(null);
    try {
      await deleteAdminQuotaPolicy(editor.policy.policyId);
      setConfirmDeleteOpen(false);
      setStatusMessage(
        t('admin.quotas.deletedNotice', { metric: metricLabel(editor.policy.metric) }, 'Removed limit for {metric}.'),
      );
      setEditor(null);
      await load();
    } catch (err) {
      setConfirmDeleteOpen(false);
      setDrawerError(
        extractQuotaErrorMessage(err, t('admin.quotas.deleteError', undefined, 'Failed to remove quota policy.')),
      );
    } finally {
      setDrawerBusy(null);
    }
  };

  const handlePreviewPreset = React.useCallback(async (presetId: QuotaPresetId) => {
    setMoreMenuOpen(false);
    setPresetPreviewLoading(presetId);
    setActionError(null);
    try {
      const preview = await previewQuotaPreset(presetId);
      setPresetPreview(preview);
    } catch (err) {
      setActionError(
        extractQuotaErrorMessage(
          err,
          t(
            'admin.quotas.presetPreviewError',
            undefined,
            'Failed to preview preset changes. Check your server connection and try again.',
          ),
        ),
      );
    } finally {
      setPresetPreviewLoading(null);
    }
  }, [t]);

  const handleApplyPreset = async () => {
    if (!presetPreview) {
      return;
    }
    setPresetApplying(true);
    setActionError(null);
    try {
      const result = await applyQuotaPreset(presetPreview.preset.presetId);
      const rev = typeof result.policyRevision === 'number' ? result.policyRevision : undefined;
      setPresetPreview(null);
      setHasUndoTarget(true);
      setScopeFilter('tenant');
      setStatusMessage(
        rev !== undefined
          ? t(
              'admin.quotas.presetAppliedRev',
              { name: presetLabel(presetPreview.preset.presetId, presetPreview.preset.label), revision: rev },
              'Applied preset "{name}" (revision {revision}).',
            )
          : t(
              'admin.quotas.presetApplied',
              { name: presetLabel(presetPreview.preset.presetId, presetPreview.preset.label) },
              'Applied preset "{name}".',
            ),
      );
      await load();
    } catch (err) {
      setActionError(
        extractQuotaErrorMessage(
          err,
          t(
            'admin.quotas.presetApplyError',
            undefined,
            'Failed to apply preset. Check your server connection and try again.',
          ),
        ),
      );
    } finally {
      setPresetApplying(false);
    }
  };

  const handleUndo = async () => {
    setUndoing(true);
    setActionError(null);
    try {
      const result = await undoQuotaPolicyRevision();
      const rev = typeof result.policyRevision === 'number' ? result.policyRevision : undefined;
      setStatusMessage(
        rev !== undefined
          ? t('admin.quotas.undoSuccessRev', { revision: rev }, 'Restored previous policy revision (now revision {revision}).')
          : t('admin.quotas.undoSuccess', undefined, 'Restored previous policy revision.'),
      );
      await load();
    } catch (err) {
      setActionError(
        extractQuotaErrorMessage(err, t('admin.quotas.undoError', undefined, 'No prior policy revision available to restore.')),
      );
    } finally {
      setUndoing(false);
    }
  };

  const scopeOptions = React.useMemo(() => {
    const opts: Array<{ label: string; value: ScopeFilter }> = [];
    if (access.isLocalOperator) {
      opts.push({ label: scopeLabel('installation'), value: 'installation' });
      if (data?.policies.some((p) => p.scopeType === 'tenant')) {
        opts.push({ label: scopeLabel('tenant'), value: 'tenant' });
      }
      opts.push({ label: scopeLabel('project_default'), value: 'project_default' });
      if (data?.policies.some((p) => p.scopeType === 'user_default')) {
        opts.push({ label: scopeLabel('user_default'), value: 'user_default' });
      }
      return opts;
    }
    if (showInstallationScope) {
      opts.push({ label: scopeLabel('installation'), value: 'installation' });
    }
    opts.push(
      { label: scopeLabel('tenant'), value: 'tenant' },
      { label: scopeLabel('project_default'), value: 'project_default' },
      { label: scopeLabel('user_default'), value: 'user_default' },
      { label: scopeLabel('overrides'), value: 'overrides' },
    );
    return opts;
  }, [access.isLocalOperator, data?.policies, showInstallationScope, scopeLabel]);

  React.useEffect(() => {
    if (!loading && data && scopeOptions.length > 0 && !scopeOptions.some((o) => o.value === scopeFilter)) {
      setScopeFilter(scopeOptions[0]!.value);
    }
  }, [data, loading, scopeFilter, scopeOptions]);

  const metricOptions = React.useMemo(
    () =>
      QUOTA_METRICS_META.map((m) => ({
        value: m.metric,
        label: t(m.labelKey, undefined, m.fallbackLabel),
      })),
    [t],
  );

  const isGlobalEmpty = !loading && !loadError && data !== null && data.policies.length === 0;
  const isPopulated = !isGlobalEmpty && !loading && !loadError && data !== null;
  const isBroadestScope =
    scopeFilter === 'installation' || (scopeFilter === 'tenant' && !showInstallationScope);

  const headerMenuItems = React.useMemo<NonNullable<UIDropdownProps['menu']>['items']>(() => {
    if (!isPopulated || !canWrite || !data) {
      return [];
    }
    const items: NonNullable<UIDropdownProps['menu']>['items'] = [];
    if (data.presets.length > 0) {
      items.push({
        type: 'group',
        key: 'presets-group',
        label: t('admin.quotas.presetsMenuGroup', undefined, 'Apply preset'),
        children: PRESET_ORDER.flatMap((presetId) => {
          const preset = data.presets.find((p) => p.presetId === presetId);
          if (!preset) {
            return [];
          }
          return [
            {
              key: `preset:${presetId}`,
              label: presetLabel(presetId, preset.label),
              disabled: Boolean(presetPreviewLoading),
              onClick: () => {
                setMoreMenuOpen(false);
                void handlePreviewPreset(presetId);
              },
            },
          ];
        }),
      });
      items.push({ type: 'divider' });
    }
    if (hasUndoTarget) {
      items.push({
        key: 'undo',
        icon: <UIIcon name="undo-2" size="sm" />,
        label: t('admin.quotas.undoRevision', undefined, 'Restore previous revision'),
        disabled: undoing,
        onClick: () => {
          setMoreMenuOpen(false);
          void handleUndo();
        },
      });
    }
    items.push({
      key: 'reconcile',
      icon: <UIIcon name="refresh" size="sm" />,
      label: t('admin.quotas.reconcile', undefined, 'Reconcile'),
      disabled: reconciling,
      onClick: () => {
        setMoreMenuOpen(false);
        void handleReconcile(false);
      },
    });
    return items;
  }, [
    canWrite,
    data,
    handlePreviewPreset,
    handleReconcile,
    handleUndo,
    hasUndoTarget,
    isPopulated,
    presetLabel,
    presetPreviewLoading,
    reconciling,
    t,
    undoing,
  ]);

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('admin.quotas.title', undefined, 'Quotas & limits')}
        description={t(
          'admin.quotas.description',
          undefined,
          'Guardrails for AI spend, storage capacity, and rate limits across your installation.',
        )}
        tabs={
          isPopulated || pricingTabActive ? (
            <UITabs
              activeKey={pricingTabActive ? 'pricing' : scopeFilter}
              onChange={(key) => {
                setActionError(null);
                if (key === 'pricing') {
                  setPricingTabActive(true);
                  const next = new URLSearchParams(searchParams);
                  next.set('tab', 'pricing');
                  setSearchParams(next, { replace: true });
                } else {
                  setPricingTabActive(false);
                  setScopeFilter(key as ScopeFilter);
                  if (searchParams.get('tab') === 'pricing') {
                    const next = new URLSearchParams(searchParams);
                    next.delete('tab');
                    next.delete('pricingResource');
                    next.delete('pricingModel');
                    next.delete('pricingProvider');
                    setSearchParams(next, { replace: true });
                  }
                }
              }}
              items={[
                ...scopeOptions.map((opt) => ({
                  key: opt.value,
                  label: opt.label,
                  children: null,
                })),
                {
                  key: 'pricing',
                  label: t('admin.quotas.pricing.tabLabel', undefined, 'Model pricing'),
                  children: null,
                },
              ]}
            />
          ) : undefined
        }
        actions={
          pricingTabActive ? (
            <div className={styles.headerActions}>
              <span className={styles.revisionText} data-testid="pricing-catalog-revision">
                {t('admin.quotas.revisionLabel', { revision: pricingMeta.catalogRevision }, 'Revision {revision}')}
              </span>
              {pricingMeta.canWritePricing && (
                <>
                  {pricingMeta.hasOverrides && (
                    <UIDropdown
                      open={moreMenuOpen}
                      onOpenChange={setMoreMenuOpen}
                      trigger={['click']}
                      placement="bottomRight"
                      menu={{
                        items: [
                          {
                            key: 'reset-pricing-overrides',
                            danger: true,
                            label: t('admin.quotas.pricing.resetAllTitle', undefined, 'Reset tariff overrides'),
                            onClick: () => setPricingResetAllSignal((n) => n + 1),
                          },
                        ],
                      }}
                    >
                      <UIButton
                        data-testid="pricing-more-actions"
                        aria-label={t('admin.quotas.moreActionsAria', undefined, 'More quota actions')}
                        icon={<UIIcon name="more-horizontal" size="sm" />}
                      />
                    </UIDropdown>
                  )}
                  <UIButton
                    variant="primary"
                    icon={<UIIcon name="plus" size="sm" />}
                    data-testid="pricing-add-tariff"
                    onClick={() => setPricingCreateSignal((n) => n + 1)}
                  >
                    {t('admin.quotas.pricing.addTariff', undefined, 'Add tariff')}
                  </UIButton>
                </>
              )}
            </div>
          ) : isPopulated && data ? (
            <div className={styles.headerActions}>
              <span className={styles.revisionText} data-testid="quota-policy-revision">
                {t('admin.quotas.revisionLabel', { revision: data.policyRevision }, 'Revision {revision}')}
              </span>
              {canWrite && (
                <>
                  <UIDropdown
                    open={moreMenuOpen}
                    onOpenChange={setMoreMenuOpen}
                    trigger={['click']}
                    placement="bottomRight"
                    menu={{ items: headerMenuItems }}
                  >
                    <UIButton
                      data-testid="quota-more-actions"
                      aria-label={t('admin.quotas.moreActionsAria', undefined, 'More quota actions')}
                      icon={<UIIcon name="more-horizontal" size="sm" />}
                      loading={Boolean(presetPreviewLoading) || undoing || reconciling}
                    />
                  </UIDropdown>
                  <UIButton
                    variant="primary"
                    icon={<UIIcon name="plus" size="sm" />}
                    onClick={() => openCreateDrawer(scopeFilter)}
                  >
                    {t('admin.quotas.addLimit', undefined, 'Add limit')}
                  </UIButton>
                </>
              )}
            </div>
          ) : undefined
        }
      />

      <div className={`${styles.root} ${isPopulated || pricingTabActive ? styles.rootWithTabs : ''}`}>
        {pricingTabActive ? (
          <ModelPricingPanel
            deepLinkTarget={pricingDeepLink}
            onDeepLinkHandled={() => setPricingDeepLink(null)}
            createSignal={pricingCreateSignal}
            resetAllSignal={pricingResetAllSignal}
            onCatalogMetaChange={setPricingMeta}
          />
        ) : (
        <>
        {/* Degraded state: volatile KV warning */}
        {data?.volatileKvWarning && (
          <UIAlert
            variant="warning"
            showIcon
            message={t(
              'admin.quotas.degradedVolatileKv',
              undefined,
              'Rate-limit counters are running in volatile memory mode. Durable spend caps remain active, but burst RPM counters reset on restart.',
            )}
          />
        )}

        {/* Partial failure state: unpriced calls detected */}
        {!loading && totalUnpricedCalls > 0 && (
          <UIAlert
            variant="warning"
            showIcon
            message={t(
              'admin.quotas.partialUnpricedBanner',
              { count: totalUnpricedCalls },
              '{count, plural, one {# unpriced AI call was recorded} other {# unpriced AI calls were recorded}} in the last 30 days. Spend totals may be incomplete until pricing rates are configured.',
            )}
          />
        )}

        {statusMessage && (
          <div role="status">
            <UIAlert variant="success" showIcon message={statusMessage} />
          </div>
        )}

        {actionError && <UIAlert variant="error" showIcon message={actionError} />}

        {/* State 1: Loading skeleton (no empty flash) */}
        {loading && <UISkeletonTable columns={['2fr', '2fr', '120px']} rows={6} />}

        {/* State 6: Error with Retry */}
        {!loading && loadError && (
          <div className={styles.calmEmptyCard}>
            <UIAlert
              variant="error"
              showIcon
              message={loadError}
            />
            <div className={styles.calmActions}>
              <UIButton icon={<UIIcon name="refresh" size="sm" />} onClick={() => void load()}>
                {t('admin.quotas.retry', undefined, 'Retry')}
              </UIButton>
            </div>
          </div>
        )}

        {/* State 2: Calm local / unconfigured empty state */}
        {isGlobalEmpty && data && (
          <section className={styles.calmEmptyCard} aria-label={t('admin.quotas.emptyTitle', undefined, 'No limits active')}>
            <div className={styles.calmEmptyHeader}>
              <h2 className={styles.calmEmptyTitle}>
                {access.isLocalOperator
                  ? t('admin.quotas.emptyTitle', undefined, 'No limits active — observed local usage')
                  : t('admin.quotas.emptyTitleSecured', undefined, 'No organization limits configured — observed usage')}
              </h2>
              <p className={styles.calmEmptyDesc}>
                {access.isLocalOperator
                  ? t(
                      'admin.quotas.emptyDescription',
                      undefined,
                      'Requests run without blocking right now. Add a personal guardrail or preview a ready-made preset whenever you want spend protection.',
                    )
                  : t(
                      'admin.quotas.emptyDescriptionSecured',
                      undefined,
                      'Organization requests run without blocking right now. Add an organization limit or preview a ready-made preset to protect spend and capacity.',
                    )}
              </p>
              {data.policyRevision > 0 && (
                <span className={styles.revisionText} data-testid="quota-policy-revision">
                  {t('admin.quotas.revisionLabel', { revision: data.policyRevision }, 'Revision {revision}')}
                </span>
              )}
            </div>

            <div className={styles.observedGrid}>
              <div className={styles.observedItem}>
                <span className={styles.observedLabel}>
                  {t('admin.quotas.observed24h', undefined, 'Observed (last 24 hours)')}
                </span>
                <span className={styles.observedValue}>
                  {formatNanoUsd(data.observedSummary.last24h.aiCostNanoUsd)}
                </span>
                <span className={styles.observedSub}>
                  {t(
                    'admin.quotas.observedReceipts',
                    { count: data.observedSummary.last24h.receiptCount },
                    '{count, plural, one {# metered call} other {# metered calls}}',
                  )}
                </span>
              </div>

              <div className={styles.observedItem}>
                <span className={styles.observedLabel}>
                  {t('admin.quotas.observed30d', undefined, 'Observed (last 30 days)')}
                </span>
                <span className={styles.observedValue}>
                  {formatNanoUsd(data.observedSummary.last30d.aiCostNanoUsd)}
                </span>
                <span className={styles.observedSub}>
                  {t(
                    'admin.quotas.observedReceipts',
                    { count: data.observedSummary.last30d.receiptCount },
                    '{count, plural, one {# metered call} other {# metered calls}}',
                  )}
                </span>
              </div>
            </div>

            {canWrite && (
              <div className={styles.calmActions}>
                <UIButton
                  variant="primary"
                  icon={<UIIcon name="shield" size="sm" />}
                  onClick={() => openCreateDrawer(showInstallationScope ? 'installation' : 'tenant')}
                >
                  {access.isLocalOperator
                    ? t('admin.quotas.setPersonalGuardrail', undefined, 'Set personal guardrail')
                    : t('admin.quotas.addOrgLimit', undefined, 'Add organization limit')}
                </UIButton>
                {PRESET_ORDER.map((presetId) => {
                  const preset = data.presets.find((p) => p.presetId === presetId);
                  if (!preset) {
                    return null;
                  }
                  return (
                    <UIButton
                      key={presetId}
                      loading={presetPreviewLoading === presetId}
                      onClick={() => void handlePreviewPreset(presetId)}
                    >
                      {presetLabel(presetId, preset.label)}
                    </UIButton>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* State 3: Populated hub */}
        {!loading && !loadError && data && !isGlobalEmpty && (
          <>
            {/* Effective bottleneck summary (only when signal is non-zero or non-healthy) */}
            {data.effectiveBottleneck &&
              (data.effectiveBottleneck.percentUsed > 0 || data.effectiveBottleneck.health !== 'healthy') && (
              <div className={styles.bottleneckLine}>
                <UIIcon
                  name={data.effectiveBottleneck.health === 'exhausted' ? 'alert-circle' : 'info'}
                  size="sm"
                  color={
                    data.effectiveBottleneck.health === 'exhausted'
                      ? 'error'
                      : data.effectiveBottleneck.health === 'approaching'
                        ? 'warning'
                        : 'secondary'
                  }
                />
                <span className={styles.bottleneckText}>
                  <span className={styles.bottleneckStrong}>
                    {t('admin.quotas.bottleneckLabel', undefined, 'Tightest limit:')}
                  </span>{' '}
                  {scopeLabel(data.effectiveBottleneck.scopeType)} ·{' '}
                  {metricLabel(data.effectiveBottleneck.metric)} —{' '}
                  <span className={styles.tabular}>
                    {data.effectiveBottleneck.percentUsed}%
                  </span>{' '}
                  ({formatCanonicalValue(data.effectiveBottleneck.metric, data.effectiveBottleneck.availableNano)}{' '}
                  {t('admin.quotas.availableShort', undefined, 'available')},{' '}
                  {formatUtcResetShort(
                    data.effectiveBottleneck.resetsAt,
                    t('admin.quotas.noResetShort', undefined, 'no reset'),
                  )})
                </span>
              </div>
            )}

            {/* Scope-empty notice */}
            {groupedPolicies.length === 0 ? (
              <div className={styles.calmEmptyCard}>
                <div className={styles.calmEmptyHeader}>
                  <h2 className={styles.calmEmptyTitle}>
                    {scopeFilter === 'overrides'
                      ? t('admin.quotas.overridesEmptyTitle', undefined, 'No override limits configured')
                      : t(
                          'admin.quotas.scopeEmptyTitle',
                          { scope: scopeLabel(scopeFilter) },
                          'No {scope} limits configured',
                        )}
                  </h2>
                  <p className={styles.calmEmptyDesc}>
                    {isBroadestScope
                      ? t(
                          'admin.quotas.topScopeEmptyDesc',
                          undefined,
                          'No limits are configured at this broadest tier — only more specific rules below apply. Add a limit manually or apply a ready-made preset.',
                        )
                      : t(
                          'admin.quotas.scopeEmptyDesc',
                          undefined,
                          'Limits from broader scopes still apply. Add a rule here to customize this tier.',
                        )}
                  </p>
                </div>
                {canWrite && (
                  <div className={styles.calmActions}>
                    <UIButton
                      variant={isBroadestScope && data.presets.length > 0 ? 'primary' : undefined}
                      onClick={() => openCreateDrawer(scopeFilter)}
                    >
                      {scopeFilter === 'overrides'
                        ? t('admin.quotas.addOverrideLimit', undefined, 'Add override limit')
                        : t('admin.quotas.addLimitForScope', { scope: scopeLabel(scopeFilter) }, 'Add {scope} limit')}
                    </UIButton>
                    {isBroadestScope && PRESET_ORDER.map((presetId) => {
                      const preset = data.presets.find((p) => p.presetId === presetId);
                      if (!preset) {
                        return null;
                      }
                      return (
                        <UIButton
                          key={presetId}
                          loading={presetPreviewLoading === presetId}
                          onClick={() => void handlePreviewPreset(presetId)}
                        >
                          {presetLabel(presetId, preset.label)}
                        </UIButton>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              groupedPolicies.map((group) => (
                <section key={group.category} className={styles.group}>
                  <div className={styles.groupHeader}>
                    <h2 className={styles.groupTitle}>{categoryTitle(group.category)}</h2>
                  </div>
                  <div className={styles.groupList}>
                    {group.policies.map((policy) => {
                      const balance = balanceByPolicyId.get(policy.policyId);
                      const segs = balance
                        ? computeBarSegments(balance)
                        : { settledPct: 0, heldPct: 0, availablePct: 100 };
                      const pct = balance?.percentUsed ?? 0;
                      const health = balance?.health ?? 'healthy';
                      const settledValue = balance?.settledNano ?? '0';
                      const heldValue = balance?.heldNano ?? '0';
                      const availableValue = balance?.availableNano ?? policy.limitCanonical;
                      const overageValue = balance?.policyOverageNano ?? '0';
                      const unpricedCount = balance?.unpricedCalls ?? 0;

                      return (
                        <div
                          key={policy.policyId}
                          className={styles.policyRow}
                          data-quota-metric={policy.metric}
                          role="button"
                          tabIndex={0}
                          onClick={() => openEditDrawer(policy)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              openEditDrawer(policy);
                            }
                          }}
                        >
                          <div className={styles.rowMain}>
                            <div className={styles.rowTitleLine}>
                              <span className={styles.rowTitle}>{metricLabel(policy.metric)}</span>
                              <UITag variant={policy.mode === 'hard' ? 'default' : 'warning'}>
                                {policy.mode === 'hard'
                                  ? t('admin.quotas.modeHard', undefined, 'Hard')
                                  : t('admin.quotas.modeWarn', undefined, 'Warn')}
                              </UITag>
                              {unpricedCount > 0 && (
                                <UITag variant="warning">
                                  {t(
                                    'admin.quotas.unpricedBadge',
                                    { count: unpricedCount },
                                    '{count} unpriced',
                                  )}
                                </UITag>
                              )}
                              {safeBigInt(overageValue) > 0n && (
                                <UITag variant="error">
                                  {t(
                                    'admin.quotas.overageBadge',
                                    { amount: formatCanonicalValue(policy.metric, overageValue) },
                                    'Overage {amount}',
                                  )}
                                </UITag>
                              )}
                            </div>
                            <div className={scopeFilter === 'overrides' ? styles.rowSublineStacked : styles.rowSubline}>
                              {scopeFilter === 'overrides' ? (
                                <>
                                  <span title={policy.scopeId}>
                                    {scopeLabel(policy.scopeType)} · {resolveEntityLabel(policy.scopeId)}
                                  </span>
                                  <span>{windowLabel(policy.window)}</span>
                                </>
                              ) : (
                                <span>{windowLabel(policy.window)}</span>
                              )}
                            </div>
                          </div>

                          <div className={styles.rowMeter}>
                            <div className={styles.barTrack} aria-hidden="true">
                              <div
                                className={`${styles.barSettled} ${
                                  health === 'exhausted'
                                    ? styles.barSettledError
                                    : health === 'approaching'
                                      ? styles.barSettledWarning
                                      : ''
                                }`}
                                style={{ width: `${segs.settledPct}%` }}
                              />
                              {segs.heldPct > 0 && (
                                <div className={styles.barHeld} style={{ width: `${segs.heldPct}%` }} />
                              )}
                            </div>
                            <div className={styles.barLegend}>
                              <span>
                                <span
                                  className={`${styles.barDot} ${
                                    safeBigInt(settledValue) > 0n ? styles.dotSettled : styles.dotMuted
                                  }`}
                                />
                                {t('admin.quotas.legendSettled', undefined, 'Settled')}{' '}
                                <span className={styles.barLegendPrimary}>
                                  {formatCanonicalValue(policy.metric, settledValue)}
                                </span>
                              </span>
                              <span>
                                <span
                                  className={`${styles.barDot} ${
                                    safeBigInt(heldValue) > 0n ? styles.dotHeld : styles.dotMuted
                                  }`}
                                />
                                {t('admin.quotas.legendReserved', undefined, 'Reserved')}{' '}
                                {formatCanonicalValue(policy.metric, heldValue)}
                              </span>
                              <span className={styles.barLegendItemEnd}>
                                <span className={`${styles.barDot} ${styles.dotAvailable}`} />
                                {t('admin.quotas.legendAvailable', undefined, 'Available')}{' '}
                                {formatCanonicalValue(policy.metric, availableValue)}
                              </span>
                            </div>
                          </div>

                          <div className={styles.rowMetaRight}>
                            <span className={styles.rowPct}>{pct}%</span>
                            <span className={styles.rowReset}>
                              {balance
                                ? formatUtcResetShort(
                                    balance.resetsAt,
                                    t('admin.quotas.noResetShort', undefined, 'no reset'),
                                  )
                                : windowLabel(policy.window)}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))
            )}
          </>
        )}
        </>
        )}
      </div>

      {/* Preset Diff Preview Modal */}
      <UIModal
        open={Boolean(presetPreview)}
        width={580}
        title={
          presetPreview
            ? t(
                'admin.quotas.presetModalTitle',
                { name: presetLabel(presetPreview.preset.presetId, presetPreview.preset.label) },
                'Preview preset: {name}',
              )
            : ''
        }
        onCancel={() => {
          if (!presetApplying) {
            setPresetPreview(null);
          }
        }}
        footer={[
          <UIButton key="cancel" disabled={presetApplying} onClick={() => setPresetPreview(null)}>
            {t('common.cancel', undefined, 'Cancel')}
          </UIButton>,
          <UIButton
            key="apply"
            variant="primary"
            loading={presetApplying}
            onClick={() => void handleApplyPreset()}
          >
            {t('admin.quotas.applyPresetConfirm', undefined, 'Apply preset')}
          </UIButton>,
        ]}
      >
        {presetPreview && (
          <div className={styles.drawerBody}>
            <p className={styles.calmEmptyDesc}>
              {t(
                'admin.quotas.presetModalDesc',
                undefined,
                'Review the exact limits that will be created or updated. You can restore the previous revision immediately after applying.',
              )}
            </p>
            <div className={styles.diffList}>
              {presetPreview.diff.map((entry) => (
                <div key={`${entry.scopeKey}:${entry.after.metric}`} className={styles.diffRow}>
                  <div className={styles.diffInfo}>
                    <span className={styles.rowTitle}>
                      {scopeLabel(entry.after.scopeType)} · {metricLabel(entry.after.metric)}
                    </span>
                    <span className={styles.rowSubline}>
                      {windowLabel(entry.after.window)} ·{' '}
                      {entry.after.mode === 'hard'
                        ? t('admin.quotas.modeHard', undefined, 'Hard')
                        : t('admin.quotas.modeWarn', undefined, 'Warn')}
                    </span>
                  </div>
                  <div className={styles.diffValues}>
                    {entry.action === 'update' && entry.before && (
                      <span className={styles.diffBefore}>
                        {formatCanonicalValue(entry.after.metric, entry.before.limitCanonical)}
                      </span>
                    )}
                    <strong>{formatCanonicalValue(entry.after.metric, entry.after.limitCanonical)}</strong>{' '}
                    <UIBadge
                      variant={
                        entry.action === 'create'
                          ? 'success'
                          : entry.action === 'update'
                            ? 'warning'
                            : 'default'
                      }
                    >
                      {entry.action === 'create'
                        ? t('admin.quotas.diffCreate', undefined, 'New')
                        : entry.action === 'update'
                          ? t('admin.quotas.diffUpdate', undefined, 'Update')
                          : t('admin.quotas.diffUnchanged', undefined, 'Same')}
                    </UIBadge>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </UIModal>

      {/* Policy Editor UIDrawer */}
      <UIDrawer
        open={Boolean(editor)}
        width={520}
        mobileBottomSheet
        title={
          editor?.mode === 'edit' && editor.policy
            ? metricLabel(editor.policy.metric)
            : t('admin.quotas.drawerCreateTitle', undefined, 'Add quota limit')
        }
        onClose={() => {
          if (!saving && !drawerBusy) {
            setEditor(null);
          }
        }}
        footer={
          editor && canWrite ? (
            <div className={styles.drawerFooter}>
              <div>
                {editor.mode === 'edit' && editor.policy && (
                  <UIButton
                    danger
                    variant="text"
                    disabled={saving || drawerBusy !== null}
                    onClick={() => setConfirmDeleteOpen(true)}
                  >
                    {t('admin.quotas.removeLimit', undefined, 'Remove limit')}
                  </UIButton>
                )}
              </div>
              <div className={styles.drawerFooterActions}>
                <UIButton
                  disabled={saving || drawerBusy !== null}
                  onClick={() => setEditor(null)}
                >
                  {t('common.cancel', undefined, 'Cancel')}
                </UIButton>
                <UIButton
                  variant="primary"
                  loading={saving}
                  disabled={drawerBusy !== null}
                  onClick={() => void handleSavePolicy()}
                >
                  {t('admin.quotas.savePolicy', undefined, 'Save limit')}
                </UIButton>
              </div>
            </div>
          ) : undefined
        }
      >
        {editor && (
          <div className={styles.drawerBody}>
            {drawerError && <UIAlert variant="error" showIcon message={drawerError} />}

            <div className={styles.drawerSectionFirst}>
              {editor.mode === 'edit' && editor.policy && (
                <div className={styles.drawerTechMeta}>
                  <span title={editor.policy.scopeId}>
                    {scopeLabel(editor.policy.scopeType)}
                    {editor.policy.scopeType === 'app' ||
                    editor.policy.scopeType === 'user' ||
                    editor.policy.scopeType === 'project' ||
                    editor.policy.scopeType === 'automation'
                      ? ` · ${resolveEntityLabel(editor.policy.scopeId)}`
                      : ''}
                  </span>
                  <span>·</span>
                  <code className={styles.rowTechKey}>{editor.policy.metric}</code>
                </div>
              )}
              {editor.mode === 'create' && (
                <>
                  <UIField label={t('admin.quotas.fieldScope', undefined, 'Scope')} htmlFor="quota-editor-scope">
                    <UISelect
                      id="quota-editor-scope"
                      fullWidth
                      disabled={!canWrite}
                      value={editor.scopeType}
                      options={scopeOptions}
                      onChange={(val) => setEditor((prev) => (prev ? { ...prev, scopeType: val as ScopeFilter } : prev))}
                    />
                  </UIField>

                  {editor.scopeType === 'overrides' && (
                    <>
                      <UIField label={t('admin.quotas.fieldTargetType', undefined, 'Target type')} htmlFor="quota-editor-target-type">
                        <UISelect
                          id="quota-editor-target-type"
                          fullWidth
                          disabled={!canWrite}
                          value={editor.overrideScopeType}
                          options={OVERRIDE_SCOPE_TYPES.map((st) => ({ value: st, label: scopeLabel(st) }))}
                          onChange={(val) =>
                            setEditor((prev) => (prev ? { ...prev, overrideScopeType: val as OverrideScopeType } : prev))
                          }
                        />
                      </UIField>
                      <UIField label={t('admin.quotas.fieldTargetId', undefined, 'Target ID')} htmlFor="quota-editor-target-id">
                        <UIInput
                          id="quota-editor-target-id"
                          disabled={!canWrite}
                          placeholder={
                            editor.overrideScopeType === 'app'
                              ? 'app_…'
                              : editor.overrideScopeType === 'project'
                                ? 'prj_…'
                                : editor.overrideScopeType === 'user'
                                  ? 'user-id'
                                  : 'grant-id'
                          }
                          value={editor.overrideScopeId}
                          onChange={(val) => setEditor((prev) => (prev ? { ...prev, overrideScopeId: val } : prev))}
                        />
                      </UIField>
                    </>
                  )}

                  <UIField label={t('admin.quotas.fieldMetric', undefined, 'Resource limit')} htmlFor="quota-editor-metric">
                    <UISelect
                      id="quota-editor-metric"
                      fullWidth
                      disabled={!canWrite}
                      value={editor.metric}
                      options={metricOptions}
                      onChange={(val) => {
                        const nextMetric = val as QuotaMetric;
                        const nextMeta = getQuotaMetricMeta(nextMetric);
                        setEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                metric: nextMetric,
                                window: nextMeta.defaultWindow,
                                limitUnit: nextMeta.unitKind === 'bytes' ? 'GiB' : nextMeta.unitKind === 'vectors' ? 'k' : 'raw',
                              }
                            : prev,
                        );
                      }}
                    />
                  </UIField>
                </>
              )}

              {/* Human dual-unit limit input */}
              <UIField
                label={
                  getQuotaMetricMeta(editor.metric).unitKind === 'usd'
                    ? t('admin.quotas.fieldLimitUsd', undefined, 'Limit (USD)')
                    : getQuotaMetricMeta(editor.metric).unitKind === 'bytes'
                      ? t('admin.quotas.fieldLimitStorage', undefined, 'Limit (storage size)')
                      : getQuotaMetricMeta(editor.metric).unitKind === 'vectors'
                        ? t('admin.quotas.fieldLimitVectors', undefined, 'Limit (vectors)')
                        : t('admin.quotas.fieldLimitCount', undefined, 'Limit')
                }
                htmlFor="quota-editor-limit"
              >
                {getQuotaMetricMeta(editor.metric).unitKind === 'bytes' ? (
                  <div className={styles.unitRow}>
                    <UIInput
                      id="quota-editor-limit"
                      className={styles.tabular}
                      disabled={!canWrite}
                      value={editor.limitValue}
                      onChange={(val) => setEditor((prev) => (prev ? { ...prev, limitValue: val } : prev))}
                    />
                    <UISelect
                      aria-label={t('admin.quotas.fieldUnit', undefined, 'Unit')}
                      disabled={!canWrite}
                      value={editor.limitUnit}
                      options={[
                        { value: 'GiB', label: 'GiB' },
                        { value: 'MiB', label: 'MiB' },
                        { value: 'B', label: 'Bytes' },
                      ]}
                      onChange={(val) =>
                        setEditor((prev) => (prev ? { ...prev, limitUnit: val as 'GiB' | 'MiB' | 'B' } : prev))
                      }
                    />
                  </div>
                ) : getQuotaMetricMeta(editor.metric).unitKind === 'vectors' ? (
                  <div className={styles.unitRow}>
                    <UIInput
                      id="quota-editor-limit"
                      className={styles.tabular}
                      disabled={!canWrite}
                      value={editor.limitValue}
                      onChange={(val) => setEditor((prev) => (prev ? { ...prev, limitValue: val } : prev))}
                    />
                    <UISelect
                      aria-label={t('admin.quotas.fieldUnit', undefined, 'Unit')}
                      disabled={!canWrite}
                      value={editor.limitUnit}
                      options={[
                        { value: 'k', label: t('admin.quotas.unitKVectors', undefined, 'k vectors') },
                        { value: 'raw', label: t('admin.quotas.unitVectors', undefined, 'vectors') },
                      ]}
                      onChange={(val) =>
                        setEditor((prev) => (prev ? { ...prev, limitUnit: val as 'k' | 'raw' } : prev))
                      }
                    />
                  </div>
                ) : (
                  <UIInput
                    id="quota-editor-limit"
                    className={styles.tabular}
                    disabled={!canWrite}
                    placeholder={getQuotaMetricMeta(editor.metric).unitKind === 'usd' ? '100.00' : '1000'}
                    value={editor.limitValue}
                    onChange={(val) => setEditor((prev) => (prev ? { ...prev, limitValue: val } : prev))}
                  />
                )}
              </UIField>

              <UIField label={t('admin.quotas.fieldWindow', undefined, 'Reset window')} htmlFor="quota-editor-window">
                <UISelect
                  id="quota-editor-window"
                  fullWidth
                  disabled={!canWrite}
                  value={editor.window}
                  options={getAllowedWindowsForMetric(editor.metric).map((w) => ({
                    value: w,
                    label: windowLabel(w),
                  }))}
                  onChange={(val) => setEditor((prev) => (prev ? { ...prev, window: val as QuotaWindow } : prev))}
                />
              </UIField>

              <UIField label={t('admin.quotas.fieldMode', undefined, 'Enforcement mode')}>
                <UISegmented
                  aria-label={t('admin.quotas.fieldMode', undefined, 'Enforcement mode')}
                  value={editor.policyMode}
                  disabled={!canWrite}
                  options={[
                    { value: 'hard', label: t('admin.quotas.modeHard', undefined, 'Hard') },
                    { value: 'warn', label: t('admin.quotas.modeWarn', undefined, 'Warn') },
                  ]}
                  onChange={(val) =>
                    setEditor((prev) =>
                      prev
                        ? {
                            ...prev,
                            policyMode: val as QuotaMode,
                            ...(val === 'hard' && !prev.unpricedModelPolicy ? { unpricedModelPolicy: 'deny' } : {}),
                          }
                        : prev,
                    )
                  }
                />
              </UIField>

              {editor.metric === 'ai.cost_nano_usd' && (
                <>
                  <UIField
                    label={t('admin.quotas.fieldUnpricedPolicy', undefined, 'Unpriced model policy')}
                    htmlFor="quota-editor-unpriced"
                  >
                    <UISelect
                      id="quota-editor-unpriced"
                      fullWidth
                      disabled={!canWrite}
                      value={editor.unpricedModelPolicy}
                      options={[
                        { value: 'deny', label: t('admin.quotas.unpricedDeny', undefined, 'Deny unpriced models (recommended for hard caps)') },
                        { value: 'configured_max_rate', label: t('admin.quotas.unpricedFallback', undefined, 'Charge configured max fallback rate') },
                      ]}
                      onChange={(val) =>
                        setEditor((prev) =>
                          prev ? { ...prev, unpricedModelPolicy: val as QuotaUnpricedModelPolicy } : prev,
                        )
                      }
                    />
                  </UIField>

                  {editor.unpricedModelPolicy === 'configured_max_rate' && (
                    <UIField
                      label={t('admin.quotas.fieldFallbackRate', undefined, 'Fallback max rate (USD per 1M tokens)')}
                      htmlFor="quota-editor-fallback-rate"
                    >
                      <UIInput
                        id="quota-editor-fallback-rate"
                        className={styles.tabular}
                        disabled={!canWrite}
                        placeholder="15.00"
                        value={editor.maxFallbackRatePer1MUsd}
                        onChange={(val) =>
                          setEditor((prev) => (prev ? { ...prev, maxFallbackRatePer1MUsd: val } : prev))
                        }
                      />
                    </UIField>
                  )}
                </>
              )}

              <UIField
                label={t('admin.quotas.fieldThresholds', undefined, 'Alert thresholds (%)')}
                htmlFor="quota-editor-thresholds"
              >
                <UIInput
                  id="quota-editor-thresholds"
                  className={styles.tabular}
                  disabled={!canWrite}
                  placeholder="50, 80, 100"
                  value={editor.thresholdsText}
                  onChange={(val) => setEditor((prev) => (prev ? { ...prev, thresholdsText: val } : prev))}
                />
              </UIField>
            </div>

            {/* Honest Historical Backtest */}
            <div className={styles.drawerSection}>
              <div className={styles.groupHeader}>
                <h3 className={styles.drawerSectionTitle}>
                  {t('admin.quotas.backtest.title', undefined, 'Historical backtest')}
                </h3>
                <UIButton
                  size="small"
                  loading={backtestLoading}
                  onClick={() => void handleRunBacktest()}
                >
                  {t('admin.quotas.backtest.run', undefined, 'Check history')}
                </UIButton>
              </div>
              <div className={styles.backtestPanel}>
                {backtestError && <UIAlert variant="error" showIcon message={backtestError} />}
                {!backtest && !backtestError && (
                  <span className={styles.rowSubline}>
                    {t(
                      'admin.quotas.backtest.hint',
                      undefined,
                      'Compare this limit against retained usage receipts before turning on hard enforcement.',
                    )}
                  </span>
                )}
                {backtest && !backtest.hasHistory && (
                  <span className={styles.rowSubline}>
                    {t(
                      'admin.quotas.backtest.emptyHistory',
                      undefined,
                      'No retained history for this metric yet (distinct from $0 observed spend).',
                    )}
                  </span>
                )}
                {backtest && backtest.hasHistory && (
                  <div className={styles.backtestGrid}>
                    <div className={styles.backtestStat}>
                      <span className={styles.backtestLabel}>
                        {t('admin.quotas.backtest.dates', undefined, 'Observation period')}
                      </span>
                      <span className={styles.backtestVal}>
                        {backtest.firstObservationDate ? backtest.firstObservationDate.slice(0, 10) : '—'} →{' '}
                        {backtest.lastObservationDate ? backtest.lastObservationDate.slice(0, 10) : '—'}
                      </span>
                    </div>
                    <div className={styles.backtestStat}>
                      <span className={styles.backtestLabel}>
                        {t('admin.quotas.backtest.pricedCoverage', undefined, 'Priced coverage')}
                      </span>
                      <span className={styles.backtestVal}>
                        {backtest.pricedCoveragePct !== null ? `${backtest.pricedCoveragePct}%` : '—'}
                      </span>
                    </div>
                    <div className={styles.backtestStat}>
                      <span className={styles.backtestLabel}>
                        {t('admin.quotas.backtest.peak', undefined, 'Peak usage')}
                      </span>
                      <span className={styles.backtestVal}>
                        {formatCanonicalValue(backtest.metric, backtest.peak)}
                      </span>
                    </div>
                    <div className={styles.backtestStat}>
                      <span className={styles.backtestLabel}>
                        {t('admin.quotas.backtest.average', undefined, 'Average usage')}
                      </span>
                      <span className={styles.backtestVal}>
                        {formatCanonicalValue(backtest.metric, backtest.average)}
                      </span>
                    </div>
                    <div className={styles.backtestStat}>
                      <span className={styles.backtestLabel}>
                        {t('admin.quotas.backtest.daysExceeding', undefined, 'Days exceeding')}
                      </span>
                      <span className={styles.backtestVal}>{backtest.daysExceedingLimit}</span>
                    </div>
                    <div className={styles.backtestStat}>
                      <span className={styles.backtestLabel}>
                        {t('admin.quotas.backtest.observations', undefined, 'Retained receipts')}
                      </span>
                      <span className={styles.backtestVal}>{backtest.observationCount}</span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Effective bottleneck explanation */}
            {data?.effectiveBottleneck && (
              <div className={styles.drawerSection}>
                <h3 className={styles.drawerSectionTitle}>
                  {t('admin.quotas.explainTitle', undefined, 'Effective bottleneck')}
                </h3>
                <span className={styles.rowSubline}>
                  {scopeLabel(data.effectiveBottleneck.scopeType)} ·{' '}
                  {metricLabel(data.effectiveBottleneck.metric)} —{' '}
                  <span className={styles.tabular}>
                    {data.effectiveBottleneck.percentUsed}%
                  </span>{' '}
                  {t('admin.quotas.usedShort', undefined, 'used')} ·{' '}
                  <span className={styles.tabular}>
                    {formatCanonicalValue(data.effectiveBottleneck.metric, data.effectiveBottleneck.availableNano)}
                  </span>{' '}
                  {t('admin.quotas.availableShort', undefined, 'available')} ·{' '}
                  {data.effectiveBottleneck.resetsAt === 'never'
                    ? t('admin.quotas.noReset', undefined, 'Current total (no reset)')
                    : formatUtcResetShort(data.effectiveBottleneck.resetsAt)}
                </span>
              </div>
            )}

            {/* Existing policy operational actions */}
            {editor.mode === 'edit' && editor.policy && canWrite && (
              <div className={styles.drawerSection}>
                <h3 className={styles.drawerSectionTitle}>
                  {t('admin.quotas.actionsTitle', undefined, 'Period controls')}
                </h3>
                <div className={styles.drawerActionsGrid}>
                  <UIButton
                    size="small"
                    icon={<UIIcon name="sparkles" size="sm" />}
                    loading={drawerBusy === 'boost'}
                    disabled={drawerBusy !== null}
                    onClick={() => void handleBoostPlus25()}
                  >
                    {t('admin.quotas.grantBoost25', undefined, 'Grant +25% boost for this period')}
                  </UIButton>
                  {editor.policy.window !== 'gauge' && editor.policy.window !== 'per_call' && (
                    <UIButton
                      size="small"
                      icon={<UIIcon name="rotate-ccw" size="sm" />}
                      loading={drawerBusy === 'reset'}
                      disabled={drawerBusy !== null}
                      onClick={() => void handleResetWindow()}
                    >
                      {t('admin.quotas.resetWindow', undefined, 'Reset window')}
                    </UIButton>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </UIDrawer>

      <UIConfirmModal
        open={confirmDeleteOpen}
        title={
          editor?.policy
            ? t('admin.quotas.confirmDeleteTitle', { metric: metricLabel(editor.policy.metric) }, 'Remove "{metric}" limit?')
            : t('admin.quotas.confirmDeleteFallback', undefined, 'Remove limit?')
        }
        description={t(
          'admin.quotas.confirmDeleteDescription',
          undefined,
          'This removes the policy at this scope. Broader installation or organization limits will continue to apply.',
        )}
        confirmLabel={t('admin.quotas.removeLimit', undefined, 'Remove limit')}
        danger
        loading={drawerBusy === 'delete'}
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={handleConfirmDelete}
      />
    </UIPage>
  );
}
