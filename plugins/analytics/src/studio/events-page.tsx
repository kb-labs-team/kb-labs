import { useState } from 'react';
import { UIAlert, UIButton, UICard, UIDescriptions, UIDescriptionsItem, UIDrawer, UIFilterBar, UIInput, UIPage, UIPageHeader, UISelect, UIFlex, UIStack, UITable, UIText, UIJsonViewer, UITitle, useData, usePluginI18n } from '@kb-labs/sdk/studio';
import type { AnalyticsEvent, EventsResponse } from '@kb-labs/sdk/adapters';
import type { Overview } from './types.js';

const pageSize = 50;
type EventSummary = Omit<AnalyticsEvent, 'payload'>;

function matchesActorFilter(row: EventSummary, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) { return true; }
  const candidates = [row.actor?.name, row.actor?.id, row.actor?.type];
  return candidates.some((value) => typeof value === 'string' && value.toLowerCase().includes(q));
}

export default function EventsPage() {
  const { t, locale } = usePluginI18n('@kb-labs/analytics');
  const [type, setType] = useState('');
  const [source, setSource] = useState('');
  const [actor, setActor] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<EventSummary | null>(null);
  const hasActorQuery = actor.trim().length > 0;
  const params = {
    limit: hasActorQuery ? 100 : pageSize,
    offset: hasActorQuery ? 0 : offset,
    ...(type ? { type } : {}),
    ...(source ? { source } : {}),
    ...(from ? { from: `${from}T00:00:00.000Z` } : {}),
    ...(to ? { to: `${to}T23:59:59.999Z` } : {}),
  };
  const events = useData<{ events: EventSummary[]; total: number; hasMore: boolean }>(
    '/v1/plugins/analytics/events', { params });
  const visibleEvents = hasActorQuery
    ? (events.data?.events ?? []).filter((row) => matchesActorFilter(row, actor))
    : (events.data?.events ?? []);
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
  const clearAll = () => { setType(''); setSource(''); setActor(''); setFrom(''); setTo(''); reset(); };
  const activeFilterCount = (type ? 1 : 0) + (source ? 1 : 0) + (from ? 1 : 0) + (to ? 1 : 0);
  return <UIPage>
    <UIPageHeader
      title={t('events.title', undefined, 'Event Log')}
      description={t('events.description', undefined, 'Recent product events and payload explorer')}
      actions={<UIButton onClick={() => void events.refetch()}>{t('common.refresh', undefined, 'Refresh')}</UIButton>}
    />
    <UIStack spacing={4} align="stretch">
      <UIFilterBar
        activeFilterCount={activeFilterCount}
        onReset={clearAll}
        search={
          <UIInput
            allowClear
            aria-label={t('events.filter.actorAria', undefined, 'Actor')}
            placeholder={t('events.filter.actorPlaceholder', undefined, 'Filter by actor name or ID')}
            value={actor}
            onChange={value => { setActor(value); reset(); }}
          />
        }
        primary={
          <>
            <UISelect aria-label={t('events.filter.typeAria', undefined, 'Event type')} placeholder={t('events.filter.typePlaceholder', undefined, 'All event types')} allowClear showSearch value={type || undefined}
              style={{ minWidth: 160, maxWidth: '100%' }}
              options={Object.keys(options.data?.stats.byType ?? {}).sort().map(value => ({ label: value, value }))}
              onChange={value => { setType(typeof value === 'string' ? value : ''); reset(); }} />
            <UISelect aria-label={t('events.filter.sourceAria', undefined, 'Source')} placeholder={t('events.filter.sourcePlaceholder', undefined, 'All sources')} allowClear showSearch value={source || undefined}
              style={{ minWidth: 140, maxWidth: '100%' }}
              options={Object.keys(options.data?.stats.bySource ?? {}).sort().map(value => ({ label: value, value }))}
              onChange={value => { setSource(typeof value === 'string' ? value : ''); reset(); }} />
          </>
        }
        secondary={
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <UIInput aria-label={t('events.filter.fromDateAria', undefined, 'From date')} type="date" value={from} onChange={value => { setFrom(value); reset(); }} style={{ width: 150, maxWidth: '100%' }} />
            <UIInput aria-label={t('events.filter.toDateAria', undefined, 'To date')} type="date" value={to} onChange={value => { setTo(value); reset(); }} style={{ width: 150, maxWidth: '100%' }} />
          </div>
        }
        actions={
          (activeFilterCount > 0 || hasActorQuery) ? (
            <UIButton variant="text" size="small" onClick={clearAll}>
              {t('events.filter.clear', undefined, 'Clear')}
            </UIButton>
          ) : undefined
        }
      />
      {options.error && <UIAlert variant="warning" message={options.error.message} />}
      {events.error ? <UIAlert variant="error" message={events.error.message}
        action={<UIButton onClick={() => void events.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} /> :
        <UICard title={t('events.cardTitle', undefined, 'Events')}>
          <UITable<EventSummary>
            ariaLabel={t('events.cardTitle', undefined, 'Events')}
            dataSource={visibleEvents}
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
                  {new Date(row.ts).toLocaleString(locale)}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 10px', fontSize: 12, color: 'var(--text-tertiary)' }}>
                  <span>{row.source.product}</span>
                  <span>· {row.actor?.name ?? row.actor?.id ?? row.actor?.type ?? '—'}</span>
                </div>
              </div>
            )}
            columns={[
              { key: 'type', title: t('events.col.type', undefined, 'Type'), render: (_, row) =>
                <UIButton variant="link" onClick={() => setSelected(row)}>{row.type}</UIButton> },
              { key: 'time', title: t('events.col.time', undefined, 'Time'), render: (_, row) => new Date(row.ts).toLocaleString(locale) },
              { key: 'source', title: t('events.col.source', undefined, 'Source'), render: (_, row) => row.source.product },
              { key: 'actor', title: t('events.col.actor', undefined, 'Actor'), render: (_, row) => row.actor?.name ?? row.actor?.id ?? row.actor?.type ?? '—' },
            ]}
          />
          <UIFlex direction="row" gap={2} align="center" wrap="wrap" style={{ marginTop: 12 }}>
            <UIButton disabled={hasActorQuery || !offset} onClick={() => setOffset(Math.max(0, offset - pageSize))}>{t('events.pagination.previous', undefined, 'Previous')}</UIButton>
            <UIText color="secondary">
              {hasActorQuery
                ? t('events.pagination.total', { count: visibleEvents.length }, '{count, plural, =0 {0 events} one {# event} other {# events}}')
                : events.data?.total !== undefined
                  ? t('events.pagination.total', { count: events.data.total }, '{count, plural, =0 {0 events} one {# event} other {# events}}')
                  : t('events.pagination.totalUnknown', undefined, '— events')}
            </UIText>
            <UIButton disabled={hasActorQuery || !events.data?.hasMore} onClick={() => setOffset(offset + pageSize)}>{t('events.pagination.next', undefined, 'Next')}</UIButton>
          </UIFlex>
        </UICard>}
    </UIStack>
    <UIDrawer title={t('events.drawer.title', undefined, 'Event detail')} open={!!selected} onClose={() => setSelected(null)} width={520} mobileBottomSheet height="88dvh">
      {detail.isLoading ? <UIText>{t('events.drawer.loading', undefined, 'Loading event…')}</UIText> : detail.error ? <UIAlert variant="error" message={detail.error.message} /> :
        event ? <UIStack spacing={4} align="stretch">
          <UIDescriptions column={1} size="small" bordered wrapValues>
            <UIDescriptionsItem label={t('events.col.type', undefined, 'Type')}>{event.type}</UIDescriptionsItem>
            <UIDescriptionsItem label={t('events.col.time', undefined, 'Time')}>{event.ts}</UIDescriptionsItem>
            <UIDescriptionsItem label={t('events.col.source', undefined, 'Source')}>{event.source.product} v{event.source.version}</UIDescriptionsItem>
            <UIDescriptionsItem label={t('events.col.actor', undefined, 'Actor')}>{event.actor
              ? [event.actor.name ?? event.actor.type, event.actor.id].filter(Boolean).join(' · ') : '—'}</UIDescriptionsItem>
            <UIDescriptionsItem label={t('events.drawer.eventId', undefined, 'Event ID')}>{event.id}</UIDescriptionsItem>
            <UIDescriptionsItem label={t('events.drawer.runId', undefined, 'Run ID')}>{event.runId}</UIDescriptionsItem>
          </UIDescriptions>
          <UIStack spacing={2} align="stretch">
            <UITitle level={5}>{t('events.drawer.payload', undefined, 'Payload')}</UITitle>
            <UIJsonViewer data={event.payload ?? null} wrapLines />
          </UIStack>
          {event.ctx && <UIStack spacing={2} align="stretch">
            <UITitle level={5}>{t('events.drawer.context', undefined, 'Context')}</UITitle>
            <UIJsonViewer data={event.ctx} wrapLines />
          </UIStack>}
        </UIStack> : <UIText color="secondary">{t('events.drawer.unavailable', undefined, 'Event is no longer available.')}</UIText>}
    </UIDrawer>
  </UIPage>;
}
