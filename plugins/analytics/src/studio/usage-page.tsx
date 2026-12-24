import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { UIAlert, UIButton, UICard, UICol, UIColumnChart, UIInput, UIPage, UIPageHeader, UIRow, UISelect, UIFlex, UISkeleton, UIStack, UIStatistic, UITable, UIText, UITitle, useData, usePluginI18n } from '@kb-labs/sdk/studio';
import type { LlmReport } from '../report.js';

function usd(value: number | null, locale: string) {
  if (value === null) { return '—'; }
  if (value > 0 && value < 0.000001) { return '<$0.000001'; }
  return value.toLocaleString(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
}
function change(value: number | null, locale: string) {
  return value === null ? '—' : (value > 0 ? '+' : value < 0 ? '−' : '') + usd(Math.abs(value), locale);
}
function shortDate(date: string, locale: string) {
  return new Date(date).toLocaleDateString(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function Trend({ daily, to }: Pick<LlmReport, 'daily' | 'to'>) {
  const { t, locale } = usePluginI18n('@kb-labs/analytics');
  const spend = daily.some(day => day.priced > 0);
  const metric = spend ? t('usage.metric.usd', undefined, 'USD') : t('usage.metric.calls', undefined, 'Calls');
  const points = daily.map(day => ({
    date: shortDate(day.date, locale),
    [metric]: spend ? day.usd : day.calls,
  }));
  const tickStep = points.length > 7 ? Math.ceil(points.length / 6) : 1;
  const visibleTicks = new Set(
    points
      .filter((_, index) => index === 0 || index === points.length - 1 || index % tickStep === 0)
      .map(point => point.date),
  );
  return <UIStack as="figure" spacing={2}>
    <UIColumnChart
      data={points}
      xField="date"
      yField={metric}
      height={220}
      axis={points.length > 7 ? {
        x: {
          tick: false,
          labelAutoRotate: false,
          labelAutoHide: false,
          labelFormatter: (value: string) => (visibleTicks.has(value) ? value : ''),
        },
      } : undefined}
    />
    {to === new Date().toISOString().slice(0, 10) && <UIText size="xs" color="secondary">{t('usage.todayInProgress', undefined, 'Today is still in progress · UTC')}</UIText>}
  </UIStack>;
}

export function UsagePage({ resource }: { resource: 'llm' | 'embeddings' }) {
  const { t, locale } = usePluginI18n('@kb-labs/analytics');
  const [searchParams, setSearchParams] = useSearchParams();
  const runId = resource === 'llm' ? searchParams.get('runId') ?? '' : '';
  const [runInput, setRunInput] = useState(runId);
  const [period, setPeriod] = useState<number | 'custom'>(30);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [model, setModel] = useState('');
  const customDays = Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1;
  const valid = period !== 'custom' || (Number.isInteger(customDays) && customDays >= 1 && customDays <= 31);
  const days = period === 'custom' ? customDays : period;
  const params = { resource, days: valid ? days : 7, ...(runId ? { runId } : {}), ...(period === 'custom' && valid ? { endDate: end } : {}) };
  const all = useData<LlmReport>('/v1/plugins/analytics/report', { params, enabled: valid });
  const selected = useData<LlmReport>('/v1/plugins/analytics/report', {
    params: { ...params, ...(model ? { model } : {}) }, enabled: valid && !!model && !runId,
  });
  const result = model && !runId ? selected : all;
  const data = result.data;
  const current = data?.current;
  const title = resource === 'llm'
    ? t('usage.llm.title', undefined, 'AI spend')
    : t('usage.embeddings.title', undefined, 'Embeddings');
  return <UIPage>
    <UIPageHeader title={title} description={resource === 'llm'
      ? t('usage.llm.description', undefined, 'LLM usage, token volume, and estimated cost')
      : t('usage.embeddings.description', undefined, 'Embedding requests, tokens, and estimated cost')} actions={<UISelect aria-label={t('usage.dateRange.aria', undefined, 'Date range')} value={period}
      options={[
        { label: t('usage.dateRange.last7', undefined, 'Last 7 days'), value: 7 },
        { label: t('usage.dateRange.last14', undefined, 'Last 14 days'), value: 14 },
        { label: t('usage.dateRange.last30', undefined, 'Last 30 days'), value: 30 },
        { label: t('usage.dateRange.custom', undefined, 'Custom range'), value: 'custom' },
      ]}
      onChange={value => { setPeriod(value === 'custom' ? value : Number(value)); setModel(''); }} />} />
    <UIStack spacing={6} align="stretch">
      {period === 'custom' && <UIFlex direction="row" gap={2} wrap="wrap" align="center">
        <UIInput aria-label={t('usage.startDateAria', undefined, 'Start date')} type="date" value={start} onChange={setStart} />
        <UIInput aria-label={t('usage.endDateAria', undefined, 'End date')} type="date" value={end} onChange={setEnd} />
        {!valid && <UIText color="secondary">{t('usage.customRangeHint', undefined, 'Choose a UTC range of 1 to 31 days.')}</UIText>}
      </UIFlex>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        {resource === 'llm' && <form onSubmit={event => {
          event.preventDefault();
          const next = new URLSearchParams(searchParams);
          if (runInput.trim()) { next.set('runId', runInput.trim()); } else { next.delete('runId'); }
          setModel('');
          setSearchParams(next, { replace: true });
        }} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', flex: '1 1 260px', minWidth: 0 }}>
          <UIInput aria-label={t('usage.runIdAria', undefined, 'Run ID')} placeholder={t('usage.runIdPlaceholder', undefined, 'Run ID')} value={runInput} onChange={setRunInput} style={{ flex: '1 1 160px', minWidth: 0 }} />
          <UIButton htmlType="submit">{t('usage.filterRun', undefined, 'Filter run')}</UIButton>
          {runId && <UIButton onClick={() => {
            const next = new URLSearchParams(searchParams);
            next.delete('runId'); setRunInput(''); setSearchParams(next, { replace: true });
          }}>{t('usage.clearRunFilter', undefined, 'Clear run filter')}</UIButton>}
        </form>}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', flex: '0 1 auto', minWidth: 0 }}>
          <UISelect aria-label={t('usage.modelAria', undefined, 'Model')} disabled={!!runId} placeholder={t('usage.allModels', undefined, 'All models')} allowClear showSearch value={model || undefined}
            style={{ minWidth: 180, maxWidth: '100%' }}
            options={(all.data?.models ?? []).map(row => ({ label: row.model, value: row.model }))}
            onChange={value => setModel(typeof value === 'string' ? value : '')} />
          {model && <UIButton aria-label={t('usage.clearModelFilter', undefined, 'Clear model filter')} onClick={() => setModel('')}>{t('usage.clearModelFilter', undefined, 'Clear model filter')}</UIButton>}
        </div>
      </div>
      {!valid ? null : result.isLoading ? <UISkeleton active lines={5} /> : result.error || !data || !current ?
        <UIAlert variant="error" message={result.error?.message ?? t('usage.unavailable', undefined, 'Usage data unavailable')}
          action={<UIButton onClick={() => void result.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} /> : <>
        <UICard title={t('usage.summaryTitle', undefined, 'Usage summary')} subtitle={`${shortDate(data.from, locale)} – ${shortDate(data.to, locale)} · UTC`}>
          <UIStack spacing={4} align="stretch">
            <UIRow gutter={[24, 16]}>
              <UICol xs={24} md={12}>
                <UIStatistic title={resource === 'llm'
                  ? t('usage.llm.estimatedSpend', undefined, 'Estimated LLM spend')
                  : t('usage.embeddings.estimatedSpend', undefined, 'Estimated embeddings spend')}
                  value={usd(current.usd, locale)} />
                {data.changeUsd !== null && <UIText size="xs" color="secondary">{t('usage.vsPreviousDays', { delta: change(data.changeUsd, locale), days: data.days }, '{delta} vs previous {days, plural, one {# day} other {# days}}')}</UIText>}
              </UICol>
              <UICol xs={12} md={6}>
                <UIStatistic title={t('usage.completedCalls', undefined, 'Completed calls')} value={current.calls.toLocaleString(locale)} />
                <UIText size="xs" color="secondary">{t('usage.callsPriced', { priced: current.priced.toLocaleString(locale), calls: current.calls.toLocaleString(locale) }, '{priced} of {calls} calls priced')}</UIText>
              </UICol>
              <UICol xs={12} md={6}><UIStatistic title={t('usage.recordedTokens', undefined, 'Recorded tokens')} value={current.tokens.toLocaleString(locale)} /></UICol>
            </UIRow>
            {current.calls === 0 ? <UIText color="secondary">{t('usage.noCompletedCalls', undefined, 'No completed calls in this period.')}</UIText> :
              current.calls > current.priced && <UIText color="secondary" size="sm">
                {current.priced
                  ? t('usage.partialPricingNotice', undefined, 'Spend covers priced calls only.')
                  : t('usage.noPricingNotice', undefined, 'Spend is unavailable because no calls have recorded pricing.')}
              </UIText>}
            {current.calls > 0 && <UIStack spacing={2} align="stretch">
              <UITitle level={4}>{t('usage.dailyTrendTitle', undefined, 'Daily Usage Trend')}</UITitle>
              <Trend daily={data.daily} to={data.to} />
            </UIStack>}
          </UIStack>
        </UICard>
        {runId && <UICard title={t('usage.byCategoryTitle', undefined, 'Usage by category')} subtitle={t('usage.byCategorySubtitle', { runId }, 'Run {runId}')}>
          <UIStack spacing={2} align="stretch">
            {(['main', 'child', 'safety', 'compaction', 'unknown'] as const).map(category => {
              const row = data.categories.find(item => item.category === category);
              const label = {
                main: t('usage.category.main', undefined, 'Main execution'),
                child: t('usage.category.child', undefined, 'Child tasks'),
                safety: t('usage.category.safety', undefined, 'Safety checks'),
                compaction: t('usage.category.compaction', undefined, 'Compaction'),
                unknown: t('usage.category.unknown', undefined, 'Unattributed'),
              }[category];
              return <div key={category}><strong>{label}</strong> · {row
                ? `${t('usage.category.row', {
                    calls: row.calls,
                    tokens: row.tokens === null ? t('usage.category.unknownTokens', undefined, 'Unknown') : row.tokens,
                    usd: usd(row.usd, locale),
                  }, '{calls, plural, =0 {0 calls} one {# call} other {# calls}} · {tokens} recorded tokens · {usd}')}${row.priced < row.calls ? t('usage.category.partialPricing', undefined, ' (partial or unknown pricing)') : ''}`
                : t('usage.category.noCalls', undefined, 'No recorded calls')}</div>;
            })}
          </UIStack>
        </UICard>}
        {data.models.length > 0 && <UICard title={t('usage.byModelTitle', undefined, 'Spend by model')} subtitle={t('usage.byModelSubtitle', undefined, 'Usage by Model')}>
          <UITable<LlmReport['models'][number]>
            ariaLabel={t('usage.byModelTitle', undefined, 'Spend by model')}
            dataSource={data.models}
            rowKey="model"
            pagination={false}
            scroll={{ x: 'max-content' }}
            mobileCardRender={(row) => (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <UIButton variant="link" style={{ padding: 0, height: 'auto', alignSelf: 'flex-start', fontWeight: 600 }} onClick={() => setModel(row.model)}>
                  {row.model}
                </UIButton>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  <span>{t('usage.mobile.priced', { priced: row.current.priced, calls: row.current.calls }, '{priced} / {calls} priced')}</span>
                  <span>{t('usage.mobile.tokens', { tokens: row.current.tokens.toLocaleString(locale) }, '{tokens} tok')}</span>
                  <strong style={{ color: 'var(--text-primary)' }}>{usd(row.current.usd, locale)}</strong>
                  <span>{change(row.changeUsd, locale)}</span>
                </div>
              </div>
            )}
            columns={[
              { key: 'model', title: t('usage.col.model', undefined, 'Model'), render: (_, row) =>
                <UIButton variant="link" onClick={() => setModel(row.model)}>{row.model}</UIButton> },
              { key: 'coverage', title: t('usage.col.pricedCalls', undefined, 'Priced / calls'), align: 'right', render: (_, row) => `${row.current.priced} / ${row.current.calls}` },
              { key: 'tokens', title: t('usage.col.tokens', undefined, 'Tokens'), align: 'right', render: (_, row) => row.current.tokens.toLocaleString(locale) },
              { key: 'spend', title: t('usage.col.spend', undefined, 'Spend'), align: 'right', render: (_, row) => usd(row.current.usd, locale) },
              { key: 'change', title: t('usage.col.change', undefined, 'Change'), align: 'right', render: (_, row) => change(row.changeUsd, locale) },
            ]}
          />
        </UICard>}
      </>}
    </UIStack>
  </UIPage>;
}
