import { createErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import type { DailyStats } from '@kb-labs/sdk/adapters';
import { parseLlmReportInput, type LlmReportInput } from './contracts.js';

const dayMs = 86_400_000;
const dateKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const empty = () => ({ calls: 0, priced: 0, tokens: 0, usd: null as number | null });
type Totals = ReturnType<typeof empty>;

function windowFor(input: LlmReportInput) {
  const { days = 7, endDate = dateKey(Date.now()), model } = parseLlmReportInput(input);
  const end = Date.parse(endDate + 'T00:00:00.000Z') + dayMs;
  const start = end - days * dayMs;
  return { start, end, prior: start - days * dayMs, days, model };
}

function add(target: Totals, row: DailyStats) {
  target.calls += row.count;
  target.tokens += row.metrics?.totalTokens ?? 0;
  const priced = row.metrics?.pricedCount;
  const amount = row.metrics?.pricedCostUsd;
  if (priced && Number.isInteger(priced) && priced > 0 && priced <= row.count &&
      amount !== undefined && Number.isFinite(amount) && amount >= 0) {
    target.priced += priced;
    target.usd = (target.usd ?? 0) + amount;
  }
}

function delta(current: Totals, previous: Totals) {
  if (current.calls !== current.priced || previous.calls !== previous.priced ||
      !(current.calls || previous.calls)) { return null; }
  return (current.usd ?? 0) - (previous.usd ?? 0);
}

export function buildReport(rows: DailyStats[], input: LlmReportInput, categoryRows: DailyStats[] = []) {
  const { start, end, prior, days, model } = windowFor(input);
  const current = empty();
  const previous = empty();
  const daily = Array.from({ length: days }, (_, i) => ({ date: dateKey(start + i * dayMs), ...empty() }));
  const byModel = new Map<string, { current: Totals; previous: Totals }>();
  for (const row of rows) {
    const name = row.breakdown || 'Unknown model';
    if (model && model !== name) { continue; }
    const timestamp = Date.parse(row.date);
    if (!Number.isFinite(timestamp) || timestamp < prior || timestamp >= end) { continue; }
    const entry = byModel.get(name) ?? { current: empty(), previous: empty() };
    byModel.set(name, entry);
    if (timestamp >= start) {
      add(current, row);
      add(entry.current, row);
      add(daily[Math.floor((timestamp - start) / dayMs)]!, row);
    } else {
      add(previous, row);
      add(entry.previous, row);
    }
  }
  const models = Array.from(byModel, ([name, totals]) => ({
    model: name, ...totals, changeUsd: previous.calls && current.calls ? delta(totals.current, totals.previous) : null,
  })).sort((a, b) => (b.current.usd ?? -1) - (a.current.usd ?? -1) ||
    b.current.calls - a.current.calls || a.model.localeCompare(b.model));
  const categories = new Map<string, Totals & { usageCount: number }>();
  const knownCategories = ['main', 'child', 'safety', 'compaction'];
  for (const row of categoryRows) {
    const timestamp = Date.parse(row.date);
    if (!Number.isFinite(timestamp) || timestamp < start || timestamp >= end) { continue; }
    const category = row.breakdown && knownCategories.includes(row.breakdown) ? row.breakdown : 'unknown';
    const totals = categories.get(category) ?? { ...empty(), usageCount: 0 };
    add(totals, row);
    totals.usageCount += row.metrics?.usageCount ?? 0;
    categories.set(category, totals);
  }
  return {
    schema: 'kb.llm-report/v1',
    runId: input.runId ?? null,
    categories: [...knownCategories, 'unknown'].filter(category => categories.has(category))
      .map(category => {
        const totals = categories.get(category)!;
        return { category, ...totals, tokens: totals.usageCount === totals.calls ? totals.tokens : null };
      }), from: dateKey(start), to: dateKey(end - 1), days,
    current, previous, daily, models,
    changeUsd: previous.calls && current.calls ? delta(current, previous) : null,
  };
}
export type LlmReport = ReturnType<typeof buildReport>;

export async function runLlmReport(ctx: Pick<PluginContextV3, 'platform'>, input: LlmReportInput): Promise<LlmReport> {
  const parsed = parseLlmReportInput(input);
  const { prior, end, days, model } = windowFor(parsed);
  const analytics = ctx.platform.analytics;
  if (!analytics?.getDailyStats) {
    const error = createErrorEnvelope('KB_ANALYTICS_STATS_UNSUPPORTED');
    throw Object.assign(new Error(error.message), error);
  }
  const query = {
    type: parsed.resource === 'embeddings'
      ? ['embeddings.embed.completed', 'embeddings.embedBatch.completed']
      : ['llm.completion.completed', 'llm.chatWithTools.completed', 'llm.stream.completed'],
    from: new Date(prior).toISOString(), to: new Date(end - 1).toISOString(),
    groupBy: 'day' as const, metrics: ['pricedCostUsd', 'pricedCount', 'totalTokens'],
    ...(parsed.runId ? { payloadRunId: parsed.runId } : {}),
  };
  const [rows, categories] = await Promise.all([
    analytics.getDailyStats({ ...query, breakdownBy: 'payload.model' }),
    parsed.runId
      ? analytics.getDailyStats({ ...query, breakdownBy: 'payload.usageCategory', metrics: [...query.metrics, 'usageCount'] })
      : Promise.resolve([]),
  ]);
  return buildReport(rows, { ...parsed, days, endDate: dateKey(end - 1), ...(model ? { model } : {}) }, categories);
}
