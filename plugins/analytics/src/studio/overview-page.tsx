import { UIButton, UICard, UICol, UIPage, UIPageHeader, UIRow, UISkeleton, UIStack, UIStatistic, UITable, UIText, UIAlert, useData, useNavigation, usePluginI18n } from '@kb-labs/sdk/studio';
import type { Overview } from './types.js';

function usd(value: number | null, locale: string) {
  return value === null ? '—' : value.toLocaleString(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
}

export default function OverviewPage() {
  const { t, locale } = usePluginI18n('@kb-labs/analytics');
  const { data, isLoading, error, refetch } = useData<Overview>('/v1/plugins/analytics/overview', { retry: false });
  const { navigate } = useNavigation();
  const previous = new Map((data?.eventTrends?.previous ?? []).map(row => [row.type, row.count]));
  const current = new Map((data?.eventTrends?.current ?? []).map(row => [row.type, row.count]));
  const types = [...new Set([...current.keys(), ...previous.keys()])].sort()
    .map(type => ({ type, count: current.get(type) ?? 0, previous: previous.get(type) ?? 0 }));
  return (
    <UIPage>
      <UIPageHeader
        title={t('overview.title', undefined, 'Analytics Overview')}
        description={t('overview.description', undefined, 'Product events, model usage, and 7-day trends')}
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
          <UIRow gutter={[24, 16]}>
            <UICol xs={12} md={6}><UIStatistic title={t('overview.totalEvents', undefined, 'Total Events')} value={data.stats.totalEvents} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title={t('overview.eventTypes', undefined, 'Event Types')} value={Object.keys(data.stats.byType).length} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title={t('overview.sources', undefined, 'Sources')} value={Object.keys(data.stats.bySource).length} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title={t('overview.actors', undefined, 'Actors')} value={Object.keys(data.stats.byActor).length} /></UICol>
          </UIRow>
        </UICard>
        <UIRow gutter={[16, 16]}>
          {([
            { key: 'llm', title: t('overview.llmUsage', undefined, 'LLM Usage'), usage: data.llm, path: '/p/analytics/llm' },
            { key: 'embeddings', title: t('overview.embeddings', undefined, 'Embeddings'), usage: data.embeddings, path: '/p/analytics/embeddings' },
          ]).map(({ key, title, usage, path }) => <UICol key={key} xs={24} md={12}>
            <UICard title={title} subtitle={t('overview.last7DaysUtc', undefined, 'Last 7 days · UTC')}
              extra={<UIButton variant="link" onClick={() => navigate(path)}>{t('overview.viewUsage', undefined, 'View usage')}</UIButton>}>
              {usage.calls === 0 ? <UIText color="secondary">{t('overview.noModelUsage', undefined, 'No model usage recorded')}</UIText> :
                <UIRow gutter={[12, 12]}>
                  <UICol xs={12} sm={8}><UIStatistic title={t('overview.requests', undefined, 'Requests')} value={usage.calls} /></UICol>
                  <UICol xs={12} sm={8}><UIStatistic title={t('overview.tokens', undefined, 'Tokens')} value={usage.tokens} /></UICol>
                  <UICol xs={24} sm={8}><UIStatistic title={t('overview.estimatedSpend', undefined, 'Estimated spend')} value={usd(usage.usd, locale)} /></UICol>
                </UIRow>}
            </UICard>
          </UICol>)}
        </UIRow>
        {data.eventTrends && <UICard title={t('overview.eventTypeTrends', undefined, 'Event type trends')} subtitle={t('overview.eventTypeTrendsSubtitle', undefined, 'Last 7 days compared with the previous 7 days · UTC')}>
          <UITable<(typeof types)[number]>
            ariaLabel={t('overview.eventTypeTrends', undefined, 'Event type trends')}
            dataSource={types}
            rowKey="type"
            pagination={false}
            mobileCardRender={(row) => (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5, overflowWrap: 'anywhere' }}>{row.type}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  <span>{t('overview.mobile.current', undefined, 'Current:')} <strong style={{ color: 'var(--text-primary)' }}>{row.count.toLocaleString(locale)}</strong></span>
                  <span>{t('overview.mobile.previous', { value: row.previous.toLocaleString(locale) }, 'Previous: {value}')}</span>
                  <span>{t('overview.mobile.change', { value: row.previous === 0 ? t('overview.trendNew', undefined, 'New') : (row.count - row.previous).toLocaleString(locale) }, 'Change: {value}')}</span>
                </div>
              </div>
            )}
            columns={[
              { key: 'type', title: t('overview.col.eventType', undefined, 'Event type'), dataIndex: 'type' },
              { key: 'count', title: t('overview.col.current', undefined, 'Current'), dataIndex: 'count', align: 'right' },
              { key: 'previous', title: t('overview.col.previous', undefined, 'Previous'), dataIndex: 'previous', align: 'right' },
              { key: 'change', title: t('overview.col.change', undefined, 'Change'), render: (_, row) => row.previous === 0 ? t('overview.trendNew', undefined, 'New') : row.count - row.previous },
            ]}
          />
        </UICard>}
      </UIStack>}
    </UIPage>
  );
}
