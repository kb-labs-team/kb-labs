import React, { useState } from 'react';
import {
  UIButton, UIInput, UITypographyText, UIList, UIListItem,
  UIAlert, UIAccordion, UICard, UIStack, UIFlex, useData, useMutateData, usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { McpServerConfig } from '../../contracts/index.js';

interface PlatformProposalItem {
  proposalId: string;
  scope: 'platform' | 'project';
  projectId?: string;
  operation: 'add' | 'update' | 'remove';
  serverId: string;
  config?: McpServerConfig;
  reason?: string;
  sessionId?: string;
  status: 'pending' | 'approved' | 'declined';
  createdAt: string;
}

function errorText(error: unknown, fallback = 'Request failed') {
  return error instanceof Error ? error.message : fallback;
}

function readActiveProjectId(): string | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  try {
    return window.localStorage.getItem('kb-studio-active-project') ?? undefined;
  } catch {
    return undefined;
  }
}

export function McpProposals({ sessionId }: { sessionId: string | null }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const projectId = readActiveProjectId();
  const { data, refetch } = useData<{ proposals?: PlatformProposalItem[] }>(
    '/v1/platform/mcp/proposals',
    {
      enabled: Boolean(sessionId),
      pollingMs: 5000,
      params: {
        scope: 'project',
        ...(projectId ? { projectId } : {}),
      },
    },
  );
  const decisionMutation = useMutateData<
    { proposalId: string; decision: 'approve' | 'decline'; scope: 'platform' | 'project'; projectId?: string },
    unknown
  >((input) => `/v1/platform/mcp/proposals/${encodeURIComponent(input.proposalId)}/${input.decision}`, {
    method: 'POST',
    mapBody: (input) => ({
      scope: input.scope,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    }),
  });

  const proposals = data?.proposals ?? [];
  const pending = proposals.filter((p) => p.status === 'pending' && p.sessionId === sessionId);

  async function respond(proposal: PlatformProposalItem, decision: 'approve' | 'decline') {
    try {
      setError('');
      setBusyId(proposal.proposalId);
      await decisionMutation.mutateAsync({
        proposalId: proposal.proposalId,
        decision,
        scope: proposal.scope,
        ...(proposal.projectId ? { projectId: proposal.projectId } : {}),
      });
      await refetch();
    } catch (e) {
      setError(errorText(e, t('common.requestFailed', undefined, 'Request failed')));
    } finally {
      setBusyId(null);
    }
  }

  if (!pending.length && !error) {
    return null;
  }

  return (
    <UIStack spacing={2}>
      {pending.map((p) => (
        <UICard
          key={p.proposalId}
          size="small"
          title={t(
            'mcp.proposalTitle',
            { operation: p.operation, name: p.config?.name ?? p.serverId },
            `${p.operation} MCP server · ${p.config?.name ?? p.serverId}`,
          )}
        >
          <UIStack spacing={2}>
            {p.config && (
              <UIList
                size="small"
                dataSource={[
                  [t('mcp.transport', undefined, 'Transport'), p.config.transport],
                  ...(p.config.command
                    ? [[t('mcp.command', undefined, 'Command'), `${p.config.command} ${JSON.stringify(p.config.args ?? [])}`]]
                    : []),
                  ...(p.config.url ? [[t('mcp.proposalUrl', undefined, 'URL'), p.config.url]] : []),
                  [
                    t('mcp.proposalSecretRefs', undefined, 'Secret references'),
                    Object.entries(p.config.envRefs ?? p.config.headerRefs ?? {})
                      .map(([key, ref]) => `${key}: ${ref}`)
                      .join(', ') || t('common.none', undefined, 'None'),
                  ],
                  [
                    t('mcp.allowedTools', undefined, 'Allowed tools'),
                    p.config.allowedTools.length > 8
                      ? t(
                          'mcp.proposalMoreTools',
                          {
                            preview: p.config.allowedTools.slice(0, 8).join(', '),
                            count: p.config.allowedTools.length - 8,
                          },
                          `${p.config.allowedTools.slice(0, 8).join(', ')} and ${p.config.allowedTools.length - 8} more`,
                        )
                      : p.config.allowedTools.join(', ') || t('common.none', undefined, 'None'),
                  ],
                  [
                    t('mcp.enabled', undefined, 'Enabled'),
                    p.config.enabled ? t('common.yes', undefined, 'Yes') : t('common.no', undefined, 'No'),
                  ],
                ]}
                renderItem={([label, value]) => (
                  <UIListItem>
                    <UITypographyText strong>{label}</UITypographyText>{' '}
                    <UITypographyText>{value}</UITypographyText>
                  </UIListItem>
                )}
              />
            )}
            {p.config && p.config.allowedTools.length > 8 && (
              <ProposalToolScope tools={p.config.allowedTools} />
            )}
            {p.config?.enabled && (
              <UIAlert
                variant="warning"
                message={t(
                  'mcp.proposalEnableWarning',
                  undefined,
                  'Confirmation can activate this server and start a connection.',
                )}
              />
            )}
            <UIFlex gap={2} wrap="wrap">
              <UIButton
                size="small"
                disabled={busyId === p.proposalId}
                onClick={() => void respond(p, 'approve')}
              >
                {t('mcp.proposalConfirm', undefined, 'Confirm change')}
              </UIButton>
              <UIButton
                size="small"
                variant="text"
                disabled={busyId === p.proposalId}
                onClick={() => void respond(p, 'decline')}
              >
                {t('mcp.proposalDecline', undefined, 'Decline change')}
              </UIButton>
            </UIFlex>
          </UIStack>
        </UICard>
      ))}
      {error && <UIAlert variant="error" message={error} />}
    </UIStack>
  );
}

function ProposalToolScope({ tools }: { tools: string[] }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const filtered = tools.filter((tool) => tool.toLowerCase().includes(filter.trim().toLowerCase()));
  const pageSize = 20;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  return (
    <UIAccordion
      ghost
      items={[
        {
          key: 'scope',
          label: t(
            'mcp.proposalViewAllTools',
            { count: tools.length },
            '{count, plural, one {View all # allowed tool} other {View all # allowed tools}}',
          ),
          children: (
            <UIStack spacing={2}>
              <UIInput
                placeholder={t('mcp.filterAllowedTools', undefined, 'Filter allowed tools')}
                aria-label={t('mcp.filterAllowedTools', undefined, 'Filter allowed tools')}
                value={filter}
                onChange={(value) => {
                  setFilter(value);
                  setPage(0);
                }}
              />
              {!!filtered.length && (
                <UIList
                  size="small"
                  dataSource={filtered.slice(current * pageSize, (current + 1) * pageSize)}
                  renderItem={(tool) => (
                    <UIListItem>
                      <UITypographyText>{tool}</UITypographyText>
                    </UIListItem>
                  )}
                />
              )}
              {!filtered.length && (
                <UITypographyText type="secondary">
                  {t('mcp.noMatchingTools', undefined, 'No matching tools')}
                </UITypographyText>
              )}
              {pages > 1 && (
                <UIFlex align="center" gap={2} wrap="wrap">
                  <UIButton size="small" disabled={current === 0} onClick={() => setPage(current - 1)}>
                    {t('common.previous', undefined, 'Previous')}
                  </UIButton>
                  <UITypographyText type="secondary">
                    {t('mcp.pageOf', { current: current + 1, total: pages }, `Page ${current + 1} of ${pages}`)}
                  </UITypographyText>
                  <UIButton size="small" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
                    {t('common.next', undefined, 'Next')}
                  </UIButton>
                </UIFlex>
              )}
            </UIStack>
          ),
        },
      ]}
    />
  );
}
