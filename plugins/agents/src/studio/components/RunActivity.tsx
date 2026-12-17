import React, { useEffect, useState } from 'react';
import {
  UIButton, UIIcon, UITooltip, UIModal, UISpin, UITypographyText, UITypographyParagraph,
  UITypographyLink, UIList, UIListItem, UIStack, UIFlex, UIDiffViewer, useData,
} from '@kb-labs/sdk/studio';

import type { RunTreeNode as RunNode, SessionRunsResponse, SessionRunDetailResponse } from '../../contracts/index.js';


function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function RunEvidence({ events }: { events: SessionRunDetailResponse['events'] }) {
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
      <UITypographyText strong>Project instructions</UITypographyText>
      {Array.isArray(info.paths) && info.paths.length > 0 && <UIList size="small" dataSource={info.paths.filter((path): path is string => typeof path === 'string')}
        renderItem={path => <UIListItem>{path}</UIListItem>} />}
      <UITypographyText strong>Project skills</UITypographyText>
      {Array.isArray(info.skills) && info.skills.length > 0 && <UIList size="small" dataSource={info.skills.filter((skill): skill is string => typeof skill === 'string')}
        renderItem={skill => <UIListItem>{skill}</UIListItem>} />}
    </section>)}
    {policies.length > 0 && <section><UITypographyText strong>Tool decisions</UITypographyText>
      <UIList size="small" dataSource={policies} renderItem={policy => {
        const assessment = record(policy.assessment);
        return <UIListItem><UIStack spacing={1}>
          {policy.allowed ? 'Allowed' : 'Blocked'} · {typeof policy.reason === 'string' ? policy.reason : 'Reason unavailable'}
          {assessment && <UITypographyText type="secondary">Safety assessment · {String(assessment.risk ?? 'Unknown')} · {assessment.tokens == null ? 'Unknown tokens' : String(assessment.tokens) + ' tokens'}
            {' · '}{assessment.costUsd == null ? 'Unknown cost' : String(assessment.costUsd) + ' USD'}</UITypographyText>}
        </UIStack></UIListItem>;
      }} />
      <UITypographyLink href="/p/activity">Open Activity for pending confirmations</UITypographyLink>
    </section>}
  </>;
}

export function RunActivity({ sessionId }: { sessionId: string }) {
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
  const diff = useData<{ workspaceId: string; baseCommit: string; changedFiles: string[]; diff: string }>(
    `/v1/plugins/agents/run/${detail.data?.run.runId ?? ''}/diff`, { enabled: diffOpen && !!detail.data?.run.runId });
  const renderNode = (node: RunNode) => (
    <UIListItem><UIStack spacing={1}>
      <UIFlex align="center" gap={2}>
        <UIButton size="small" variant="text" aria-label={`Inspect ${node.task}`} onClick={() => { setSelected(node.id); setDiffOpen(false); }}>{node.task}</UIButton>
        <UITypographyText type="secondary">{node.status}</UITypographyText>
      </UIFlex>
      {node.children.length > 0 && <UIList size="small" dataSource={node.children} renderItem={renderNode} />}
    </UIStack></UIListItem>
  );
  const close = () => { setOpen(false); setSelected(null); setDiffOpen(false); };
  return <>
    <UITooltip title="Run activity" trigger={['hover', 'focus']}><UIButton size="small" variant="text" aria-label="Run activity" aria-expanded={open} icon={<UIIcon name="HistoryOutlined" />} onClick={() => setOpen(true)} /></UITooltip>
    <UIModal open={open} title="Run activity" width="large" footer={null} onCancel={close}>
      {open && !selected && (
        <div>
          {isLoading && <UISpin size="small" />}
          {isError && <UIButton onClick={() => void refetch()}>Retry run activity</UIButton>}
          {!isLoading && !isError && !data?.runs.length && <UITypographyText type="secondary">No runs</UITypographyText>}
          {!!data?.runs.length && <UIList size="small" dataSource={data.runs} renderItem={renderNode} />}
        </div>
      )}
      {selected && (
        <section aria-label="Run details">
          <UIFlex wrap="wrap" gap={2}>
            <UIButton size="small" variant="text" onClick={() => { setSelected(null); setDiffOpen(false); }}>Back to runs</UIButton>
            <UIButton size="small" variant="text" onClick={close}>Return to conversation</UIButton>
          </UIFlex>
          {detail.isLoading && <UISpin size="small" />}
          {detail.isError && <UIButton onClick={() => void detail.refetch()}>Retry run details</UIButton>}
          {detail.data && <div>
            <UITypographyText strong>{detail.data.run.task}</UITypographyText>
            <UITypographyText type="secondary"> {detail.data.run.status}</UITypographyText>
            {detail.data.run.summary && <UITypographyParagraph>{detail.data.run.summary}</UITypographyParagraph>}
            {detail.data.run.runId && <UITypographyLink href={`/p/analytics/llm?runId=${encodeURIComponent(detail.data.run.runId)}`}>View run spend in Analytics</UITypographyLink>}
            {detail.data.run.runId && <UIButton size="small" variant="text" onClick={() => setDiffOpen(value => !value)}>Workspace diff</UIButton>}
            {diffOpen && diff.isLoading && <UISpin size="small" />}
            {diffOpen && diff.isError && <UIButton onClick={() => void diff.refetch()}>Retry workspace diff</UIButton>}
            {diffOpen && diff.data && <div>
              <UITypographyParagraph>Workspace {diff.data.workspaceId} · Base {diff.data.baseCommit}</UITypographyParagraph>
              {!!diff.data.changedFiles.length && <UIList size="small" dataSource={diff.data.changedFiles} renderItem={file => <UIListItem>{file}</UIListItem>} />}
              <UIDiffViewer diff={diff.data.diff} maxHeight={300} />
            </div>}
            <RunEvidence events={detail.data.events} />
          </div>}
        </section>
      )}
    </UIModal>
  </>;
}
