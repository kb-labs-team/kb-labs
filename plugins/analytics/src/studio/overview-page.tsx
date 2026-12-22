import { UIButton, UICard, UICol, UIPage, UIPageHeader, UIRow, UISkeleton, UIStack, UIStatistic, UITable, UIText, UIAlert, useData, useNavigation } from '@kb-labs/sdk/studio';
import type { Overview } from './types.js';

function usd(value: number | null) {
  return value === null ? '—' : value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
}

export default function OverviewPage() {
  const { data, isLoading, error, refetch } = useData<Overview>('/v1/plugins/analytics/overview', { retry: false });
  const { navigate } = useNavigation();
  const previous = new Map((data?.eventTrends?.previous ?? []).map(row => [row.type, row.count]));
  const current = new Map((data?.eventTrends?.current ?? []).map(row => [row.type, row.count]));
  const types = [...new Set([...current.keys(), ...previous.keys()])].sort()
    .map(type => ({ type, count: current.get(type) ?? 0, previous: previous.get(type) ?? 0 }));
  return (
    <UIPage>
      <UIPageHeader
        title="Analytics Overview"
        description="Product events, model usage, and 7-day trends"
      />
      {isLoading ? <UISkeleton active lines={5} /> : error || !data ? (
        <UIAlert variant="error" message={error && !error.message.includes('KB_') ? 'Analytics source unavailable' : error?.message ?? 'Analytics data unavailable'}
          description={error && !error.message.includes('KB_') ? <>
            <div>Source: REST API analytics endpoint.</div>
            <div>Run <code>{'kb-create doctor --platform-root <platform-root>'}</code> to diagnose the service.</div>
          </> : undefined}
          action={<UIButton onClick={() => void refetch()}>Retry</UIButton>} />
      ) : <UIStack spacing={6} align="stretch">
        {data.stats.persistence.kind === 'ephemeral' && <UIAlert variant="info"
          message={data.stats.persistence.notice.message} description={data.stats.persistence.notice.hint} />}
        <UICard title="Product events" extra={<UIButton variant="link" onClick={() => navigate('/p/analytics/events')}>View events</UIButton>}>
          <UIRow gutter={[24, 16]}>
            <UICol xs={12} md={6}><UIStatistic title="Total Events" value={data.stats.totalEvents} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title="Event Types" value={Object.keys(data.stats.byType).length} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title="Sources" value={Object.keys(data.stats.bySource).length} /></UICol>
            <UICol xs={12} md={6}><UIStatistic title="Actors" value={Object.keys(data.stats.byActor).length} /></UICol>
          </UIRow>
        </UICard>
        <UIRow gutter={[16, 16]}>
          {([
            { title: 'LLM Usage', usage: data.llm, path: '/p/analytics/llm' },
            { title: 'Embeddings', usage: data.embeddings, path: '/p/analytics/embeddings' },
          ]).map(({ title, usage, path }) => <UICol key={title} xs={24} md={12}>
            <UICard title={title} subtitle="Last 7 days · UTC"
              extra={<UIButton variant="link" onClick={() => navigate(path)}>View usage</UIButton>}>
              {usage.calls === 0 ? <UIText color="secondary">No model usage recorded</UIText> :
                <UIRow gutter={[12, 12]}>
                  <UICol xs={12} sm={8}><UIStatistic title="Requests" value={usage.calls} /></UICol>
                  <UICol xs={12} sm={8}><UIStatistic title="Tokens" value={usage.tokens} /></UICol>
                  <UICol xs={24} sm={8}><UIStatistic title="Estimated spend" value={usd(usage.usd)} /></UICol>
                </UIRow>}
            </UICard>
          </UICol>)}
        </UIRow>
        {data.eventTrends && <UICard title="Event type trends" subtitle="Last 7 days compared with the previous 7 days · UTC">
          <UITable<(typeof types)[number]>
            ariaLabel="Event type trends"
            dataSource={types}
            rowKey="type"
            pagination={false}
            mobileCardRender={(row) => (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5, overflowWrap: 'anywhere' }}>{row.type}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  <span>Current: <strong style={{ color: 'var(--text-primary)' }}>{row.count.toLocaleString()}</strong></span>
                  <span>Previous: {row.previous.toLocaleString()}</span>
                  <span>Change: {row.previous === 0 ? 'New' : (row.count - row.previous).toLocaleString()}</span>
                </div>
              </div>
            )}
            columns={[
              { key: 'type', title: 'Event type', dataIndex: 'type' },
              { key: 'count', title: 'Current', dataIndex: 'count', align: 'right' },
              { key: 'previous', title: 'Previous', dataIndex: 'previous', align: 'right' },
              { key: 'change', title: 'Change', render: (_, row) => row.previous === 0 ? 'New' : row.count - row.previous },
            ]}
          />
        </UICard>}
      </UIStack>}
    </UIPage>
  );
}
