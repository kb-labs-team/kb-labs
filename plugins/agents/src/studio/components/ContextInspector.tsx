import React, { useState, useEffect, useRef } from 'react';
import { UIButton, UIIcon, UIInput, UIModal, UIPopover, UIProgress, UISkeletonKeyValue, UISkeletonText, UISwitch, UITooltip, UITypographyText, useData, useMutateData, usePluginI18n, useUIMessage, useUITheme } from '@kb-labs/sdk/studio';
import { ContextBreakdown, ContextTimeline, type ContextSnapshot, type ContextSource } from './ContextBreakdown';
import styles from './ContextInspector.module.css';

interface ContextReport {
  sources: ContextSource[];
  totalTokens: number | null;
  modelWindowTokens: number | null;
  contextSettings?: ContextSettings;
  cache: { status: 'reported' | 'unknown'; inputTokens?: number; cachedTokens?: number };
  timeline?: ContextSnapshot[];
  proposal?: Proposal;
  capturedAt?: string | null;
  snapshotStale?: boolean;
}
interface Proposal { proposalId: string; summary: string; beforeTokens: number; afterTokens: number }
interface Usage { inputTokens: number | null; outputTokens: number | null; cachedTokens: number | null; costUsd: number | null }
interface ContextSettings { autoCompaction: boolean; threshold: number }

function isSource(value: ContextSource): boolean {
  return !!value && typeof value.kind === 'string' && typeof value.name === 'string' &&
    typeof value.tokens === 'number' && Number.isFinite(value.tokens) && value.tokens >= 0;
}
function isContextReport(value: unknown): value is ContextReport {
  if (!value || typeof value !== 'object') { return false; }
  const report = value as Partial<ContextReport>;
  const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  return (report.totalTokens === null || count(report.totalTokens)) &&
    (report.modelWindowTokens === null || (count(report.modelWindowTokens) && report.modelWindowTokens! > 0)) &&
    Array.isArray(report.sources) && report.sources.every(isSource) &&
    (report.timeline === undefined || (Array.isArray(report.timeline) && report.timeline.every(item => !!item &&
      count(item.iteration) && count(item.totalTokens) &&
      (item.deltaTokens === null || (typeof item.deltaTokens === 'number' && Number.isFinite(item.deltaTokens))) &&
      Array.isArray(item.sources) && item.sources.every(isSource)))) &&
    !!report.cache && (report.cache.status === 'reported' || report.cache.status === 'unknown');
}
function isContextSettings(value: unknown): value is ContextSettings {
  if (!value || typeof value !== 'object') { return false; }
  const settings = value as Partial<ContextSettings>;
  return typeof settings.autoCompaction === 'boolean' && typeof settings.threshold === 'number' &&
    Number.isSafeInteger(settings.threshold) && settings.threshold > 0;
}
const isProposal = (p: Proposal | undefined): p is Proposal => !!p && typeof p.proposalId === 'string' &&
  typeof p.summary === 'string' && Number.isFinite(p.beforeTokens) && Number.isFinite(p.afterTokens);

export function ContextInspector({ sessionId, refreshKey, request: openRequest, compactionDisabled, supportsCompaction = true, runnerLabel, fallbackWindowTokens, onInspect }: {
  sessionId: string; onBranch: (id: string) => void; refreshKey?: unknown;
  request?: { mode: 'context' | 'compact'; instructions?: string; id: number };
  compactionDisabled?: boolean;
  supportsCompaction?: boolean;
  runnerLabel?: string;
  fallbackWindowTokens?: number;
  onInspect?: () => void;
}) {
  const { token } = useUITheme();
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const format = (n: number) => n.toLocaleString(locale);
  const tokenText = (count: number) => t('common.tokens', { count }, '{count, plural, one {# token} other {# tokens}}');
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [cacheOpen, setCacheOpen] = useState(false);
  const [instructions, setInstructions] = useState('');
  const [thresholdText, setThresholdText] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  useEffect(() => {
    if (openRequest) {
      setSummaryOpen(false);
      setInstructions(openRequest.mode === 'compact' ? openRequest.instructions ?? '' : '');
      if (onInspect && openRequest.mode === 'context') {
        onInspect();
      } else {
        setOpen(true);
      }
    }
  }, [openRequest, onInspect]);
  const [messageApi, holder] = useUIMessage();
  const base = `/v1/plugins/agents/sessions/${sessionId}`;
  const context = useData<ContextReport>(base + '/context');
  const settings = useData<{ contextSettings: ContextSettings }>(base + '/context-settings');
  const report = !context.isError && isContextReport(context.data) ? context.data : undefined;
  const settingsValue = !settings.isError && isContextSettings(settings.data?.contextSettings) ? settings.data.contextSettings : undefined;
  const contextUnavailable = context.isError || (!context.isLoading && !report);
  const settingsUnavailable = settings.isError || (!settings.isLoading && !settingsValue);
  const previousRefresh = useRef(refreshKey);
  const refetchContext = useRef(context.refetch);
  refetchContext.current = context.refetch;
  useEffect(() => {
    if (previousRefresh.current !== refreshKey) {
      previousRefresh.current = refreshKey;
      void refetchContext.current();
    }
  }, [refreshKey]);
  useEffect(() => {
    if (settingsValue) { setThresholdText(String(settingsValue.threshold)); }
  }, [settingsValue]);
  const pendingId = report?.proposal?.proposalId;
  useEffect(() => {
    if (isProposal(report?.proposal)) { setProposal(report.proposal); }
    // A changed server proposal also includes proposals made outside Studio.
  }, [pendingId]); // eslint-disable-line react-hooks/exhaustive-deps
  const usage = useData<{ categories: Record<'main' | 'child' | 'safety' | 'compaction', Usage>; totals: Usage }>(
    base + '/usage', { enabled: open && usageOpen });
  const propose = useMutateData<{ instructions?: string }, Proposal>(base + '/compaction', 'POST');
  const proposeRef = useRef(propose.mutateAsync);
  proposeRef.current = propose.mutateAsync;
  const requestedCompaction = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (openRequest?.mode !== 'compact' || compactionDisabled || requestedCompaction.current === openRequest.id) { return; }
    requestedCompaction.current = openRequest.id;
    void proposeRef.current({ instructions: openRequest.instructions?.trim() || undefined }).then(result => {
      if (!isProposal(result)) { throw new Error(t('context.invalidProposal', undefined, 'Invalid compaction proposal')); }
      setProposal(result);
    }).catch(error => messageApi.error(error instanceof Error ? error.message : t('context.proposeError', undefined, 'Could not propose compaction')));
  }, [openRequest, compactionDisabled, messageApi, t]);
  const apply = useMutateData<{ id: string; apply: boolean }, { applied: boolean }>(
    input => base + '/compaction/' + input.id, { method: 'POST', mapBody: input => ({ apply: input.apply }) });
  const save = useMutateData<ContextSettings, { contextSettings: ContextSettings }>(base + '/context-settings', 'PATCH');
  const request = async () => {
    try {
      const result = await propose.mutateAsync({ instructions: instructions.trim() || undefined });
      if (!isProposal(result)) { throw new Error(t('context.invalidProposal', undefined, 'Invalid compaction proposal')); }
      setProposal(result);
    } catch (error) { messageApi.error(error instanceof Error ? error.message : t('context.proposeError', undefined, 'Could not propose compaction')); }
  };
  const decide = async (accepted: boolean) => {
    if (!proposal) { return; }
    try {
      const result = await apply.mutateAsync({ id: proposal.proposalId, apply: accepted });
      if (accepted && !result.applied) { throw new Error(t('context.applyError', undefined, 'The compaction proposal could not be applied. Request a new proposal.')); }
      setProposal(null);
      void context.refetch();
    } catch (error) { messageApi.error(error instanceof Error ? error.message : t('context.updateError', undefined, 'Could not update compaction')); }
  };
  const updateSettings = async (next: ContextSettings) => {
    try { await save.mutateAsync(next); await settings.refetch(); await context.refetch(); }
    catch (error) { messageApi.error(error instanceof Error ? error.message : t('context.saveSettingsError', undefined, 'Could not save compaction settings')); }
  };
  const labels = {
    main: t('context.usageMain', undefined, 'Main execution'),
    child: t('context.usageChild', undefined, 'Child tasks'),
    safety: t('context.usageSafety', undefined, 'Safety checks'),
    compaction: t('context.usageCompaction', undefined, 'Compaction'),
  };
  const unknown = t('common.unknown', undefined, 'Unknown');
  const usageFormat = (value: number | null, suffix = '') => value === null ? unknown : `${format(value)}${suffix}`;
  const tokens = report?.totalTokens ?? undefined;
  const windowSize = (typeof report?.modelWindowTokens === 'number' && Number.isFinite(report.modelWindowTokens) && report.modelWindowTokens > 0)
    ? report.modelWindowTokens
    : (typeof fallbackWindowTokens === 'number' && Number.isFinite(fallbackWindowTokens) && fallbackWindowTokens > 0 ? fallbackWindowTokens : undefined);
  const reportSettings = context.data?.contextSettings;
  const threshold = settingsValue?.threshold ?? (isContextSettings(reportSettings) ? reportSettings.threshold : undefined);
  const denominator = windowSize ?? threshold;
  const percent = tokens !== undefined && denominator ? Math.min(100, Math.max(0, tokens / denominator * 100)) : undefined;
  const indicatorLabel = [
    tokens === undefined ? t('context.estimateUnavailable', undefined, 'Context estimate unavailable') : t('context.estimatedTokensLabel', { count: tokens }, '{count, plural, one {# estimated token} other {# estimated tokens}}'),
    windowSize ? t('context.modelWindowLabel', { count: windowSize }, '{count, plural, one {# token model window} other {# token model window}}') : t('context.modelWindowUnknown', undefined, 'Model window unknown'),
    threshold ? t('context.compactionThresholdLabel', { count: threshold }, '{count, plural, one {# token compaction threshold} other {# token compaction threshold}}') : t('context.compactionThresholdUnavailable', undefined, 'Compaction threshold unavailable'),
  ].join(' · ');
  const captured = report?.capturedAt ? new Date(report.capturedAt) : undefined;
  const capturedLabel = captured && Number.isFinite(captured.getTime()) ? captured.toLocaleString(locale) : undefined;
  const summary = <div className={styles.summaryRow}>
    {percent !== undefined && <UIProgress type="circle" size={72} percent={percent} strokeWidth={8}
      strokeColor={token.colorPrimary} trailColor={token.colorBorder}
      format={() => tokens !== undefined && denominator && tokens > 0 && tokens < denominator / 100 ? '<1%' : `${Math.round(percent)}%`} />}
    <div className={styles.summaryMeta}>
      <UITypographyText strong>{tokens === undefined ? t('context.estimatedContextUnknown', undefined, 'Estimated context · unknown') : t('context.estimatedContext', { tokens: tokenText(tokens) }, `Estimated context · ${tokenText(tokens)}`)}</UITypographyText>
      <UITypographyText type="secondary">{t('context.modelWindowValue', { value: windowSize ? tokenText(windowSize) : unknown }, `Model window · ${windowSize ? tokenText(windowSize) : unknown}`)}</UITypographyText>
      <UITypographyText type="secondary">{t('context.compactionThresholdValue', { value: threshold ? tokenText(threshold) : unknown }, `Compaction threshold · ${threshold ? tokenText(threshold) : unknown}`)}</UITypographyText>
      {capturedLabel && <UITypographyText type="secondary" className={styles.metaSm}>{t('context.captured', { date: capturedLabel }, `Captured · ${capturedLabel}`)}</UITypographyText>}
      {report && tokens === undefined && <UITypographyText type="secondary" className={styles.metaSm}>{t('context.noSnapshotYet', undefined, 'No request snapshot yet. An estimate will appear after the next model request.')}</UITypographyText>}
      {report?.snapshotStale && <UITypographyText type="secondary">{t('context.snapshotStale', undefined, 'Latest request estimate · awaiting next request')}</UITypographyText>}
    </div>
  </div>;
  const cacheLabel = report?.cache.status === 'reported' && typeof report.cache.cachedTokens === 'number'
    ? t('context.cachedInput', { tokens: tokenText(report.cache.cachedTokens) }, `Cached input: ${tokenText(report.cache.cachedTokens)} (provider reported; included in input)`)
    : t('context.cachedInputUnknown', undefined, 'Cached input: unknown');
  const inspectorLabel = t('context.inspector', undefined, 'Context inspector');
  return <>
    {holder}
    <UIPopover trigger="click" placement="topRight" open={summaryOpen && !open} onOpenChange={setSummaryOpen} destroyOnHidden
      content={<div role="dialog" aria-label={t('context.summaryAria', undefined, 'Context summary')} className={styles.popoverBody}>
        {summary}
        <UITypographyText type="secondary" className={styles.metaSm}>{windowSize ? t('context.ringModelWindow', undefined, 'Ring shows estimated input relative to the model window.') : threshold ? t('context.ringThreshold', undefined, 'Ring shows progress to the compaction trigger.') : t('context.ringUnavailable', undefined, 'Capacity and trigger unavailable.')}</UITypographyText>
        <UIButton onClick={() => { setSummaryOpen(false); if (onInspect) { onInspect(); } else { setOpen(true); } }}>{t('context.inspect', undefined, 'Inspect context')}</UIButton>
      </div>}>
      <UITooltip title={indicatorLabel} trigger={['hover', 'focus']} open={summaryOpen ? false : undefined}>
        <div className={styles.triggerWrap}>
          <UIButton size="small" variant="text" aria-label={inspectorLabel} aria-description={indicatorLabel}
            className={styles.triggerButton} />
          <div aria-hidden="true" className={styles.triggerOverlay}>
            {percent !== undefined ? <UIProgress type="circle" size={20} percent={percent} showInfo={false} strokeWidth={12}
              strokeColor={token.colorPrimary} trailColor={token.colorBorder} />
              : <UIIcon name="InfoCircleOutlined" className={styles.infoIcon} />}
          </div>
        </div>
      </UITooltip>
    </UIPopover>
    <UIModal open={open} title={inspectorLabel} onCancel={() => { setOpen(false); setUsageOpen(false); }}
      footer={null} width={620}>
      <div className={styles.modalBody}>
        {context.isLoading && <UISkeletonKeyValue rows={4} bordered={false} />}
        {contextUnavailable && <div className={styles.errorBlock}>
          <UITypographyText strong>{t('context.estimatedContextUnknown', undefined, 'Estimated context · unknown')}</UITypographyText>
          <UITypographyText type="secondary">{t('context.cachedInputUnknown', undefined, 'Cached input: unknown')}</UITypographyText>
          <UIButton onClick={() => void context.refetch()}>{t('context.retry', undefined, 'Retry context')}</UIButton>
        </div>}
        {report && <>
          {summary}
          <ContextBreakdown sources={report.sources} total={report.totalTokens} />
          <section className={styles.section} style={{ borderTop: `1px solid ${token.colorBorderSecondary}` }}>
            <UITypographyText type="secondary">{cacheLabel}</UITypographyText>
            <UIButton variant="text" size="small" aria-expanded={cacheOpen} onClick={() => setCacheOpen(!cacheOpen)}>{t('context.cacheDetails', undefined, 'Cache details')}</UIButton>
            {cacheOpen && <div><UITypographyText type="secondary">
              {report.cache.status === 'reported' && typeof report.cache.inputTokens === 'number'
                ? t('context.providerReportedInput', { tokens: tokenText(report.cache.inputTokens) }, `Provider-reported input · ${tokenText(report.cache.inputTokens)}. Cached input remains part of input.`)
                : t('context.providerCacheUnavailable', undefined, 'Provider cache statistics unavailable.')}
            </UITypographyText></div>}
          </section>
          <ContextTimeline timeline={report.timeline} />
        </>}
        {supportsCompaction ? <>
        {settingsUnavailable && <UIButton onClick={() => void settings.refetch()}>{t('context.retrySettings', undefined, 'Retry compaction settings')}</UIButton>}
        {settingsValue && <section className={styles.settingsSection} style={{ borderTop: `1px solid ${token.colorBorderSecondary}` }}>
          <div className={styles.switchRow}>
            <UITypographyText strong>{t('context.autoCompaction', undefined, 'Automatic compaction')}</UITypographyText>
            <UISwitch checked={settingsValue.autoCompaction} disabled={save.isLoading}
              onChange={autoCompaction => void updateSettings({ ...settingsValue, autoCompaction })} />
          </div>
          <label className={styles.thresholdLabel}>
            <UITypographyText>{t('context.compactionThreshold', undefined, 'Compaction threshold')}</UITypographyText>
            <UIInput aria-label={t('context.compactionThreshold', undefined, 'Compaction threshold')} type="number" min={1000} max={1000000} value={thresholdText}
              className={styles.thresholdInput} onChange={setThresholdText} onBlur={() => {
              const threshold = Number(thresholdText);
              if (Number.isSafeInteger(threshold) && threshold >= 1000 && threshold <= 1000000) {
                if (threshold !== settingsValue.threshold) { void updateSettings({ ...settingsValue, threshold }); }
              } else {
                setThresholdText(String(settingsValue.threshold));
                messageApi.error(t('context.thresholdRangeError', undefined, 'Threshold must be between 1,000 and 1,000,000 tokens'));
              }
            }} />
          </label>
        </section>}
        <UIInput aria-label={t('context.compactionInstructions', undefined, 'Compaction instructions')} placeholder={t('context.compactionInstructions', undefined, 'Compaction instructions')} value={instructions} onChange={setInstructions} />
        <UIButton disabled={propose.isLoading || compactionDisabled} onClick={() => void request()}>{t('context.proposeCompaction', undefined, 'Propose compaction')}</UIButton>
        {proposal && <section className={styles.proposalSection}>
          <UITypographyText className={styles.proposalSummary}>{proposal.summary}</UITypographyText>
          <UITypographyText type="secondary">{t('context.estimatedTokensDelta', { before: format(proposal.beforeTokens), after: format(proposal.afterTokens) }, `Estimated tokens · ${format(proposal.beforeTokens)} → ${format(proposal.afterTokens)}`)}</UITypographyText>
          <div className={styles.proposalActions}>
            <UIButton onClick={() => void decide(false)} disabled={apply.isLoading}>{t('context.declineCompaction', undefined, 'Decline compaction')}</UIButton>
            <UIButton variant="primary" onClick={() => void decide(true)} disabled={apply.isLoading || compactionDisabled}>{t('context.applyCompaction', undefined, 'Apply compaction')}</UIButton>
          </div>
        </section>}
        </> : (
          <UITypographyText type="secondary">
            {t('context.managedByRunner', { runner: runnerLabel ?? 'CLI' }, `Context compaction is managed by ${runnerLabel ?? 'CLI'}.`)}
          </UITypographyText>
        )}
        <UIButton variant="text" aria-expanded={usageOpen} onClick={() => setUsageOpen(value => !value)}>{t('context.runUsage', undefined, 'Run usage')}</UIButton>
        {usage.isLoading && usageOpen && <UISkeletonText width={['75%', '55%']} height="13px" gap={6} />}
        {usage.isError && usageOpen && <UIButton onClick={() => void usage.refetch()}>{t('context.retryUsage', undefined, 'Retry usage')}</UIButton>}
        {usageOpen && usage.data?.categories && usage.data.totals && <div>
          {Object.entries(labels).map(([key, label]) => {
            const item = usage.data!.categories[key as keyof typeof labels];
            const input = usageFormat(item?.inputTokens ?? null);
            const output = usageFormat(item?.outputTokens ?? null);
            const cost = item?.costUsd == null ? unknown : t('common.costUsd', { value: format(item.costUsd) }, `${format(item.costUsd)} USD`);
            return item && <p key={key}>{t('context.usageRow', { label, input, output, cost }, `${label} · ${input} input · ${output} output · ${cost}`)}</p>;
          })}
          <p>{t('context.usageTotal', {
            input: usageFormat(usage.data.totals.inputTokens),
            output: usageFormat(usage.data.totals.outputTokens),
            cost: usage.data.totals.costUsd == null ? unknown : t('common.costUsd', { value: format(usage.data.totals.costUsd) }, `${format(usage.data.totals.costUsd)} USD`),
          }, `Total · ${usageFormat(usage.data.totals.inputTokens)} input · ${usageFormat(usage.data.totals.outputTokens)} output · ${usageFormat(usage.data.totals.costUsd, ' USD')}`)}</p>
        </div>}
      </div>
    </UIModal>
  </>;
}

export function BranchTurn({ sessionId, turnId, onBranch }: { sessionId: string; turnId: string; onBranch: (id: string) => void }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const branch = useMutateData<{ turnId: string }, { session: { id: string } }>(
    `/v1/plugins/agents/sessions/${sessionId}/branch`, 'POST');
  const [messageApi, holder] = useUIMessage();
  const label = t('context.branchFromTurn', undefined, 'Branch from turn');
  return <>{holder}<UITooltip title={label} trigger={['hover', 'focus']}><UIButton size="small" variant="text" icon={<UIIcon name="BranchesOutlined" />} aria-label={label} disabled={branch.isLoading} onClick={async () => {
    try { const result = await branch.mutateAsync({ turnId }); onBranch(result.session.id); }
    catch (error) { messageApi.error(error instanceof Error ? error.message : t('context.branchError', undefined, 'Could not branch conversation')); }
  }} /></UITooltip></>;
}
