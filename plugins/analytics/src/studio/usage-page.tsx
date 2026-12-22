import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { UIAlert, UIButton, UICard, UICol, UIColumnChart, UIInput, UIPage, UIPageHeader, UIRow, UISelect, UIFlex, UISkeleton, UIStack, UIStatistic, UITable, UIText, UITitle, useData } from '@kb-labs/sdk/studio';
import type { LlmReport } from '../report.js';

function usd(value: number | null) {
  if (value === null) { return '—'; }
  if (value > 0 && value < 0.000001) { return '<$0.000001'; }
  return value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
}
function change(value: number | null) {
  return value === null ? '—' : (value > 0 ? '+' : value < 0 ? '−' : '') + usd(Math.abs(value));
}
function shortDate(date: string) {
  return new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function Trend({ daily, to }: Pick<LlmReport, 'daily' | 'to'>) {
  const spend = daily.some(day => day.priced > 0);
  const metric = spend ? 'USD' : 'Calls';
  const points = daily.map(day => ({
    date: shortDate(day.date),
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
    {to === new Date().toISOString().slice(0, 10) && <UIText size="xs" color="secondary">Today is still in progress · UTC</UIText>}
  </UIStack>;
}

export function UsagePage({ resource }: { resource: 'llm' | 'embeddings' }) {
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
  const title = resource === 'llm' ? 'AI spend' : 'Embeddings';
  return <UIPage>
    <UIPageHeader title={title} description={resource === 'llm' ? 'LLM usage, token volume, and estimated cost' : 'Embedding requests, tokens, and estimated cost'} actions={<UISelect aria-label="Date range" value={period}
      options={[{ label: 'Last 7 days', value: 7 }, { label: 'Last 14 days', value: 14 },
        { label: 'Last 30 days', value: 30 }, { label: 'Custom range', value: 'custom' }]}
      onChange={value => { setPeriod(value === 'custom' ? value : Number(value)); setModel(''); }} />} />
    <UIStack spacing={6} align="stretch">
      {period === 'custom' && <UIFlex direction="row" gap={2} wrap="wrap" align="center">
        <UIInput aria-label="Start date" type="date" value={start} onChange={setStart} />
        <UIInput aria-label="End date" type="date" value={end} onChange={setEnd} />
        {!valid && <UIText color="secondary">Choose a UTC range of 1 to 31 days.</UIText>}
      </UIFlex>}
      {resource === 'llm' && <form onSubmit={event => {
        event.preventDefault();
        const next = new URLSearchParams(searchParams);
        if (runInput.trim()) { next.set('runId', runInput.trim()); } else { next.delete('runId'); }
        setModel('');
        setSearchParams(next, { replace: true });
      }} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <UIInput aria-label="Run ID" placeholder="Run ID" value={runInput} onChange={setRunInput} style={{ flex: '1 1 180px', minWidth: 0 }} />
        <UIButton htmlType="submit">Filter run</UIButton>
        {runId && <UIButton onClick={() => {
          const next = new URLSearchParams(searchParams);
          next.delete('runId'); setRunInput(''); setSearchParams(next, { replace: true });
        }}>Clear run filter</UIButton>}
      </form>}
      <UIFlex direction="row" gap={2} wrap="wrap" align="center">
        <UISelect aria-label="Model" disabled={!!runId} placeholder="All models" allowClear showSearch value={model || undefined}
          options={(all.data?.models ?? []).map(row => ({ label: row.model, value: row.model }))}
          onChange={value => setModel(typeof value === 'string' ? value : '')} />
        {model && <UIButton aria-label="Clear model filter" onClick={() => setModel('')}>Clear model filter</UIButton>}
      </UIFlex>
      {!valid ? null : result.isLoading ? <UISkeleton active lines={5} /> : result.error || !data || !current ?
        <UIAlert variant="error" message={result.error?.message ?? 'Usage data unavailable'}
          action={<UIButton onClick={() => void result.refetch()}>Retry</UIButton>} /> : <>
        <UICard title="Usage summary" subtitle={`${shortDate(data.from)} – ${shortDate(data.to)} · UTC`}>
          <UIStack spacing={4} align="stretch">
            <UIRow gutter={[24, 16]}>
              <UICol xs={24} md={12}>
                <UIStatistic title={`Estimated ${resource === 'llm' ? 'LLM' : 'embeddings'} spend`}
                  value={usd(current.usd)} />
                {data.changeUsd !== null && <UIText size="xs" color="secondary">{change(data.changeUsd)} vs previous {data.days} days</UIText>}
              </UICol>
              <UICol xs={12} md={6}>
                <UIStatistic title="Completed calls" value={current.calls} />
                <UIText size="xs" color="secondary">{current.priced} of {current.calls} calls priced</UIText>
              </UICol>
              <UICol xs={12} md={6}><UIStatistic title="Recorded tokens" value={current.tokens} /></UICol>
            </UIRow>
            {current.calls === 0 ? <UIText color="secondary">No completed calls in this period.</UIText> :
              current.calls > current.priced && <UIText color="secondary" size="sm">
                {current.priced ? 'Spend covers priced calls only.' : 'Spend is unavailable because no calls have recorded pricing.'}
              </UIText>}
            {current.calls > 0 && <UIStack spacing={2} align="stretch">
              <UITitle level={4}>Daily Usage Trend</UITitle>
              <Trend daily={data.daily} to={data.to} />
            </UIStack>}
          </UIStack>
        </UICard>
        {runId && <UICard title="Usage by category" subtitle={`Run ${runId}`}>
          <UIStack spacing={2} align="stretch">
            {(['main', 'child', 'safety', 'compaction', 'unknown'] as const).map(category => {
              const row = data.categories.find(item => item.category === category);
              const label = { main: 'Main execution', child: 'Child tasks', safety: 'Safety checks', compaction: 'Compaction', unknown: 'Unattributed' }[category];
              return <div key={category}><strong>{label}</strong> · {row
                ? `${row.calls} calls · ${row.tokens === null ? 'Unknown' : row.tokens} recorded tokens · ${usd(row.usd)}${row.priced < row.calls ? ' (partial or unknown pricing)' : ''}`
                : 'No recorded calls'}</div>;
            })}
          </UIStack>
        </UICard>}
        {data.models.length > 0 && <UICard title="Spend by model" subtitle="Usage by Model">
          <UITable<LlmReport['models'][number]>
            ariaLabel="Spend by model"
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
                  <span>{row.current.priced} / {row.current.calls} priced</span>
                  <span>{row.current.tokens.toLocaleString()} tok</span>
                  <strong style={{ color: 'var(--text-primary)' }}>{usd(row.current.usd)}</strong>
                  <span>{change(row.changeUsd)}</span>
                </div>
              </div>
            )}
            columns={[
              { key: 'model', title: 'Model', render: (_, row) =>
                <UIButton variant="link" onClick={() => setModel(row.model)}>{row.model}</UIButton> },
              { key: 'coverage', title: 'Priced / calls', align: 'right', render: (_, row) => `${row.current.priced} / ${row.current.calls}` },
              { key: 'tokens', title: 'Tokens', align: 'right', render: (_, row) => row.current.tokens.toLocaleString() },
              { key: 'spend', title: 'Spend', align: 'right', render: (_, row) => usd(row.current.usd) },
              { key: 'change', title: 'Change', align: 'right', render: (_, row) => change(row.changeUsd) },
            ]}
          />
        </UICard>}
      </>}
    </UIStack>
  </UIPage>;
}
