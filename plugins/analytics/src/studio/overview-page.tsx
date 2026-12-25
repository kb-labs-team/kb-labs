import { useState } from 'react';
import { UIButton, UICard, UICol, UIPage, UIPageHeader, UIRow, UISelect, UISkeleton, UIStack, UIStatistic, UITable, UIText, UIAlert, useData, useNavigation, usePluginI18n } from '@kb-labs/sdk/studio';
import type { Overview } from './types.js';

function usd(value: number | null, locale: string) {
  return value === null ? '—' : value.toLocaleString(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
}

function fmtInt(value: number, locale: string) {
  return value.toLocaleString(locale);
}

function fmtDelta(current: number, previous: number, locale: string, newLabel: string) {
  if (previous === 0) { return newLabel; }
  const diff = current - previous;
  const sign = diff > 0 ? '+' : diff < 0 ? '−' : '';
  return `${sign}${Math.abs(diff).toLocaleString(locale)}`;
}

export default function OverviewPage() {
  const { t, locale } = usePluginI18n('@kb-labs/analytics');
  const [days, setDays] = useState<7 | 14 | 30>(7);
  const { data, isLoading, error, refetch } = useData<Overview>('/v1/plugins/analytics/overview', {
    params: { days },
    retry: false,
  });
  const { navigate } = useNavigation();
  const previous = new Map((data?.eventTrends?.previous ?? []).map(row => [row.type, row.count]));
  const current = new Map((data?.eventTrends?.current ?? []).map(row => [row.type, row.count]));
  const types = [...new Set([...current.keys(), ...previous.keys()])].sort()
    .map(type => ({ type, count: current.get(type) ?? 0, previous: previous.get(type) ?? 0 }));
  const trendNewLabel = t('overview.trendNew', undefined, 'New');
  const periodSubtitle = t('overview.lastDaysUtc', { days }, 'Last {days} days · UTC');
  const trendsSubtitle = t(
    'overview.eventTypeTrendsSubtitleDynamic',
    { days },
    'Last {days} days compared with the previous {days} days · UTC',
  );
  return (
    <UIPage>
      <UIPageHeader
        title={t('overview.title', undefined, 'Analytics Overview')}
        description={t('overview.descriptionDynamic', { days }, 'Product events, model usage, and {days}-day trends')}
        actions={
          <UISelect
            aria-label={t('usage.dateRange.aria', undefined, 'Date range')}
            value={days}
            options={[
              { label: t('usage.dateRange.last7', undefined, 'Last 7 days'), value: 7 },
              { label: t('usage.dateRange.last14', undefined, 'Last 14 days'), value: 14 },
              { label: t('usage.dateRange.last30', undefined, 'Last 30 days'), value: 30 },
            ]}
            onChange={(value) => {
              const next = Number(value);
              setDays(next === 14 || next === 30 ? next : 7);
            }}
          />
        }
      />
      {isLoading ? <UISkeleton active lines={5} /> : error || !data ? (
        <UIAlert variant="error" message={error && !error.message.includes('KB_') ? t('overview.sourceUnavailable', undefined, 'Analytics source unavailable') : error?.message ?? t('overview.dataUnavailable', undefined, 'Analytics data unavailable')}
          description={error && !error.message.includes('KB_') ? <>
            <div>{t('overview.sourceRestHint', undefined, 'Source: REST API analytics endpoint.')}</div>
            <div>{t('overview.diagnosePrefix', undefined, 'Run')} <code>{'kb-create doctor --platform-root <platform-root>'}</code> {t('overview.diagnoseSuffix', undefined, 'to diagnose the service.')}</div>
          </> : undefined}
          action={<UIButton onClick={() => void refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} />
      ) : <UIStack spacing={6} align="stretch">
        {data.stats.persistence.kind === 'ephemeral' && <UIAlert variant="info"
          message={data.stats.persistence.notice.message} description={data.stats.persistence.notice.hint} />}
        <UICard title={t('overview.productEvents', undefined, 'Product events')} extra={<UIButton variant="link" onClick={() => navigate('/p/analytics/events')}>{t('overview.viewEvents', undefined, 'View events')}</UIButton>}>
          <UIRow gutter={[16, 16]}>
            <UICol xs={12} md={6}><UIStatistic title={t('overview.totalEvents', undefined, 'Total Events')} value={fmtInt(data.stats.totalEvents, locale)} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title={t('overview.eventTypes', undefined, 'Event Types')} value={fmtInt(Object.keys(data.stats.byType).length, locale)} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title={t('overview.sources', undefined, 'Sources')} value={fmtInt(Object.keys(data.stats.bySource).length, locale)} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title={t('overview.actors', undefined, 'Actors')} value={fmtInt(Object.keys(data.stats.byActor).length, locale)} /></UICol>
          </UIRow>
        </UICard>
        <UIRow gutter={[16, 16]}>
          {([
            { key: 'llm', title: t('overview.llmUsage', undefined, 'LLM Usage'), usage: data.llm, path: '/p/analytics/llm' },
            { key: 'embeddings', title: t('overview.embeddings', undefined, 'Embeddings'), usage: data.embeddings, path: '/p/analytics/embeddings' },
          ]).map(({ key, title, usage, path }) => <UICol key={key} xs={24} md={12}>
            <UICard title={title} subtitle={periodSubtitle}
              extra={<UIButton variant="link" onClick={() => navigate(path)}>{t('overview.viewUsage', undefined, 'View usage')}</UIButton>}>
              {usage.calls === 0 ? <UIText color="secondary">{t('overview.noModelUsage', undefined, 'No model usage recorded')}</UIText> :
                <UIRow gutter={[12, 12]}>
                  <UICol xs={12} sm={8}><UIStatistic title={t('overview.requests', undefined, 'Requests')} value={fmtInt(usage.calls, locale)} /></UICol>
                  <UICol xs={12} sm={8}><UIStatistic title={t('overview.tokens', undefined, 'Tokens')} value={fmtInt(usage.tokens, locale)} /></UICol>
                  <UICol xs={24} sm={8}><UIStatistic title={t('overview.estimatedSpend', undefined, 'Estimated spend')} value={usd(usage.usd, locale)} /></UICol>
                </UIRow>}
            </UICard>
          </UICol>)}
        </UIRow>
        {data.eventTrends && <UICard
          title={t('overview.eventTypeTrends', undefined, 'Event type trends')}
          subtitle={trendsSubtitle}
          style={{ minWidth: 0, maxWidth: '100%', overflow: 'hidden' }}
        >
          <UITable<(typeof types)[number]>
            ariaLabel={t('overview.eventTypeTrends', undefined, 'Event type trends')}
            dataSource={types}
            rowKey="type"
            pagination={false}
            tableLayout="fixed"
            mobileBreakpoint={768}
            scroll={{ x: 'max-content' }}
            mobileCardRender={(row) => (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5, overflowWrap: 'anywhere' }}>{row.type}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  <span>{t('overview.mobile.current', undefined, 'Current:')} <strong style={{ color: 'var(--text-primary)' }}>{fmtInt(row.count, locale)}</strong></span>
                  <span>{t('overview.mobile.previous', { value: fmtInt(row.previous, locale) }, 'Previous: {value}')}</span>
                  <span>{t('overview.mobile.change', { value: fmtDelta(row.count, row.previous, locale, trendNewLabel) }, 'Change: {value}')}</span>
                </div>
              </div>
            )}
            columns={[
              {
                key: 'type',
                title: t('overview.col.eventType', undefined, 'Event type'),
                dataIndex: 'type',
                ellipsis: true,
                render: (value: unknown) => (
                  <span style={{ overflowWrap: 'anywhere' }}>{String(value)}</span>
                ),
              },
              {
                key: 'count',
                title: t('overview.col.current', undefined, 'Current'),
                dataIndex: 'count',
                width: 96,
                align: 'right',
                render: (value: unknown) => (
                  <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtInt(Number(value ?? 0), locale)}</span>
                ),
              },
              {
                key: 'previous',
                title: t('overview.col.previous', undefined, 'Previous'),
                dataIndex: 'previous',
                width: 96,
                align: 'right',
                render: (value: unknown) => (
                  <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtInt(Number(value ?? 0), locale)}</span>
                ),
              },
              {
                key: 'change',
                title: t('overview.col.change', undefined, 'Change'),
                width: 100,
                align: 'right',
                render: (_, row) => (
                  <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtDelta(row.count, row.previous, locale, trendNewLabel)}</span>
                ),
              },
            ]}
          />
        </UICard>}
      </UIStack>}
    </UIPage>
  );
}
