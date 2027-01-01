/**
 * @module @kb-labs/studio-app/modules/admin/model-pricing-panel
 *
 * Configurable LLM & embedding pricing catalog UI inside `/admin/platform/quotas?tab=pricing`
 * (ADR-0075 Rev 11, S-488). Uses Studio UI Kit exclusively with zero inline styles.
 */

import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UIConfirmModal,
  UIDrawer,
  UIIcon,
  UIInput,
  UISegmented,
  UISelect,
  UISkeletonTable,
  UITag,
} from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  computeSamplePreviewUsd,
  deletePricingRule,
  fetchAdminPricingCatalog,
  formatTariffRateUsd,
  previewPricingMutation,
  resetAllPricingOverrides,
  upsertPricingRule,
  type AdminPricingCatalogResponseDto,
  type PricingCatalogEntryDto,
  type PricingDeleteModeDto,
  type PricingImpactPreviewResponseDto,
  type PricingResourceDto,
  type PricingSourceDto,
} from './quotas-api';
import styles from '../../pages/quotas.module.css';

export interface PricingDeepLinkTarget {
  resource: PricingResourceDto;
  model: string;
  provider?: string;
}

export interface ModelPricingPanelProps {
  deepLinkTarget?: PricingDeepLinkTarget | null;
  onDeepLinkHandled?: () => void;
  createSignal?: number;
  resetAllSignal?: number;
  onCatalogMetaChange?: (meta: {
    catalogRevision: string;
    canWritePricing: boolean;
    hasOverrides: boolean;
  }) => void;
}

type ResourceFilter = 'all' | PricingResourceDto;
type SourceFilter = 'all' | 'override' | 'builtin' | 'config' | 'free';

interface TariffEditorState {
  mode: 'create' | 'edit';
  entry: PricingCatalogEntryDto | null;
  resource: PricingResourceDto;
  matchMode: 'model' | 'pattern';
  modelOrPattern: string;
  providerKey: string;
  priceMode: 'paid' | 'free';
  input: string;
  output: string;
  cachedInput: string;
  cacheWrite5m: string;
  cacheWrite1h: string;
  reasoningOutput: string;
  note: string;
}

function getResetActionKind(entry: PricingCatalogEntryDto | null): {
  mode: PricingDeleteModeDto;
  labelKey: string;
  fallbackLabel: string;
} | null {
  if (!entry) {
    return null;
  }
  if (entry.hasOverride && entry.hasConfigSeed) {
    return {
      mode: 'remove_override',
      labelKey: 'admin.quotas.pricing.restoreConfig',
      fallbackLabel: 'Restore config tariff',
    };
  }
  if ((entry.hasOverride || entry.hasConfigSeed) && entry.hasBuiltin) {
    return {
      mode: 'restore_builtin',
      labelKey: 'admin.quotas.pricing.restoreBuiltin',
      fallbackLabel: 'Restore built-in tariff',
    };
  }
  if (entry.hasOverride) {
    return {
      mode: 'delete',
      labelKey: 'admin.quotas.pricing.deleteTariff',
      fallbackLabel: 'Delete tariff',
    };
  }
  return null;
}

function extractApiError(err: unknown): { status?: number; code?: string; message: string } {
  if (typeof err === 'object' && err !== null) {
    const obj = err as {
      status?: number;
      statusCode?: number;
      code?: string;
      message?: string;
      body?: { error?: { code?: string; message?: string } };
    };
    const code = obj.body?.error?.code ?? obj.code;
    const message = obj.body?.error?.message ?? obj.message ?? 'Request failed';
    return { status: obj.status ?? obj.statusCode, code, message };
  }
  return { message: err instanceof Error ? err.message : 'Request failed' };
}

export function ModelPricingPanel({
  deepLinkTarget,
  onDeepLinkHandled,
  createSignal = 0,
  resetAllSignal = 0,
  onCatalogMetaChange,
}: ModelPricingPanelProps) {
  const { t } = useLocale();
  const [data, setData] = React.useState<AdminPricingCatalogResponseDto | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);

  const [search, setSearch] = React.useState('');
  const [resourceFilter, setResourceFilter] = React.useState<ResourceFilter>('all');
  const [sourceFilter, setSourceFilter] = React.useState<SourceFilter>('all');

  const [editor, setEditor] = React.useState<TariffEditorState | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [drawerError, setDrawerError] = React.useState<string | null>(null);
  const [impactPreview, setImpactPreview] = React.useState<PricingImpactPreviewResponseDto | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = React.useState(false);
  const [confirmResetPreview, setConfirmResetPreview] = React.useState<PricingImpactPreviewResponseDto | null>(null);
  const [resetBusy, setResetBusy] = React.useState(false);
  const [confirmResetAllOpen, setConfirmResetAllOpen] = React.useState(false);
  const [resetAllPreview, setResetAllPreview] = React.useState<PricingImpactPreviewResponseDto | null>(null);

  const prevCreateSignal = React.useRef(createSignal);
  const prevResetAllSignal = React.useRef(resetAllSignal);

  const load = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await fetchAdminPricingCatalog();
      setData(next);
      onCatalogMetaChange?.({
        catalogRevision: next.catalogRevision,
        canWritePricing: next.canWritePricing,
        hasOverrides: next.entries.some((e) => e.hasOverride || e.hasTombstone),
      });
    } catch (err) {
      setLoadError(extractApiError(err).message);
    } finally {
      setLoading(false);
    }
  }, [onCatalogMetaChange]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const openCreateDrawer = React.useCallback((prefill?: Partial<TariffEditorState>) => {
    setDrawerError(null);
    setImpactPreview(null);
    setEditor({
      mode: 'create',
      entry: null,
      resource: prefill?.resource ?? 'llm',
      matchMode: prefill?.matchMode ?? 'model',
      modelOrPattern: prefill?.modelOrPattern ?? '',
      providerKey: prefill?.providerKey ?? '*',
      priceMode: prefill?.priceMode ?? 'paid',
      input: prefill?.input ?? '',
      output: prefill?.output ?? '',
      cachedInput: prefill?.cachedInput ?? '',
      cacheWrite5m: prefill?.cacheWrite5m ?? '',
      cacheWrite1h: prefill?.cacheWrite1h ?? '',
      reasoningOutput: prefill?.reasoningOutput ?? '',
      note: prefill?.note ?? '',
    });
  }, []);

  const openEditDrawer = React.useCallback((entry: PricingCatalogEntryDto) => {
    setDrawerError(null);
    setImpactPreview(null);
    setEditor({
      mode: 'edit',
      entry,
      resource: entry.resource,
      matchMode: entry.isPattern ? 'pattern' : 'model',
      modelOrPattern: entry.modelPattern,
      providerKey: entry.providerKey,
      priceMode: entry.isFree ? 'free' : 'paid',
      input: entry.ratesPer1MUsd?.input ?? '',
      output: entry.ratesPer1MUsd?.output ?? '',
      cachedInput: entry.ratesPer1MUsd?.cachedInput ?? '',
      cacheWrite5m: entry.ratesPer1MUsd?.cacheWrite5m ?? '',
      cacheWrite1h: entry.ratesPer1MUsd?.cacheWrite1h ?? '',
      reasoningOutput: entry.ratesPer1MUsd?.reasoningOutput ?? '',
      note: entry.note ?? '',
    });
  }, []);

  // Respond to parent header "+ Add tariff" trigger
  React.useEffect(() => {
    if (createSignal !== prevCreateSignal.current) {
      prevCreateSignal.current = createSignal;
      openCreateDrawer();
    }
  }, [createSignal, openCreateDrawer]);

  // Respond to parent overflow menu "Reset tariff overrides" trigger
  React.useEffect(() => {
    if (resetAllSignal !== prevResetAllSignal.current) {
      prevResetAllSignal.current = resetAllSignal;
      setConfirmResetAllOpen(true);
      setResetAllPreview(null);
      void previewPricingMutation({ operation: 'reset_all' })
        .then(setResetAllPreview)
        .catch(() => {});
    }
  }, [resetAllSignal]);

  // Handle collision-free deep link (?tab=pricing&pricingResource=...&pricingModel=...&pricingProvider=...)
  React.useEffect(() => {
    if (!deepLinkTarget || loading || !data) {
      return;
    }
    const targetModel = deepLinkTarget.model.trim().toLowerCase();
    const targetProvider = (deepLinkTarget.provider ?? '*').trim().toLowerCase() || '*';
    const match =
      data.entries.find(
        (e) =>
          e.resource === deepLinkTarget.resource &&
          e.modelPattern === targetModel &&
          e.providerKey === targetProvider,
      ) ??
      data.entries.find(
        (e) =>
          e.resource === deepLinkTarget.resource &&
          e.modelPattern === targetModel &&
          e.providerKey === '*',
      );
    setSearch(targetModel);
    if (data.canWritePricing) {
      if (match) {
        openEditDrawer(match);
      } else {
        openCreateDrawer({
          resource: deepLinkTarget.resource,
          modelOrPattern: targetModel,
          providerKey: targetProvider,
        });
      }
    }
    onDeepLinkHandled?.();
  }, [data, deepLinkTarget, loading, onDeepLinkHandled, openCreateDrawer, openEditDrawer]);

  // Debounced server impact preview for broad prefix or free rules
  React.useEffect(() => {
    if (!editor || !data?.canWritePricing) {
      setImpactPreview(null);
      return;
    }
    const trimmed = editor.modelOrPattern.trim();
    const isPattern = editor.matchMode === 'pattern' || trimmed.endsWith('*');
    if (!trimmed || (!isPattern && editor.priceMode !== 'free')) {
      setImpactPreview(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void previewPricingMutation({
        operation: 'upsert',
        resource: editor.resource,
        providerKey: editor.providerKey.trim() || '*',
        ...(isPattern ? { pattern: trimmed } : { model: trimmed }),
        isFree: editor.priceMode === 'free',
        ...(editor.priceMode === 'paid' && editor.input.trim()
          ? {
              ratesPer1MUsd: {
                input: editor.input.trim(),
                ...(editor.resource === 'llm' ? { output: editor.output.trim() } : {}),
              },
            }
          : {}),
      })
        .then(setImpactPreview)
        .catch(() => setImpactPreview(null));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [data?.canWritePricing, editor]);

  const sourceLabel = React.useCallback(
    (source: PricingSourceDto, hasBuiltin: boolean, isFree: boolean): string => {
      if (isFree) {
        return t('admin.quotas.pricing.freeBadge', undefined, 'Free');
      }
      if (source === 'override') {
        return hasBuiltin
          ? t('admin.quotas.pricing.sourceModified', undefined, 'Modified')
          : t('admin.quotas.pricing.sourceCustom', undefined, 'Custom');
      }
      if (source === 'config') {
        return t('admin.quotas.pricing.sourceConfig', undefined, 'Config');
      }
      if (source === 'builtin') {
        return t('admin.quotas.pricing.sourceBuiltin', undefined, 'Built-in');
      }
      if (source === 'fallback_max') {
        return t('admin.quotas.pricing.sourceFallback', undefined, 'Fallback');
      }
      return t('admin.quotas.pricing.unpricedBadge', undefined, 'Unpriced');
    },
    [t],
  );

  const filteredEntries = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.entries ?? []).filter((e) => {
      if (resourceFilter !== 'all' && e.resource !== resourceFilter) {
        return false;
      }
      if (sourceFilter === 'free' && !e.isFree) {
        return false;
      }
      if (
        sourceFilter !== 'all' &&
        sourceFilter !== 'free' &&
        e.source !== sourceFilter
      ) {
        return false;
      }
      if (
        q &&
        !e.modelPattern.toLowerCase().includes(q) &&
        !e.providerKey.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [data?.entries, resourceFilter, search, sourceFilter]);

  const llmEntries = React.useMemo(
    () => filteredEntries.filter((e) => e.resource === 'llm'),
    [filteredEntries],
  );
  const embeddingEntries = React.useMemo(
    () => filteredEntries.filter((e) => e.resource === 'embeddings'),
    [filteredEntries],
  );

  const liveSamplePreview = React.useMemo(() => {
    if (!editor) {
      return null;
    }
    if (editor.priceMode === 'free') {
      return '$0';
    }
    return computeSamplePreviewUsd(editor.resource, editor.input, editor.output);
  }, [editor]);

  const handleSave = async () => {
    if (!editor || !data) {
      return;
    }
    const target = editor.modelOrPattern.trim();
    if (!target) {
      setDrawerError(
        t('admin.quotas.pricing.validation.modelRequired', undefined, 'Enter a model identifier or prefix pattern.'),
      );
      return;
    }
    const isPattern = editor.matchMode === 'pattern' || target.endsWith('*');
    if (editor.priceMode === 'paid') {
      if (!editor.input.trim()) {
        setDrawerError(
          t('admin.quotas.pricing.validation.inputRequired', undefined, 'Enter an input token rate (USD per 1M).'),
        );
        return;
      }
      if (editor.resource === 'llm' && !editor.output.trim()) {
        setDrawerError(
          t('admin.quotas.pricing.validation.outputRequired', undefined, 'Enter an output token rate (USD per 1M).'),
        );
        return;
      }
    }

    setSaving(true);
    setDrawerError(null);
    setActionError(null);
    try {
      const saved = await upsertPricingRule({
        resource: editor.resource,
        providerKey: editor.providerKey.trim() || '*',
        ...(isPattern ? { pattern: target } : { model: target }),
        isFree: editor.priceMode === 'free',
        ...(editor.priceMode === 'paid'
          ? {
              ratesPer1MUsd: {
                input: editor.input.trim(),
                ...(editor.resource === 'llm' ? { output: editor.output.trim() } : {}),
                ...(editor.cachedInput.trim() ? { cachedInput: editor.cachedInput.trim() } : {}),
                ...(editor.cacheWrite5m.trim() ? { cacheWrite5m: editor.cacheWrite5m.trim() } : {}),
                ...(editor.cacheWrite1h.trim() ? { cacheWrite1h: editor.cacheWrite1h.trim() } : {}),
                ...(editor.reasoningOutput.trim()
                  ? { reasoningOutput: editor.reasoningOutput.trim() }
                  : {}),
              },
            }
          : {}),
        ...(editor.note.trim() ? { note: editor.note.trim() } : {}),
        expectedRevision: data.catalogRevision,
      });
      setEditor(null);
      setStatusMessage(
        t(
          'admin.quotas.pricing.savedBanner',
          { model: target, revision: saved.catalogRevision },
          'Saved tariff for {model} (revision {revision}).',
        ),
      );
      await load();
    } catch (err) {
      const parsed = extractApiError(err);
      if (parsed.status === 412 || parsed.code === 'KB_QUOTA_PRICING_PRECONDITION_FAILED') {
        setDrawerError(
          t(
            'admin.quotas.pricing.staleRevisionError',
            undefined,
            'Pricing catalog was updated elsewhere. Reload and try again.',
          ),
        );
      } else {
        setDrawerError(parsed.message);
      }
    } finally {
      setSaving(false);
    }
  };

  const resetAction = getResetActionKind(editor?.entry ?? null);

  const openConfirmReset = () => {
    if (!editor?.entry || !resetAction) {
      return;
    }
    setConfirmResetOpen(true);
    setConfirmResetPreview(null);
    void previewPricingMutation({
      operation: 'delete',
      resource: editor.entry.resource,
      providerKey: editor.entry.providerKey,
      ...(editor.entry.isPattern
        ? { pattern: editor.entry.modelPattern }
        : { model: editor.entry.modelPattern }),
      mode: resetAction.mode,
    })
      .then(setConfirmResetPreview)
      .catch(() => {});
  };

  const handleConfirmReset = async () => {
    if (!editor?.entry || !resetAction || !data) {
      return;
    }
    setResetBusy(true);
    setDrawerError(null);
    try {
      const res = await deletePricingRule({
        resource: editor.entry.resource,
        providerKey: editor.entry.providerKey,
        ...(editor.entry.isPattern
          ? { pattern: editor.entry.modelPattern }
          : { model: editor.entry.modelPattern }),
        mode: resetAction.mode,
        expectedRevision: data.catalogRevision,
      });
      setConfirmResetOpen(false);
      setEditor(null);
      setStatusMessage(
        t(
          'admin.quotas.pricing.resetDoneBanner',
          { model: editor.entry.modelPattern, revision: res.catalogRevision },
          'Reset tariff for {model} (revision {revision}).',
        ),
      );
      await load();
    } catch (err) {
      setDrawerError(extractApiError(err).message);
      setConfirmResetOpen(false);
    } finally {
      setResetBusy(false);
    }
  };

  const handleConfirmResetAll = async () => {
    if (!data) {
      return;
    }
    setResetBusy(true);
    setActionError(null);
    try {
      const res = await resetAllPricingOverrides(data.catalogRevision);
      setConfirmResetAllOpen(false);
      setStatusMessage(
        t(
          'admin.quotas.pricing.resetAllDoneBanner',
          { count: res.removedCount, revision: res.catalogRevision },
          'Removed {count} tariff override(s) (revision {revision}).',
        ),
      );
      await load();
    } catch (err) {
      setActionError(extractApiError(err).message);
      setConfirmResetAllOpen(false);
    } finally {
      setResetBusy(false);
    }
  };

  if (loading && !data) {
    return <UISkeletonTable columns={['2fr', '1fr', '1fr', '1fr', '120px']} rows={6} />;
  }

  if (loadError) {
    return (
      <div className={styles.calmEmptyCard}>
        <UIAlert variant="error" showIcon message={loadError} />
        <UIButton onClick={() => void load()}>
          {t('admin.quotas.retry', undefined, 'Retry')}
        </UIButton>
      </div>
    );
  }

  const canWrite = Boolean(data?.canWritePricing);
  const unpriced = data?.detectedUnpriced ?? [];

  return (
    <div className={styles.root} data-testid="model-pricing-panel">
      {statusMessage && (
        <div role="status">
          <UIAlert variant="success" showIcon message={statusMessage} />
        </div>
      )}
      {actionError && <UIAlert variant="error" showIcon message={actionError} />}

      {/* Filter bar */}
      <div className={styles.pricingFilterBar}>
        <div className={styles.pricingSearch}>
          <UIInput
            value={search}
            onChange={(val) => setSearch(val)}
            placeholder={t('admin.quotas.pricing.searchPlaceholder', undefined, 'Search model or provider…')}
            prefix={<UIIcon name="search" size="sm" />}
            allowClear
          />
        </div>
        <UISegmented
          value={resourceFilter}
          onChange={(val) => setResourceFilter(val as ResourceFilter)}
          options={[
            { label: t('admin.quotas.pricing.filterAll', undefined, 'All'), value: 'all' },
            { label: 'LLM', value: 'llm' },
            { label: t('admin.quotas.pricing.filterEmbeddings', undefined, 'Embeddings'), value: 'embeddings' },
          ]}
        />
        <div className={styles.pricingFilterSelect}>
          <UISelect
            value={sourceFilter}
            onChange={(val) => setSourceFilter(val as SourceFilter)}
            options={[
              { label: t('admin.quotas.pricing.allSources', undefined, 'All sources'), value: 'all' },
              { label: t('admin.quotas.pricing.sourceModified', undefined, 'Modified'), value: 'override' },
              { label: t('admin.quotas.pricing.sourceBuiltin', undefined, 'Built-in'), value: 'builtin' },
              { label: t('admin.quotas.pricing.sourceConfig', undefined, 'Config'), value: 'config' },
              { label: t('admin.quotas.pricing.freeBadge', undefined, 'Free'), value: 'free' },
            ]}
          />
        </div>
      </div>

      {/* Conditional Needs pricing remediation card */}
      {unpriced.length > 0 && (
        <section className={styles.pricingUnpricedCard} data-testid="pricing-unpriced-card">
          <div className={styles.groupHeader}>
            <h3 className={styles.groupTitle}>
              {t('admin.quotas.pricing.needsPricingTitle', { count: unpriced.length }, 'Needs pricing · {count}')}
            </h3>
          </div>
          {unpriced.map((obs) => (
            <div key={obs.observationId} className={styles.pricingUnpricedRow}>
              <div className={styles.rowMain}>
                <span className={styles.pricingModelCell}>{obs.model}</span>
                <span className={styles.pricingProviderCell}>
                  {obs.resource === 'embeddings' ? 'Embeddings' : 'LLM'} · {obs.providerKey} · {obs.count}×
                </span>
              </div>
              {canWrite && (
                <UIButton
                  size="small"
                  onClick={() =>
                    openCreateDrawer({
                      resource: obs.resource,
                      modelOrPattern: obs.model,
                      providerKey: obs.providerKey,
                    })
                  }
                >
                  {t('admin.quotas.pricing.setTariffAction', undefined, 'Set tariff')}
                </UIButton>
              )}
            </div>
          ))}
        </section>
      )}

      {/* LLM Table */}
      {(resourceFilter === 'all' || resourceFilter === 'llm') && llmEntries.length > 0 && (
        <section className={styles.group} data-testid="pricing-llm-table">
          <div className={styles.groupHeader}>
            <h3 className={styles.groupTitle}>
              {t('admin.quotas.pricing.llmSectionTitle', { count: llmEntries.length }, 'Language models · {count}')}
            </h3>
            <span className={styles.revisionText}>
              {t('admin.quotas.pricing.perMillionHint', undefined, 'USD per 1M tokens')}
            </span>
          </div>
          <div className={styles.groupList}>
            <div className={`${styles.pricingTableRowLlm} ${styles.pricingTableHeader}`}>
              <span>{t('admin.quotas.pricing.colModel', undefined, 'Model')}</span>
              <span>{t('admin.quotas.pricing.colProvider', undefined, 'Provider')}</span>
              <span>{t('admin.quotas.pricing.colInput', undefined, 'Input')}</span>
              <span>{t('admin.quotas.pricing.colOutput', undefined, 'Output')}</span>
              <span className={styles.pricingSourceCell}>
                {t('admin.quotas.pricing.colSource', undefined, 'Source')}
              </span>
            </div>
            {llmEntries.map((entry) => (
              <div
                key={`llm:${entry.providerKey}:${entry.modelPattern}`}
                role="button"
                tabIndex={0}
                className={`${styles.pricingTableRowLlm} ${entry.source === 'builtin' ? styles.pricingTableRowQuiet : ''}`}
                data-testid={`pricing-row-${entry.modelPattern}`}
                onClick={() => openEditDrawer(entry)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openEditDrawer(entry);
                  }
                }}
              >
                <span className={styles.pricingModelCell}>{entry.modelPattern}</span>
                <span className={styles.pricingProviderCell}>
                  {entry.providerKey === '*'
                    ? t('admin.quotas.pricing.anyProvider', undefined, 'All providers')
                    : entry.providerKey}
                </span>
                <span className={styles.pricingRateCell}>
                  {entry.isFree
                    ? t('admin.quotas.pricing.freeBadge', undefined, 'Free')
                    : formatTariffRateUsd(entry.ratesPer1MUsd?.input)}
                </span>
                <span className={styles.pricingRateCell}>
                  {entry.isFree ? '—' : formatTariffRateUsd(entry.ratesPer1MUsd?.output)}
                </span>
                <span className={styles.pricingSourceCell}>
                  <UITag>{sourceLabel(entry.source, entry.hasBuiltin, entry.isFree)}</UITag>
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Embeddings Table */}
      {(resourceFilter === 'all' || resourceFilter === 'embeddings') && embeddingEntries.length > 0 && (
        <section className={styles.group} data-testid="pricing-embeddings-table">
          <div className={styles.groupHeader}>
            <h3 className={styles.groupTitle}>
              {t('admin.quotas.pricing.embeddingsSectionTitle', { count: embeddingEntries.length }, 'Embeddings · {count}')}
            </h3>
          </div>
          <div className={styles.groupList}>
            <div className={`${styles.pricingTableRowEmb} ${styles.pricingTableHeader}`}>
              <span>{t('admin.quotas.pricing.colModel', undefined, 'Model')}</span>
              <span>{t('admin.quotas.pricing.colProvider', undefined, 'Provider')}</span>
              <span>{t('admin.quotas.pricing.colInput', undefined, 'Input')}</span>
              <span className={styles.pricingSourceCell}>
                {t('admin.quotas.pricing.colSource', undefined, 'Source')}
              </span>
            </div>
            {embeddingEntries.map((entry) => (
              <div
                key={`emb:${entry.providerKey}:${entry.modelPattern}`}
                role="button"
                tabIndex={0}
                className={`${styles.pricingTableRowEmb} ${entry.source === 'builtin' ? styles.pricingTableRowQuiet : ''}`}
                data-testid={`pricing-row-${entry.modelPattern}`}
                onClick={() => openEditDrawer(entry)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openEditDrawer(entry);
                  }
                }}
              >
                <span className={styles.pricingModelCell}>{entry.modelPattern}</span>
                <span className={styles.pricingProviderCell}>
                  {entry.providerKey === '*'
                    ? t('admin.quotas.pricing.anyProvider', undefined, 'All providers')
                    : entry.providerKey}
                </span>
                <span className={styles.pricingRateCell}>
                  {entry.isFree
                    ? t('admin.quotas.pricing.freeBadge', undefined, 'Free')
                    : formatTariffRateUsd(entry.ratesPer1MUsd?.input)}
                </span>
                <span className={styles.pricingSourceCell}>
                  <UITag>{sourceLabel(entry.source, entry.hasBuiltin, entry.isFree)}</UITag>
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Tariff Editor Drawer */}
      <UIDrawer
        open={Boolean(editor)}
        title={
          editor?.mode === 'edit'
            ? t('admin.quotas.pricing.drawerEditTitle', undefined, 'Edit tariff')
            : t('admin.quotas.pricing.drawerAddTitle', undefined, 'Add tariff')
        }
        width={480}
        mobileBottomSheet
        onClose={() => setEditor(null)}
        footer={
          editor ? (
            <div className={styles.drawerFooter}>
              <div>
                {canWrite && resetAction && (
                  <UIButton variant="text" danger onClick={openConfirmReset}>
                    {t(resetAction.labelKey, undefined, resetAction.fallbackLabel)}
                  </UIButton>
                )}
              </div>
              <div className={styles.headerActions}>
                <UIButton onClick={() => setEditor(null)}>
                  {t('admin.platform.cancel', undefined, 'Cancel')}
                </UIButton>
                {canWrite && (
                  <UIButton variant="primary" loading={saving} onClick={() => void handleSave()}>
                    {t('admin.platform.save', undefined, 'Save')}
                  </UIButton>
                )}
              </div>
            </div>
          ) : null
        }
      >
        {editor && (
          <div className={styles.drawerBody}>
            {drawerError && <UIAlert variant="error" showIcon message={drawerError} />}

            {editor.mode === 'create' && (
              <div className={styles.pricingTwoColGrid}>
                <div className={styles.pricingSubgridField}>
                  <label className={styles.fieldLabel}>
                    {t('admin.quotas.pricing.fieldResource', undefined, 'Resource')}
                  </label>
                  <UISegmented
                    value={editor.resource}
                    onChange={(val) => setEditor({ ...editor, resource: val as PricingResourceDto })}
                    options={[
                      { label: 'LLM', value: 'llm' },
                      { label: t('admin.quotas.pricing.filterEmbeddings', undefined, 'Embeddings'), value: 'embeddings' },
                    ]}
                  />
                </div>
                <div className={styles.pricingSubgridField}>
                  <label className={styles.fieldLabel}>
                    {t('admin.quotas.pricing.fieldMatchMode', undefined, 'Match')}
                  </label>
                  <UISegmented
                    value={editor.matchMode}
                    onChange={(val) => setEditor({ ...editor, matchMode: val as 'model' | 'pattern' })}
                    options={[
                      { label: t('admin.quotas.pricing.matchExact', undefined, 'Exact'), value: 'model' },
                      { label: t('admin.quotas.pricing.matchPrefix', undefined, 'Prefix *'), value: 'pattern' },
                    ]}
                  />
                </div>
              </div>
            )}

            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor="pricing-model-input">
                {editor.matchMode === 'pattern'
                  ? t('admin.quotas.pricing.fieldPattern', undefined, 'Model prefix pattern')
                  : t('admin.quotas.pricing.fieldModel', undefined, 'Model')}
              </label>
              <UIInput
                id="pricing-model-input"
                value={editor.modelOrPattern}
                disabled={editor.mode === 'edit' || !canWrite}
                onChange={(val) => setEditor({ ...editor, modelOrPattern: val })}
                placeholder={editor.matchMode === 'pattern' ? 'ollama/*' : 'gpt-4o-mini'}
              />
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor="pricing-provider-input">
                {t('admin.quotas.pricing.fieldProvider', undefined, 'Provider')}
              </label>
              <UIInput
                id="pricing-provider-input"
                value={editor.providerKey}
                disabled={editor.mode === 'edit' || !canWrite}
                onChange={(val) => setEditor({ ...editor, providerKey: val })}
                placeholder="* (all providers), openai, vibeproxy, ollama"
              />
            </div>

            <UISegmented
              value={editor.priceMode}
              disabled={!canWrite}
              onChange={(val) => setEditor({ ...editor, priceMode: val as 'paid' | 'free' })}
              options={[
                { label: t('admin.quotas.pricing.modePaid', undefined, 'Paid'), value: 'paid' },
                { label: t('admin.quotas.pricing.modeFree', undefined, 'Free'), value: 'free' },
              ]}
            />

            {editor.priceMode === 'free' ? (
              <UIAlert
                variant="info"
                showIcon
                message={t(
                  'admin.quotas.pricing.freeNotice',
                  undefined,
                  'Requests to this model do not spend monetary budget. Token and rate limits continue to apply.',
                )}
              />
            ) : (
              <>
                <div className={styles.pricingTwoColGrid}>
                  <div className={styles.pricingSubgridField}>
                    <label className={styles.fieldLabel} htmlFor="pricing-input-rate">
                      {t('admin.quotas.pricing.fieldInputRate', undefined, 'Input tokens ($ / 1M)')}
                    </label>
                    <UIInput
                      id="pricing-input-rate"
                      value={editor.input}
                      disabled={!canWrite}
                      onChange={(val) => setEditor({ ...editor, input: val })}
                      placeholder="0.15"
                    />
                  </div>
                  {editor.resource === 'llm' && (
                    <div className={styles.pricingSubgridField}>
                      <label className={styles.fieldLabel} htmlFor="pricing-output-rate">
                        {t('admin.quotas.pricing.fieldOutputRate', undefined, 'Output tokens ($ / 1M)')}
                      </label>
                      <UIInput
                        id="pricing-output-rate"
                        value={editor.output}
                        disabled={!canWrite}
                        onChange={(val) => setEditor({ ...editor, output: val })}
                        placeholder="0.60"
                      />
                    </div>
                  )}
                </div>

                {editor.resource === 'llm' && (
                  <UIAccordion
                    items={[
                      {
                        key: 'advanced-rates',
                        label: t(
                          'admin.quotas.pricing.advancedAccordion',
                          undefined,
                          'Cache & reasoning tokens',
                        ),
                        children: (
                          <div className={styles.pricingTwoColGrid}>
                            <div className={styles.pricingSubgridField}>
                              <label className={styles.fieldLabel}>
                                {t('admin.quotas.pricing.fieldCachedInput', undefined, 'Cache read ($ / 1M)')}
                              </label>
                              <UIInput
                                value={editor.cachedInput}
                                disabled={!canWrite}
                                onChange={(val) => setEditor({ ...editor, cachedInput: val })}
                                placeholder={t('admin.quotas.pricing.inheritsInput', undefined, 'Same as input')}
                              />
                            </div>
                            <div className={styles.pricingSubgridField}>
                              <label className={styles.fieldLabel}>
                                {t('admin.quotas.pricing.fieldReasoning', undefined, 'Reasoning ($ / 1M)')}
                              </label>
                              <UIInput
                                value={editor.reasoningOutput}
                                disabled={!canWrite}
                                onChange={(val) => setEditor({ ...editor, reasoningOutput: val })}
                                placeholder={t('admin.quotas.pricing.inheritsOutput', undefined, 'Same as output')}
                              />
                            </div>
                            <div className={styles.pricingSubgridField}>
                              <label className={styles.fieldLabel}>
                                {t('admin.quotas.pricing.fieldCacheWrite5m', undefined, 'Cache write 5m ($ / 1M)')}
                              </label>
                              <UIInput
                                value={editor.cacheWrite5m}
                                disabled={!canWrite}
                                onChange={(val) => setEditor({ ...editor, cacheWrite5m: val })}
                                placeholder={t('admin.quotas.pricing.inheritsInput', undefined, 'Same as input')}
                              />
                            </div>
                            <div className={styles.pricingSubgridField}>
                              <label className={styles.fieldLabel}>
                                {t('admin.quotas.pricing.fieldCacheWrite1h', undefined, 'Cache write 1h ($ / 1M)')}
                              </label>
                              <UIInput
                                value={editor.cacheWrite1h}
                                disabled={!canWrite}
                                onChange={(val) => setEditor({ ...editor, cacheWrite1h: val })}
                                placeholder={t('admin.quotas.pricing.inheritsInput', undefined, 'Same as input')}
                              />
                            </div>
                          </div>
                        ),
                      },
                    ]}
                  />
                )}
              </>
            )}

            {/* Exact BigInt live sample preview */}
            <div className={styles.pricingPreviewBox} data-testid="pricing-sample-preview">
              <span>
                {editor.resource === 'embeddings'
                  ? t('admin.quotas.pricing.sampleEmbeddings', undefined, '10,000 input tokens')
                  : t('admin.quotas.pricing.sampleLlm', undefined, '10,000 input + 2,000 output')}
              </span>
              <span className={styles.pricingPreviewAmount}>
                {liveSamplePreview ?? '—'}
              </span>
            </div>

            {impactPreview && impactPreview.affectedCount > 0 && (
              <UIAlert
                variant="warning"
                showIcon
                message={t(
                  'admin.quotas.pricing.impactPreview',
                  {
                    count: impactPreview.affectedCount,
                    free: impactPreview.becomesFreeCount,
                  },
                  'Affects {count} known model(s) ({free} become free).',
                )}
              />
            )}
          </div>
        )}
      </UIDrawer>

      {/* Context-specific reset / delete confirm modal */}
      <UIConfirmModal
        open={confirmResetOpen}
        title={
          resetAction
            ? t(resetAction.labelKey, undefined, resetAction.fallbackLabel)
            : t('admin.quotas.pricing.deleteTariff', undefined, 'Delete tariff')
        }
        description={
          confirmResetPreview
            ? t(
                'admin.quotas.pricing.confirmResetPreview',
                {
                  count: confirmResetPreview.affectedCount,
                  unpriced: confirmResetPreview.becomesUnpricedCount,
                },
                '{count} model(s) will change ({unpriced} become unpriced).',
              )
            : t(
                'admin.quotas.pricing.confirmResetDesc',
                undefined,
                'Lower-priority configuration or built-in rates will take effect for new calls. Historical receipts are never repriced.',
              )
        }
        confirmLabel={
          resetAction
            ? t(resetAction.labelKey, undefined, resetAction.fallbackLabel)
            : t('admin.quotas.pricing.deleteTariff', undefined, 'Delete tariff')
        }
        danger
        loading={resetBusy}
        onCancel={() => setConfirmResetOpen(false)}
        onConfirm={() => void handleConfirmReset()}
      />

      {/* Bulk reset-all confirm modal */}
      <UIConfirmModal
        open={confirmResetAllOpen}
        title={t('admin.quotas.pricing.resetAllTitle', undefined, 'Reset tariff overrides')}
        description={
          resetAllPreview
            ? t(
                'admin.quotas.pricing.resetAllPreviewDesc',
                {
                  count: resetAllPreview.affectedCount,
                  unpriced: resetAllPreview.becomesUnpricedCount,
                },
                'Removes all operator overrides atomically. {count} model(s) will change ({unpriced} become unpriced).',
              )
            : t(
                'admin.quotas.pricing.resetAllDesc',
                undefined,
                'Removes all operator pricing overrides atomically. Historical receipts are never repriced.',
              )
        }
        confirmLabel={t('admin.quotas.pricing.resetAllConfirm', undefined, 'Reset overrides')}
        danger
        loading={resetBusy}
        onCancel={() => setConfirmResetAllOpen(false)}
        onConfirm={() => void handleConfirmResetAll()}
      />
    </div>
  );
}
