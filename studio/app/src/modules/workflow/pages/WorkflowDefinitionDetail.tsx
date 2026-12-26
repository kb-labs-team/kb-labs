/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflow-definition-page
 * Workflow definition detail page with recent runs
 */

import * as React from 'react';
import { useMutateData, useData, useFormatters, useShellBack, useLocale } from '@kb-labs/studio-hooks';
import { useParams, useNavigate } from 'react-router-dom';
import {
  UISkeleton, UISpace, UITypographyText, UITable, UIButton, UIIcon, UIEmptyState, UIStatusMark,
  useAsyncAction,
  type UIStatusMarkTone, useUIMessage,
} from '@kb-labs/studio-ui-kit';
import { UIPage, UIPageHeader, UITooltip } from '@kb-labs/studio-ui-kit';
import type { WorkflowRunInfo, WorkflowInfo, WorkflowRun } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { RunWorkflowModal } from '../components/RunWorkflowModal';
import { formatWorkflowDate } from '../components/shared/format-date';
import { formatWorkflowDuration } from '../components/shared/format-duration';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './workflow-collections.module.css';

const STATUS_TONES: Record<string, UIStatusMarkTone> = {
  queued: 'default',
  running: 'info',
  success: 'success',
  failed: 'error',
  cancelled: 'warning',
  skipped: 'default',
  waiting_approval: 'warning',
};

const STATUS_LABEL_KEYS: Record<string, string> = {
  queued: 'workflow.status.queued',
  running: 'workflow.status.running',
  success: 'workflow.status.success',
  failed: 'workflow.status.failed',
  cancelled: 'workflow.status.cancelled',
  skipped: 'workflow.status.skipped',
  waiting_approval: 'workflow.status.waitingApproval',
  waiting_child: 'workflow.status.waitingChild',
  interrupted: 'workflow.status.interrupted',
  active: 'workflow.status.active',
  inactive: 'workflow.status.inactive',
  pending: 'workflow.status.pending',
};

function formatStatusLabel(status: string): string {
  return status
    .split('_')
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : part))
    .join(' ');
}

function formatDuration(ms: number | undefined, locale: string) {
  return ms ? (formatWorkflowDuration(ms, locale, { decimals: true }) ?? '—') : '—';
}

function CancelRunButton({ projectId, runId, onSuccess }: { projectId: string; runId: string; onSuccess: () => void }) {
  const { t } = useLocale();
  const cancel = useMutateData<void, void>(projectWorkflowEndpoint(projectId, `runs/${encodeURIComponent(runId)}/cancel`));
  const cancelAction = useAsyncAction(
    async () => { await cancel.mutateAsync(); },
    {
      successMessage: t('workflow.definitions.detail.runCancelled', undefined, 'Run cancelled'),
      fallbackError: t('workflow.definitions.detail.cancelFailed', undefined, 'Failed to cancel run'),
      onSuccess,
    },
  );
  return (
    <UIButton
      variant="link"
      size="small"
      danger
      icon={<UIIcon name="StopOutlined" />}
      loading={cancelAction.isPending || cancel.isLoading}
      onClick={(e) => {
        e.stopPropagation();
        void cancelAction.run();
      }}
    >
      {t('workflow.actions.cancel', undefined, 'Cancel')}
    </UIButton>
  );
}

export default function WorkflowDefinitionDetail() {
  const { locale, t } = useLocale();
  const { formatDate } = useFormatters();
  useShellBack({ to: '/p/workflows/definitions', label: t('workflow.actions.backToDefinitions', undefined, 'Back to Definitions') });
  const translateStatus = (status: string) => {
    const key = STATUS_LABEL_KEYS[status];
    const fallback = formatStatusLabel(status);
    return key ? t(key, undefined, fallback) : fallback;
  };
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

  const latestRunId = runsData?.runs?.[0]?.id ?? '';
  const { data: latestRunData } = useData<{ run: WorkflowRun }>(
    latestRunId ? projectWorkflowEndpoint(projectId, `runs/${encodeURIComponent(latestRunId)}`) : '',
    { enabled: Boolean(latestRunId && hasProjects) },
  );
  const latestRun = latestRunData?.run ?? (latestRunData as unknown as WorkflowRun | undefined);
  const previewJobs = latestRun && Array.isArray(latestRun.jobs) ? latestRun.jobs : [];

  const runWorkflowMutation = useMutateData<Record<string, unknown>, { runId: string }>(
    projectWorkflowEndpoint(projectId, `workflows/${encodeURIComponent(workflowId)}/runs`),
  );


  const runsColumns = [
    {
      title: t('workflow.definitions.columns.runId', undefined, 'Run ID'),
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
      title: t('workflow.definitions.columns.status', undefined, 'Status'),
      dataIndex: 'status',
      key: 'status',
      width: 140,
      render: (status: string) => (
        <UIStatusMark tone={STATUS_TONES[status] ?? 'default'} label={translateStatus(status)} />
      ),
    },
    {
      title: t('workflow.definitions.columns.triggeredBy', undefined, 'Triggered By'),
      dataIndex: 'trigger',
      key: 'user',
      width: 160,
      render: (trigger?: { user?: string }) => (
        <UITypographyText className="typo-caption text-secondary">{trigger?.user ?? '-'}</UITypographyText>
      ),
    },
    {
      title: t('workflow.definitions.columns.startedAt', undefined, 'Started At'),
      dataIndex: 'startedAt',
      key: 'startedAt',
      width: 160,
      render: (date?: string) => (
        <UITooltip title={date ? new Date(date).toISOString() : undefined}>
          <span className={styles.cellTabular}>
            {formatWorkflowDate(formatDate, date)}
          </span>
        </UITooltip>
      ),
    },
    {
      title: t('workflow.definitions.columns.duration', undefined, 'Duration'),
      dataIndex: 'durationMs',
      key: 'durationMs',
      width: 100,
      render: (ms?: number) => (
        <span className={styles.cellTabular}>{formatDuration(ms, locale)}</span>
      ),
    },
    {
      title: t('workflow.definitions.columns.actions', undefined, 'Actions'),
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
          description={t('workflow.definitions.detail.notFound', { workflowId }, `Workflow "${workflowId}" not found`)}
          action={
            <UIButton onClick={() => navigate('/p/workflows/definitions')}>{t('workflow.actions.backToDefinitions', undefined, 'Back to Definitions')}</UIButton>
          }
        />
      </UIPage>
    );
  }

  const sourceKind = workflowDef.source === 'manifest' || workflowDef.source === 'plugin' ? 'plugin' : 'standalone';
  const sourceLabel = sourceKind === 'plugin'
    ? t('workflow.source.plugin', undefined, 'Plugin')
    : t('workflow.source.standalone', undefined, 'Standalone');
  const redundantTags = new Set(
    [
      sourceKind,
      workflowDef.source,
      sourceLabel,
      workflowDef.pluginId,
    ]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.trim().toLowerCase()),
  );
  const uniqueTags = (workflowDef.tags ?? []).filter((tag) => !redundantTags.has(tag.trim().toLowerCase()));

  return (
    <UIPage>
      {contextHolder}
      <UIPageHeader
        title={workflowDef.name}
        description={workflowDef.description?.trim() === workflowDef.name.trim() ? undefined : workflowDef.description}
        breadcrumbs={[
          { title: t('workflow.breadcrumbs.home', undefined, 'Home'), href: '/' },
          { title: t('workflow.breadcrumbs.workflows', undefined, 'Workflows'), href: '/p/workflows/runs' },
          { title: t('workflow.breadcrumbs.definitions', undefined, 'Definitions'), href: '/p/workflows/definitions' },
          { title: workflowDef.name },
        ]}
        actions={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <UIButton
            variant="primary"
            icon={<UIIcon name="PlayCircleOutlined" />}
            onClick={() => setRunModalOpen(true)}
          >
            {t('workflow.actions.run', undefined, 'Run')}
          </UIButton>
          </div>
        }
      />

      <div className={styles.definitionMeta}>
        {workflowDef.status && (
          <UIStatusMark
            tone={workflowDef.status === 'active' ? 'success' : workflowDef.status === 'inactive' ? 'default' : 'warning'}
            label={translateStatus(String(workflowDef.status))}
          />
        )}
        <UITypographyText code copyable className="typo-caption text-tertiary" title={workflowDef.id}>{workflowDef.id}</UITypographyText>
        <UITypographyText className="typo-caption text-secondary">{sourceLabel}</UITypographyText>
        {workflowDef.pluginId && (
          <UITypographyText className="typo-caption text-tertiary">{workflowDef.pluginId}</UITypographyText>
        )}
        {workflowDef.version && <UITypographyText className="typo-caption text-tertiary">v{workflowDef.version}</UITypographyText>}
        {uniqueTags.length > 0 && (
          <>
            <span style={{ width: 1, height: 14, background: 'var(--border-hairline, var(--border-primary))' }} />
            <UISpace className="gap-tight">
              {uniqueTags.map((tag) => (
                <UITypographyText key={tag} className="typo-caption text-secondary">{tag}</UITypographyText>
              ))}
            </UISpace>
          </>
        )}
      </div>

      <section aria-labelledby="workflow-preview-heading" className={styles.definitionPreview}>
        <div className={styles.sectionHeaderRow}>
          <UITypographyText id="workflow-preview-heading" className="typo-card-title">
            {t('workflow.definitions.detail.executionPreview', undefined, 'Execution Preview')}
          </UITypographyText>
          {previewJobs.length > 0 && (
            <UITypographyText className="typo-caption text-tertiary">
              {t('workflow.definitions.detail.executionPreviewNote', undefined, 'Based on latest run')}
            </UITypographyText>
          )}
        </div>
        {previewJobs.length === 0 ? (
          <UITypographyText className="typo-caption text-secondary">
            {t('workflow.definitions.detail.executionPreviewEmpty', undefined, 'No steps recorded yet. Run this workflow to inspect its phases and steps.')}
          </UITypographyText>
        ) : (
          <div className={styles.previewList}>
            {previewJobs.map((job) => (
              <div className={styles.previewPhase} key={job.id}>
                <div className={styles.previewPhaseHeader}>
                  <span className={styles.previewPhaseName}>{job.jobName}</span>
                  <span className={styles.previewPhaseCount}>
                    {t(
                      'workflow.jobs.selector.stepCount',
                      { count: job.steps.length },
                      `${job.steps.length} ${job.steps.length === 1 ? 'step' : 'steps'}`,
                    )}
                  </span>
                </div>
                {job.steps.length > 0 && (
                  <ol className={styles.previewSteps}>
                    {job.steps.map((step, index) => (
                      <li key={step.id} className={styles.previewStepItem}>
                        <span className={styles.previewStepIndex}>{index + 1}</span>
                        <span>{step.spec?.summary ?? step.name}</span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="workflow-inputs-heading" className={styles.definitionInputs}>
        <UITypographyText id="workflow-inputs-heading" className="typo-card-title" style={{ display: 'block', marginBottom: 8 }}>{t('workflow.definitions.detail.inputs', undefined, 'Inputs')}</UITypographyText>
        {Object.entries(workflowDef.inputs ?? {}).length === 0
          ? <UITypographyText className="typo-caption text-secondary">{t('workflow.definitions.detail.noDeclaredInputs', undefined, 'No declared inputs')}</UITypographyText>
          : Object.entries(workflowDef.inputs ?? {}).map(([name, input]) => (
            <div className={styles.inputRow} key={name}>
              <div>
                <UITypographyText className="typo-body" strong>{name}</UITypographyText>
                <UITypographyText className="typo-caption text-tertiary" style={{ marginLeft: 8 }}>{input.type}{input.required ? t('workflow.definitions.detail.requiredSuffix', undefined, ' · required') : ''}</UITypographyText>
              </div>
              <UITypographyText className="typo-caption text-secondary">
                {input.description ?? (input.default === undefined
                  ? '—'
                  : t(
                      'workflow.definitions.detail.defaultValue',
                      { value: typeof input.default === 'string' ? input.default : JSON.stringify(input.default) },
                      `Default: ${typeof input.default === 'string' ? input.default : JSON.stringify(input.default)}`,
                    ))}
              </UITypographyText>
            </div>
          ))}
      </section>

      <section>
        <UITypographyText className="typo-card-title" style={{ display: 'block', marginBottom: 8 }}>{t('workflow.definitions.detail.recentRuns', undefined, 'Recent Runs')}</UITypographyText>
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
