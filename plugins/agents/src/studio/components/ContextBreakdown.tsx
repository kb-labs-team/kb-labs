import React, { useState } from 'react';
import { UIButton, UIIcon, UIPieChart, UITypographyText, useChartColors, usePluginI18n, useUITheme } from '@kb-labs/sdk/studio';

export interface ContextSource { kind: string; name: string; tokens: number }
export interface ContextSnapshot {
  runId?: string;
  iteration: number;
  timestamp: string;
  totalTokens: number;
  deltaTokens: number | null;
  sources: ContextSource[];
}
const categories = [
  ['system', 'System'], ['instructions', 'Instructions'], ['skills', 'Skills'],
  ['base_tool_definition', 'Base tool definitions'], ['dynamic_tool_definition', 'Dynamically loaded tools'],
  ['tool_definition', 'Tool definitions'], ['mcp_definition', 'MCP definitions'],
  ['tool_call', 'Tool calls'],
  ['tool_result', 'Tool outputs'], ['mcp_result', 'MCP outputs'],
  ['chat', 'Chat'], ['file', 'Files'], ['other', 'Other'],
] as const;

export function ContextBreakdown({ sources, total }: { sources: ContextSource[]; total: number | null }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [names, setNames] = useState<Set<string>>(new Set());
  const palette = useChartColors();
  const { token } = useUITheme();
  const tokenText = (count: number) => t('common.tokens', { count }, '{count, plural, one {# token} other {# tokens}}');
  const groups = categories.map(([kind, fallback], index) => {
    const label = t(`context.cat.${kind}`, undefined, fallback);
    const rows = sources.filter(source => {
      const normalized = source.kind;
      return normalized === kind || (kind === 'other' && !categories.some(([k]) => k === normalized));
    });
    return { kind, label, rows, tokens: rows.reduce((sum, row) => sum + row.tokens, 0), color: palette.getColor(index) };
  }).filter(group => group.rows.length > 0);
  const toggle = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) =>
    setter(previous => { const next = new Set(previous); if (next.has(key)) { next.delete(key); } else { next.add(key); } return next; });
  return <section style={{ borderTop: `1px solid ${token.colorBorderSecondary}`, paddingTop: 10 }}>
    <UIButton variant="text" icon={<UIIcon name={open ? 'DownOutlined' : 'RightOutlined'} />} aria-expanded={open}
      onClick={() => setOpen(!open)}>{t('context.sourceBreakdown', undefined, 'Source breakdown')}</UIButton>
    {open && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6 }}>
      <UITypographyText type="secondary" style={{ fontSize: 12 }}>{t('context.breakdownHint', undefined, 'Latest request. Definitions describe available tools, regardless of use.')}</UITypographyText>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 12 }}>
        {total !== null && total > 0 && groups.some(group => group.tokens > 0) ?
          <div role="img" aria-label={t('context.chartAria', undefined, 'Estimated input by category')} style={{ width: 112, height: 112, flex: '0 0 112px' }}>
            <UIPieChart data={groups.filter(group => group.tokens > 0).map(group => ({ category: group.label, tokens: group.tokens }))}
              angleField="tokens" colorField="category" innerRadius={0.62} height={112} width={112}
              colors={groups.filter(group => group.tokens > 0).map(group => group.color)}
              legend={false} label={false} />
          </div> : null}
        <div style={{ flex: '1 1 280px', minWidth: 0 }}>
          {groups.map(group => {
            const byName = new Map<string, number[]>();
            for (const row of group.rows) { byName.set(row.name, [...(byName.get(row.name) ?? []), row.tokens]); }
            const label = group.kind === 'instructions' && group.rows.some(row => /(^|\/)AGENTS\.md$/.test(row.name))
              ? t('context.cat.instructionsAgentsMd', undefined, 'Instructions · AGENTS.md') : group.label;
            return <div key={group.kind}>
              <UIButton variant="text" size="small" aria-expanded={expanded.has(group.kind)}
                style={{ width: '100%', height: 'auto', minHeight: 28, padding: '3px 4px', display: 'flex', alignItems: 'center', textAlign: 'start' }}
                onClick={() => toggle(setExpanded, group.kind)}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 5, flex: 1, minWidth: 0, whiteSpace: 'normal' }}>
                  <UIIcon name={expanded.has(group.kind) ? 'DownOutlined' : 'RightOutlined'} style={{ fontSize: 10, flexShrink: 0 }} />
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: group.color, flexShrink: 0 }} />
                  <span style={{ overflowWrap: 'anywhere' }}>{label} · {group.rows.length}</span>
                </span>
                <span style={{ marginInlineStart: 'auto', textAlign: 'end', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                  {tokenText(group.tokens)}{total !== null && total > 0 ? ` · ${(group.tokens / total * 100).toFixed(1)}%` : ''}
                </span>
              </UIButton>
              {expanded.has(group.kind) && <div style={{ paddingInlineStart: 18 }}>
                {[...byName].map(([name, counts]) => {
                  const key = group.kind + ':' + name;
                  return <div key={key}>
                    <UIButton variant="text" size="small" aria-expanded={names.has(key)}
                      style={{ width: '100%', height: 'auto', minHeight: 26, padding: '3px 4px', display: 'flex', textAlign: 'start', whiteSpace: 'normal' }}
                      onClick={() => toggle(setNames, key)}>
                      <UIIcon name={names.has(key) ? 'DownOutlined' : 'RightOutlined'} style={{ fontSize: 10, flexShrink: 0 }} />
                      <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{name} · {counts.length}</span>
                      <span style={{ marginInlineStart: 'auto', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                        {tokenText(counts.reduce((sum, count) => sum + count, 0))}
                      </span>
                    </UIButton>
                    {names.has(key) && counts.map((count, index) => <div key={index} style={{ paddingInlineStart: 18 }}>
                      <UITypographyText type="secondary">{tokenText(count)}</UITypographyText>
                    </div>)}
                  </div>;
                })}
              </div>}
            </div>;
          })}
        </div>
      </div>
      <UITypographyText type="secondary" style={{ fontSize: 12 }}>
        {total !== null && total > 0 ? t('context.shareOccupied', undefined, 'Share of occupied estimated input') : t('context.shareUnavailable', undefined, 'Category percentages unavailable')}
      </UITypographyText>
    </div>}
  </section>;
}

function categoryTotals(
  sources: ContextSource[],
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const source of sources) {
    const match = categories.find(([kind]) => kind === source.kind);
    const label = match ? t(`context.cat.${match[0]}`, undefined, match[1]) : t('context.cat.other', undefined, 'Other');
    totals.set(label, (totals.get(label) ?? 0) + source.tokens);
  }
  return totals;
}

export function ContextTimeline({ timeline }: { timeline?: ContextSnapshot[] }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  const { token } = useUITheme();
  const tokenText = (count: number) => t('common.tokens', { count }, '{count, plural, one {# token} other {# tokens}}');
  const deltaText = (delta: number) => delta === 0
    ? t('context.unchanged', undefined, 'Unchanged')
    : `${delta > 0 ? '+' : '-'}${tokenText(Math.abs(delta))}`;
  return <section style={{ borderTop: `1px solid ${token.colorBorderSecondary}`, paddingTop: 10 }}>
    <UIButton variant="text" icon={<UIIcon name={open ? 'DownOutlined' : 'RightOutlined'} />} aria-expanded={open}
      onClick={() => setOpen(!open)}>{t('context.timeline', undefined, 'Context timeline')}</UIButton>
    {open && (!timeline?.length ? <UITypographyText type="secondary">{t('context.timelineUnavailable', undefined, 'Timeline unavailable')}</UITypographyText> :
      timeline.map((item, index) => {
        const previous = index > 0 ? categoryTotals(timeline[index - 1]!.sources, t) : undefined;
        const current = categoryTotals(item.sources, t);
        const keys = new Set([...(previous?.keys() ?? []), ...current.keys()]);
        return <div key={index}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '4px 0' }}>
            <UIButton variant="text" size="small" aria-expanded={expanded === index}
              onClick={() => setExpanded(expanded === index ? null : index)}>{t('context.iteration', { iteration: item.iteration }, `Iteration ${item.iteration}`)}</UIButton>
            <UITypographyText type="secondary">{tokenText(item.totalTokens)}</UITypographyText>
            <UITypographyText>{item.deltaTokens === null ? t('context.unknownChange', undefined, 'Unknown change') : deltaText(item.deltaTokens)}</UITypographyText>
          </div>
          {expanded === index && <div style={{ paddingInlineStart: 18 }}>
            {!previous ? <UITypographyText type="secondary">{t('context.noPreviousSnapshot', undefined, 'No previous snapshot')}</UITypographyText> :
              [...keys].map(label => {
                const delta = (current.get(label) ?? 0) - (previous.get(label) ?? 0);
                return <div key={label}><UITypographyText type="secondary">{label} · {deltaText(delta)}</UITypographyText></div>;
              })}
          </div>}
        </div>;
      }))}
  </section>;
}
