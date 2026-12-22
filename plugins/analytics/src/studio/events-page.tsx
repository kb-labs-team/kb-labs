import { useState } from 'react';
import { UIAlert, UIButton, UICard, UIDescriptions, UIDescriptionsItem, UIDrawer, UIFilterBar, UIInput, UIPage, UIPageHeader, UISelect, UIFlex, UIStack, UITable, UIText, UIJsonViewer, UITitle, useData } from '@kb-labs/sdk/studio';
import type { AnalyticsEvent, EventsResponse } from '@kb-labs/sdk/adapters';
import type { Overview } from './types.js';

const pageSize = 50;
type EventSummary = Omit<AnalyticsEvent, 'payload'>;

export default function EventsPage() {
  const [type, setType] = useState('');
  const [source, setSource] = useState('');
  const [actor, setActor] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<EventSummary | null>(null);
  const params = {
    limit: pageSize, offset,
    ...(type ? { type } : {}), ...(source ? { source } : {}), ...(actor ? { actor } : {}),
    ...(from ? { from: `${from}T00:00:00.000Z` } : {}),
    ...(to ? { to: `${to}T23:59:59.999Z` } : {}),
  };
  const events = useData<{ events: EventSummary[]; total: number; hasMore: boolean }>(
    '/v1/plugins/analytics/events', { params });
  const options = useData<Overview>('/v1/plugins/analytics/overview');
  const detail = useData<EventsResponse>('/v1/plugins/analytics/events', {
    params: selected ? {
      detailId: selected.id, type: selected.type, source: selected.source.product,
      from: selected.ts, to: selected.ts, limit: 100, offset: 0,
    } : undefined,
    enabled: !!selected,
  });
  const event = detail.data?.events[0];
  const reset = () => { setOffset(0); setSelected(null); };
  return <UIPage>
    <UIPageHeader
      title="Event Log"
      description="Recent product events and payload explorer"
      actions={<UIButton onClick={() => void events.refetch()}>Refresh</UIButton>}
    />
    <UIStack spacing={4} align="stretch">
      <UIFilterBar
        activeFilterCount={(type ? 1 : 0) + (source ? 1 : 0) + (from ? 1 : 0) + (to ? 1 : 0)}
        onClear={() => { setType(''); setSource(''); setActor(''); setFrom(''); setTo(''); reset(); }}
        primary={
          <UIInput
            aria-label="Actor"
            placeholder="Filter by actor ID"
            value={actor}
            onChange={value => { setActor(value); reset(); }}
            style={{ flex: '1 1 180px', minWidth: 0 }}
          />
        }
        filters={
          <>
            <UISelect fullWidth wrapLabels aria-label="Event type" placeholder="All event types" allowClear showSearch value={type || undefined}
              options={Object.keys(options.data?.stats.byType ?? {}).sort().map(value => ({ label: value, value }))}
              onChange={value => { setType(typeof value === 'string' ? value : ''); reset(); }} />
            <UISelect fullWidth wrapLabels aria-label="Source" placeholder="All sources" allowClear showSearch value={source || undefined}
              options={Object.keys(options.data?.stats.bySource ?? {}).sort().map(value => ({ label: value, value }))}
              onChange={value => { setSource(typeof value === 'string' ? value : ''); reset(); }} />
            <UIInput aria-label="From date" type="date" value={from} onChange={value => { setFrom(value); reset(); }} />
            <UIInput aria-label="To date" type="date" value={to} onChange={value => { setTo(value); reset(); }} />
          </>
        }
      />
      {options.error && <UIAlert variant="warning" message={options.error.message} />}
      {events.error ? <UIAlert variant="error" message={events.error.message}
        action={<UIButton onClick={() => void events.refetch()}>Retry</UIButton>} /> :
        <UICard title="Events">
          <UITable<EventSummary>
            ariaLabel="Events"
            dataSource={events.data?.events ?? []}
            rowKey="id"
            loading={events.isLoading}
            pagination={false}
            scroll={{ x: 'max-content' }}
            mobileCardRender={(row) => (
              <div
                onClick={() => setSelected(row)}
                style={{ display: 'flex', flexDirection: 'column', gap: 4, cursor: 'pointer' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <UIButton variant="link" style={{ padding: 0, height: 'auto', fontWeight: 600 }} onClick={(e) => { e.stopPropagation(); setSelected(row); }}>
                    {row.type}
                  </UIButton>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  {new Date(row.ts).toLocaleString()}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 10px', fontSize: 12, color: 'var(--text-tertiary)' }}>
                  <span>{row.source.product}</span>
                  <span>· {row.actor?.name ?? row.actor?.id ?? row.actor?.type ?? '—'}</span>
                </div>
              </div>
            )}
            columns={[
              { key: 'type', title: 'Type', render: (_, row) =>
                <UIButton variant="link" onClick={() => setSelected(row)}>{row.type}</UIButton> },
              { key: 'time', title: 'Time', render: (_, row) => new Date(row.ts).toLocaleString() },
              { key: 'source', title: 'Source', render: (_, row) => row.source.product },
              { key: 'actor', title: 'Actor', render: (_, row) => row.actor?.name ?? row.actor?.id ?? row.actor?.type ?? '—' },
            ]}
          />
          <UIFlex direction="row" gap={2} align="center" wrap="wrap" style={{ marginTop: 12 }}>
            <UIButton disabled={!offset} onClick={() => setOffset(Math.max(0, offset - pageSize))}>Previous</UIButton>
            <UIText color="secondary">{events.data?.total.toLocaleString() ?? '—'} events</UIText>
            <UIButton disabled={!events.data?.hasMore} onClick={() => setOffset(offset + pageSize)}>Next</UIButton>
          </UIFlex>
        </UICard>}
    </UIStack>
    <UIDrawer title="Event detail" open={!!selected} onClose={() => setSelected(null)} width={520} mobileBottomSheet height="88dvh">
      {detail.isLoading ? <UIText>Loading event…</UIText> : detail.error ? <UIAlert variant="error" message={detail.error.message} /> :
        event ? <UIStack spacing={4} align="stretch">
          <UIDescriptions column={1} size="small" bordered wrapValues>
            <UIDescriptionsItem label="Type">{event.type}</UIDescriptionsItem>
            <UIDescriptionsItem label="Time">{event.ts}</UIDescriptionsItem>
            <UIDescriptionsItem label="Source">{event.source.product} v{event.source.version}</UIDescriptionsItem>
            <UIDescriptionsItem label="Actor">{event.actor
              ? [event.actor.name ?? event.actor.type, event.actor.id].filter(Boolean).join(' · ') : '—'}</UIDescriptionsItem>
            <UIDescriptionsItem label="Event ID">{event.id}</UIDescriptionsItem>
            <UIDescriptionsItem label="Run ID">{event.runId}</UIDescriptionsItem>
          </UIDescriptions>
          <UIStack spacing={2} align="stretch">
            <UITitle level={5}>Payload</UITitle>
            <UIJsonViewer data={event.payload ?? null} wrapLines />
          </UIStack>
          {event.ctx && <UIStack spacing={2} align="stretch">
            <UITitle level={5}>Context</UITitle>
            <UIJsonViewer data={event.ctx} wrapLines />
          </UIStack>}
        </UIStack> : <UIText color="secondary">Event is no longer available.</UIText>}
    </UIDrawer>
  </UIPage>;
}
