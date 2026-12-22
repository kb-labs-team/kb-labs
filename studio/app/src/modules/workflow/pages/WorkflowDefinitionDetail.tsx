/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflow-definition-page
 * Workflow definition detail page with recent runs
 */

import * as React from 'react';
import { useMutateData } from '@kb-labs/studio-hooks';
import { useParams, useNavigate } from 'react-router-dom';
import {
  UISkeleton, UITag, UISpace, UITypographyText, UITable, UIButton, UIIcon, UIEmptyState, useUIMessage } from '@kb-labs/studio-ui-kit';
import { useData } from '@kb-labs/studio-hooks';
import { UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import type { WorkflowRunInfo, WorkflowInfo } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { RunWorkflowModal } from '../components/RunWorkflowModal';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './workflow-collections.module.css';

const STATUS_COLORS: Record<string, string> = {
  queued: 'default',
  running: 'processing',
  success: 'success',
  failed: 'error',
  cancelled: 'warning',
  skipped: 'default',
  waiting_approval: 'gold',
};

function formatDate(dateStr?: string) {
  if (!dateStr) {return '-';}
  return new Date(dateStr).toLocaleString();
}

function formatDuration(ms?: number) {
  if (!ms) {return '-';}
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) {return `${seconds}s`;}
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {return `${minutes}m ${seconds % 60}s`;}
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function CancelRunButton({ projectId, runId, onSuccess }: { projectId: string; runId: string; onSuccess: () => void }) {
  const cancel = useMutateData<void, void>(projectWorkflowEndpoint(projectId, `runs/${encodeURIComponent(runId)}/cancel`));
  return (
    <UIButton
      variant="link"
      size="small"
      danger
      icon={<UIIcon name="StopOutlined" />}
      loading={cancel.isLoading}
      onClick={(e) => {
        e.stopPropagation();
        cancel.mutateAsync().then(onSuccess).catch(() => {});
      }}
    >
      Cancel
    </UIButton>
  );
}

export default function WorkflowDefinitionDetail() {
  const { workflowId: encodedId } = useParams<{ workflowId: string }>();
  const navigate = useNavigate();
  const [messageApi, contextHolder] = useUIMessage();

  const workflowId = encodedId ? decodeURIComponent(encodedId) : '';
  const [runModalOpen, setRunModalOpen] = React.useState(false);
  const { projectId: selectedProjectId } = useProjectContext();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);

  const { data: workflowDef, isLoading: workflowLoading } = useData<WorkflowInfo>(
    projectWorkflowEndpoint(projectId, workflowId ? `workflows/${encodeURIComponent(workflowId)}` : 'workflows/__none__'),
    { enabled: !!workflowId && hasProjects },
  );

  const { data: runsData, isLoading: runsLoading, refetch } = useData<{ runs: WorkflowRunInfo[] }>(
    projectWorkflowEndpoint(projectId, workflowId ? `workflows/${encodeURIComponent(workflowId)}/runs` : 'workflows/__none__/runs'),
    { enabled: !!workflowId && hasProjects, pollingMs: 5000, params: { limit: 50 } },
  );

  const runWorkflowMutation = useMutateData<Record<string, unknown>, { runId: string }>(
    projectWorkflowEndpoint(projectId, `workflows/${encodeURIComponent(workflowId)}/runs`),
  );


  const runsColumns = [
    {
      title: 'Run ID',
      dataIndex: 'id',
      key: 'id',
      width: 200,
      render: (id: string) => (
        <UITypographyText
          className="typo-caption"
          code
          ellipsis={{ tooltip: id }}
          style={{ cursor: 'pointer', color: 'var(--color-link)' }}
          onClick={(e: React.MouseEvent) => {
            e.stopPropagation();
            navigate(`/p/workflows/runs/${id}`);
          }}
        >
          {id.slice(0, 16)}...
        </UITypographyText>
      ),
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      width: 140,
      render: (status: string) => (
        <UITag color={STATUS_COLORS[status] ?? 'default'}>{status.toUpperCase()}</UITag>
      ),
    },
    {
      title: 'Triggered By',
      dataIndex: 'trigger',
      key: 'user',
      width: 160,
      render: (trigger?: { user?: string }) => (
        <UITypographyText className="typo-caption text-secondary">{trigger?.user ?? '-'}</UITypographyText>
      ),
    },
    {
      title: 'Started At',
      dataIndex: 'startedAt',
      key: 'startedAt',
      width: 180,
      render: (date?: string) => (
        <UITypographyText className="typo-caption">{formatDate(date)}</UITypographyText>
      ),
    },
    {
      title: 'Duration',
      dataIndex: 'durationMs',
      key: 'durationMs',
      width: 100,
      render: (ms?: number) => (
        <UITypographyText className="typo-caption">{formatDuration(ms)}</UITypographyText>
      ),
    },
    {
      title: 'Actions',
      key: 'actions',
      width: 100,
      fixed: 'right' as const,
      render: (_: unknown, record: WorkflowRunInfo) => {
        const canCancel = record.status === 'running' || record.status === 'queued';
        if (!canCancel) {return null;}
        return <CancelRunButton projectId={projectId} runId={record.id} onSuccess={() => void refetch()} />;
      },
    },
  ];

  if (workflowLoading) {
    return (
      <UIPage>
        <UISkeleton active avatar lines={6} />
      </UIPage>
    );
  }

  if (!workflowDef) {
    return (
      <UIPage>
        <UIEmptyState
          description={`Workflow "${workflowId}" not found`}
          action={
            <UIButton onClick={() => navigate('/p/workflows/definitions')}>Back to Definitions</UIButton>
          }
        />
      </UIPage>
    );
  }

  return (
    <UIPage>
      {contextHolder}
      <UIPageHeader
        title={workflowDef.name}
        description={workflowDef.description?.trim() === workflowDef.name.trim() ? undefined : workflowDef.description}
        breadcrumbs={[
          { title: 'Home', href: '/' },
          { title: 'Workflows', href: '/p/workflows/runs' },
          { title: 'Definitions', href: '/p/workflows/definitions' },
          { title: workflowDef.name },
        ]}
        actions={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <UIButton
            variant="primary"
            icon={<UIIcon name="PlayCircleOutlined" />}
            onClick={() => setRunModalOpen(true)}
          >
            Run
          </UIButton>
          </div>
        }
      />

      <div className={styles.definitionMeta}>
        {workflowDef.status && (
          <UITypographyText className="typo-caption text-secondary">{workflowDef.status.toUpperCase()}</UITypographyText>
        )}
        <UITypographyText code className="typo-caption text-tertiary" title={workflowDef.id}>{workflowDef.id}</UITypographyText>
        <UITypographyText className="typo-caption text-secondary">{workflowDef.source === 'manifest' || workflowDef.source === 'plugin' ? 'Plugin' : 'Standalone'}</UITypographyText>
        {workflowDef.pluginId && (
          <UITypographyText className="typo-caption text-tertiary">{workflowDef.pluginId}</UITypographyText>
        )}
        {workflowDef.version && <UITypographyText className="typo-caption text-tertiary">v{workflowDef.version}</UITypographyText>}
        {workflowDef.tags && workflowDef.tags.length > 0 && (
          <>
            <span style={{ width: 1, alignSelf: 'stretch', background: 'var(--border-primary)' }} />
            <UISpace className="gap-tight">
              {workflowDef.tags.map((tag) => (
            <UITypographyText key={tag} className="typo-caption text-secondary">{tag}</UITypographyText>
              ))}
            </UISpace>
          </>
        )}
      </div>

      <section aria-labelledby="workflow-inputs-heading" className={styles.definitionInputs}>
        <UITypographyText id="workflow-inputs-heading" className="typo-card-title" style={{ display: 'block', marginBottom: 8 }}>Inputs</UITypographyText>
        {Object.entries(workflowDef.inputs ?? {}).length === 0
          ? <UITypographyText className="typo-caption text-secondary">No declared inputs</UITypographyText>
          : Object.entries(workflowDef.inputs ?? {}).map(([name, input]) => (
            <div className={styles.inputRow} key={name}>
              <div>
                <UITypographyText className="typo-body" strong>{name}</UITypographyText>
                <UITypographyText className="typo-caption text-tertiary" style={{ marginLeft: 8 }}>{input.type}{input.required ? ' · required' : ''}</UITypographyText>
              </div>
              <UITypographyText className="typo-caption text-secondary">{input.description ?? (input.default === undefined ? '—' : `Default: ${typeof input.default === 'string' ? input.default : JSON.stringify(input.default)}`)}</UITypographyText>
            </div>
          ))}
      </section>

      <section>
        <UITypographyText className="typo-card-title" style={{ display: 'block', marginBottom: 8 }}>Recent Runs</UITypographyText>
        <UITable
          dataSource={runsData?.runs ?? []}
          columns={runsColumns}
          loading={runsLoading}
          rowKey="id"
          scroll={{ x: 900 }}
          pagination={{ pageSize: 20 }}
          onRow={(record: WorkflowRunInfo) => ({
            style: { cursor: 'pointer' },
            onClick: () => navigate(`/p/workflows/runs/${encodeURIComponent(record.id)}`, { state: { workflowName: workflowDef.name } }),
          })}
        />
      </section>

      <RunWorkflowModal
        open={runModalOpen}
        workflow={workflowDef}
        onClose={() => setRunModalOpen(false)}
        onRun={async (_workflowId, input) => {
          const result = await runWorkflowMutation.mutateAsync({ inputs: input });
          navigate(`/p/workflows/runs/${encodeURIComponent(result.runId)}`, { state: { workflowName: workflowDef.name } });
        }}
      />
    </UIPage>
  );
}
