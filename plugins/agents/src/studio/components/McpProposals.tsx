import React, { useState } from 'react';
import {
  UIButton, UIInput, UITypographyText, UIList, UIListItem,
  UIAlert, UIAccordion, UICard, UIStack, UIFlex, useData, useMutateData, usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { McpProposal } from '../../contracts/index.js';

const base = '/v1/plugins/agents/settings';
function errorText(error: unknown, fallback = 'Request failed') { return error instanceof Error ? error.message : fallback; }

export function McpProposals({ sessionId }: { sessionId: string | null }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const { data, refetch } = useData<{ proposals: McpProposal[] }>(base + '/mcp/proposals', { enabled: !!sessionId, pollingMs: 5000, retry: false });
  const decide = useMutateData<{ id: string; decision: 'approve' | 'decline' }>(
    input => base + '/mcp/proposals/' + encodeURIComponent(input.id) + '/' + input.decision,
    { method: 'POST', mapBody: () => undefined });
  const [error, setError] = useState('');
  const pending = (data?.proposals ?? []).filter(p => p.status === 'pending' && p.sessionId === sessionId);
  async function respond(id: string, decision: 'approve' | 'decline') {
    try { setError(''); await decide.mutateAsync({ id, decision }); await refetch(); } catch (e) { setError(errorText(e, t('common.requestFailed', undefined, 'Request failed'))); }
  }
  if (!pending.length && !error) { return null; }
  return <UIStack spacing={2}>
    {pending.map(p => <UICard key={p.id} size="small" title={t('mcp.proposalTitle', { operation: p.operation, name: p.config?.name ?? p.serverId }, p.operation + ' MCP server · ' + (p.config?.name ?? p.serverId))}>
      <UIStack spacing={2}>
        {p.config && <UIList size="small" dataSource={[
          [t('mcp.transport', undefined, 'Transport'), p.config.transport],
          ...(p.config.command ? [[t('mcp.command', undefined, 'Command'), p.config.command + ' ' + JSON.stringify(p.config.args ?? [])]] : []),
          ...(p.config.url ? [[t('mcp.proposalUrl', undefined, 'URL'), p.config.url]] : []),
          [t('mcp.proposalSecretRefs', undefined, 'Secret references'), Object.entries(p.config.envRefs ?? p.config.headerRefs ?? {}).map(([key, ref]) => key + ': ' + ref).join(', ') || t('common.none', undefined, 'None')],
          [t('mcp.allowedTools', undefined, 'Allowed tools'), p.config.allowedTools.length > 8
            ? t('mcp.proposalMoreTools', { preview: p.config.allowedTools.slice(0, 8).join(', '), count: p.config.allowedTools.length - 8 }, p.config.allowedTools.slice(0, 8).join(', ') + ' and ' + (p.config.allowedTools.length - 8) + ' more')
            : p.config.allowedTools.join(', ') || t('common.none', undefined, 'None')],
          [t('mcp.enabled', undefined, 'Enabled'), p.config.enabled ? t('common.yes', undefined, 'Yes') : t('common.no', undefined, 'No')],
        ]} renderItem={([label, value]) => <UIListItem><UITypographyText strong>{label}</UITypographyText> <UITypographyText>{value}</UITypographyText></UIListItem>} />}
        {p.config && p.config.allowedTools.length > 8 && <ProposalToolScope tools={p.config.allowedTools} />}
        {p.config?.enabled && <UIAlert variant="warning" message={t('mcp.proposalEnableWarning', undefined, 'Confirmation can activate this server and start a connection.')} />}
        <UIFlex gap={2} wrap="wrap">
          <UIButton size="small" disabled={decide.isLoading} onClick={() => void respond(p.id, 'approve')}>{t('mcp.proposalConfirm', undefined, 'Confirm change')}</UIButton>
          <UIButton size="small" variant="text" disabled={decide.isLoading} onClick={() => void respond(p.id, 'decline')}>{t('mcp.proposalDecline', undefined, 'Decline change')}</UIButton>
        </UIFlex>
      </UIStack>
    </UICard>)}
    {error && <UIAlert variant="error" message={error} />}
  </UIStack>;
}

function ProposalToolScope({ tools }: { tools: string[] }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const filtered = tools.filter(tool => tool.toLowerCase().includes(filter.trim().toLowerCase()));
  const pageSize = 20;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  return <UIAccordion ghost items={[{
    key: 'scope', label: t('mcp.proposalViewAllTools', { count: tools.length }, '{count, plural, one {View all # allowed tool} other {View all # allowed tools}}'),
    children: <UIStack spacing={2}>
      <UIInput placeholder={t('mcp.filterAllowedTools', undefined, 'Filter allowed tools')} aria-label={t('mcp.filterAllowedTools', undefined, 'Filter allowed tools')} value={filter}
        onChange={value => { setFilter(value); setPage(0); }} />
      {!!filtered.length && <UIList size="small" dataSource={filtered.slice(current * pageSize, (current + 1) * pageSize)}
        renderItem={tool => <UIListItem><UITypographyText>{tool}</UITypographyText></UIListItem>} />}
      {!filtered.length && <UITypographyText type="secondary">{t('mcp.noMatchingTools', undefined, 'No matching tools')}</UITypographyText>}
      {pages > 1 && <UIFlex align="center" gap={2} wrap="wrap">
        <UIButton size="small" disabled={current === 0} onClick={() => setPage(current - 1)}>{t('common.previous', undefined, 'Previous')}</UIButton>
        <UITypographyText type="secondary">{t('mcp.pageOf', { current: current + 1, total: pages }, `Page ${current + 1} of ${pages}`)}</UITypographyText>
        <UIButton size="small" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>{t('common.next', undefined, 'Next')}</UIButton>
      </UIFlex>}
    </UIStack>,
  }]} />;
}
