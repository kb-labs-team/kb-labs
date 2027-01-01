import React, { useEffect, useState } from 'react';
import {
  UIButton, UIIcon, UITooltip, UIModal, UISkeletonDetail, UISkeletonList, UITypographyText, UITypographyParagraph,
  UITypographyLink, UIList, UIListItem, UIStack, UIFlex, UIDiffViewer, useData, usePluginI18n,
} from '@kb-labs/sdk/studio';

import type { RunTreeNode as RunNode, SessionRunsResponse, SessionRunDetailResponse } from '../../contracts/index.js';


function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function RunEvidence({ events }: { events: SessionRunDetailResponse['events'] }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const policies = events.flatMap(event => {
    const policy = record(event.metadata?.toolPolicy);
    return policy ? [policy] : [];
  });
  const instructions = events.flatMap(event => {
    const info = record(event.metadata?.projectInstructions);
    return info ? [info] : [];
  });
  return <>
    {instructions.map((info, index) => <section key={'instructions-' + index}>
      <UITypographyText strong>{t('runActivity.projectInstructions', undefined, 'Project instructions')}</UITypographyText>
      {Array.isArray(info.paths) && info.paths.length > 0 && <UIList size="small" dataSource={info.paths.filter((path): path is string => typeof path === 'string')}
        renderItem={path => <UIListItem>{path}</UIListItem>} />}
      <UITypographyText strong>{t('runActivity.projectSkills', undefined, 'Project skills')}</UITypographyText>
      {Array.isArray(info.skills) && info.skills.length > 0 && <UIList size="small" dataSource={info.skills.filter((skill): skill is string => typeof skill === 'string')}
        renderItem={skill => <UIListItem>{skill}</UIListItem>} />}
    </section>)}
    {policies.length > 0 && <section><UITypographyText strong>{t('runActivity.toolDecisions', undefined, 'Tool decisions')}</UITypographyText>
      <UIList size="small" dataSource={policies} renderItem={policy => {
        const assessment = record(policy.assessment);
        const risk = String(assessment?.risk ?? t('common.unknown', undefined, 'Unknown'));
        const tokens = assessment?.tokens == null
          ? t('runActivity.unknownTokens', undefined, 'Unknown tokens')
          : t('common.tokens', { count: Number(assessment.tokens) }, '{count, plural, one {# token} other {# tokens}}');
        const cost = assessment?.costUsd == null
          ? t('runActivity.unknownCost', undefined, 'Unknown cost')
          : t('common.costUsd', { value: String(assessment.costUsd) }, `${String(assessment.costUsd)} USD`);
        return <UIListItem><UIStack spacing={1}>
          {policy.allowed ? t('runActivity.allowed', undefined, 'Allowed') : t('runActivity.blocked', undefined, 'Blocked')} · {typeof policy.reason === 'string' ? policy.reason : t('runActivity.reasonUnavailable', undefined, 'Reason unavailable')}
          {assessment && <UITypographyText type="secondary">{t('runActivity.safetyAssessment', { risk, tokens, cost }, `Safety assessment · ${risk} · ${tokens} · ${cost}`)}</UITypographyText>}
        </UIStack></UIListItem>;
      }} />
      <UITypographyLink href="/p/activity">{t('runActivity.openActivityPending', undefined, 'Open Activity for pending confirmations')}</UITypographyLink>
    </section>}
  </>;
}

export function RunActivity({ sessionId }: { sessionId: string }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) { return; }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); setSelected(null); setDiffOpen(false); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);
  const [diffOpen, setDiffOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const { data, isLoading, isError, refetch } = useData<SessionRunsResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/runs`, { enabled: open });
  const detail = useData<SessionRunDetailResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/runs/${selected ?? ''}`, { enabled: !!selected });
  const diff = useData<{ available?: boolean; workspaceId: string | null; baseCommit: string | null; changedFiles: string[]; diff: string }>(
    `/v1/plugins/agents/run/${detail.data?.run.runId ?? ''}/diff`, { enabled: diffOpen && !!detail.data?.run.runId });
  const renderNode = (node: RunNode) => (
    <UIListItem><UIStack spacing={1}>
      <UIFlex align="center" gap={2}>
        <UIButton size="small" variant="text" aria-label={t('runActivity.inspectAria', { task: node.task }, `Inspect ${node.task}`)} onClick={() => { setSelected(node.id); setDiffOpen(false); }}>{node.task}</UIButton>
        <UITypographyText type="secondary">{node.status}</UITypographyText>
      </UIFlex>
      {node.children.length > 0 && <UIList size="small" dataSource={node.children} renderItem={renderNode} />}
    </UIStack></UIListItem>
  );
  const close = () => { setOpen(false); setSelected(null); setDiffOpen(false); };
  const title = t('runActivity.title', undefined, 'Run activity');
  return <>
    <UITooltip title={title} trigger={['hover', 'focus']}><UIButton size="small" variant="text" aria-label={title} aria-expanded={open} icon={<UIIcon name="HistoryOutlined" />} onClick={() => setOpen(true)} /></UITooltip>
    <UIModal open={open} title={title} width="large" footer={null} onCancel={close}>
      {open && !selected && (
        <div>
          {isLoading && <UISkeletonList rows={4} trailing="badge" bordered={false} compact />}
          {isError && <UIButton onClick={() => void refetch()}>{t('runActivity.retry', undefined, 'Retry run activity')}</UIButton>}
          {!isLoading && !isError && !data?.runs.length && <UITypographyText type="secondary">{t('runActivity.empty', undefined, 'No runs')}</UITypographyText>}
          {!!data?.runs.length && <UIList size="small" dataSource={data.runs} renderItem={renderNode} />}
        </div>
      )}
      {selected && (
        <section aria-label={t('runActivity.detailsAria', undefined, 'Run details')}>
          <UIFlex wrap="wrap" gap={2}>
            <UIButton size="small" variant="text" onClick={() => { setSelected(null); setDiffOpen(false); }}>{t('runActivity.backToRuns', undefined, 'Back to runs')}</UIButton>
            <UIButton size="small" variant="text" onClick={close}>{t('runActivity.returnToConversation', undefined, 'Return to conversation')}</UIButton>
          </UIFlex>
          {detail.isLoading && <UISkeletonDetail variant="drawer" />}
          {detail.isError && <UIButton onClick={() => void detail.refetch()}>{t('runActivity.retryDetails', undefined, 'Retry run details')}</UIButton>}
          {detail.data && <div>
            <UITypographyText strong>{detail.data.run.task}</UITypographyText>
            <UITypographyText type="secondary"> {detail.data.run.status}</UITypographyText>
            {detail.data.run.summary && <UITypographyParagraph>{detail.data.run.summary}</UITypographyParagraph>}
            {detail.data.run.runId && <UITypographyLink href={`/p/analytics/llm?runId=${encodeURIComponent(detail.data.run.runId)}`}>{t('runActivity.viewSpend', undefined, 'View run spend in Analytics')}</UITypographyLink>}
            {detail.data.run.runId && <UIButton size="small" variant="text" onClick={() => setDiffOpen(value => !value)}>{t('runActivity.workspaceDiff', undefined, 'Workspace diff')}</UIButton>}
            {diffOpen && diff.isLoading && <UISkeletonDetail variant="code" />}
            {diffOpen && diff.isError && <UIButton onClick={() => void diff.refetch()}>{t('runActivity.retryDiff', undefined, 'Retry workspace diff')}</UIButton>}
            {diffOpen && diff.data && (
              diff.data.available === false || (diff.data.changedFiles.length === 0 && !diff.data.diff.trim())
                ? <UITypographyText type="secondary">{t('runActivity.noRunDiff', undefined, 'No file changes were recorded in this run.')}</UITypographyText>
                : <div>
                    <UITypographyParagraph>{t('runActivity.diffHeader', { workspaceId: diff.data.workspaceId, baseCommit: diff.data.baseCommit }, `Workspace ${diff.data.workspaceId} · Base ${diff.data.baseCommit}`)}</UITypographyParagraph>
                    {!!diff.data.changedFiles.length && <UIList size="small" dataSource={diff.data.changedFiles} renderItem={file => <UIListItem>{file}</UIListItem>} />}
                    <UIDiffViewer diff={diff.data.diff} maxHeight={300} />
                  </div>
            )}
            <RunEvidence events={detail.data.events} />
          </div>}
        </section>
      )}
    </UIModal>
  </>;
}
