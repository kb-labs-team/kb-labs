import { useWorkflowStudioI18n } from '../i18n/messages';
/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflow-definition-page
 * Workflow definition detail page with recent runs
 */

import * as React from 'react';
import { useMutateData, useData, useFormatters, useShellBack } from '@kb-labs/sdk/studio';
import { useParams, useNavigate } from 'react-router-dom';
import {
  StudioApiError,
  UIAlert, UISkeleton, UISpace, UITypographyText, UITable, UIButton, UICopyButton, UIIcon, UIEmptyState, UIStatusMark,
  useAsyncAction,
  type UIStatusMarkTone, useUIMessage } from '@kb-labs/sdk/studio';
import { UIPage, UIPageHeader } from '@kb-labs/sdk/studio';
import type { WorkflowRunInfo, WorkflowInfo, WorkflowRun } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { RunWorkflowModal } from '../components/RunWorkflowModal';
import { formatWorkflowDate } from '../components/shared/format-date';
import { formatWorkflowDuration } from '../components/shared/format-duration';
import { formatShortRunId, presentWorkflowIdentity } from '../components/shared/workflow-presentation';
import { createWorkflowAuthoringClient } from '../api/authoring-client';
import { analyzeWorkflowSourceClient, projectWorkflowGraphClient } from '../graph/layout';
import { useProjectScope } from '@kb-labs/sdk/studio';
import styles from './workflow-collections.module.css';

const STATUS_TONES: Record<string, UIStatusMarkTone> = {
  queued: 'default',
  running: 'info',
  success: 'success',
  failed: 'error',
  cancelled: 'warning',
  skipped: 'default',
  waiting_approval: 'warning' };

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
  pending: 'workflow.status.pending' };

function formatStatusLabel(status: string): string {
  return status
    .split('_')
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : part))
    .join(' ');
}

function formatDuration(ms: number | undefined, locale: string) {
  return ms ? (formatWorkflowDuration(ms, locale, { decimals: true }) ?? '—') : '—';
}

function isWorkflowRunLike(value: unknown): value is WorkflowRun {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'jobs' in value &&
    Array.isArray(value.jobs)
  );
}

function extractLatestRun(payload: unknown): WorkflowRun | null {
  if (typeof payload === 'object' && payload !== null && 'run' in payload && isWorkflowRunLike(payload.run)) {
    return payload.run;
  }
  return isWorkflowRunLike(payload) ? payload : null;
}

function CancelRunButton({ projectId, runId, onSuccess }: { projectId: string; runId: string; onSuccess: () => void }) {
  const { t } = useWorkflowStudioI18n();
  const cancel = useMutateData<void, void>(projectWorkflowEndpoint(projectId, `runs/${encodeURIComponent(runId)}/cancel`));
  const cancelAction = useAsyncAction(
    async () => { await cancel.mutateAsync(); },
    {
      successMessage: t('workflow.definitions.detail.runCancelled', undefined, 'Run cancelled'),
      fallbackError: t('workflow.definitions.detail.cancelFailed', undefined, 'Failed to cancel run'),
      onSuccess },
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

interface StaticPreviewJob {
  id: string;
  jobName: string;
  steps: Array<{ id: string; name: string }>;
}

interface StaticPreviewState {
  scopeKey: string;
  jobs: StaticPreviewJob[];
  loading: boolean;
  error: string | null;
}

export default function WorkflowDefinitionDetail() {
  const { locale, t } = useWorkflowStudioI18n();
  const tRef = React.useRef(t);
  tRef.current = t;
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
  const selectedProjectId = useProjectScope();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);
  const previewScopeKey = `${projectId}\0${workflowId}`;

  const { data: workflowDef, isLoading: workflowLoading, error: workflowError, refetch: refetchWorkflow } = useData<WorkflowInfo>(
    projectWorkflowEndpoint(projectId, workflowId ? `workflows/${encodeURIComponent(workflowId)}` : 'workflows/__none__'),
    { enabled: !!workflowId && hasProjects },
  );

  const { data: runsData, isLoading: runsLoading, error: runsError, refetch } = useData<{ runs: WorkflowRunInfo[] }>(
    projectWorkflowEndpoint(projectId, workflowId ? `workflows/${encodeURIComponent(workflowId)}/runs` : 'workflows/__none__/runs'),
    { enabled: !!workflowId && hasProjects, pollingMs: 5000, params: { limit: 50 } },
  );

  const latestRunId = runsData?.runs?.[0]?.id ?? '';
  const {
    data: latestRunData,
    isLoading: latestRunLoading,
    error: latestRunError,
    refetch: refetchLatestRun,
  } = useData<{ run: WorkflowRun } | WorkflowRun>(
    latestRunId ? projectWorkflowEndpoint(projectId, `runs/${encodeURIComponent(latestRunId)}`) : '',
    { enabled: Boolean(latestRunId && hasProjects) },
  );
  const latestRun = extractLatestRun(latestRunData);
  const runtimePreviewJobs = latestRun ? latestRun.jobs : [];
  const isStandalone = Boolean(workflowDef && workflowDef.source !== 'manifest' && workflowDef.source !== 'plugin');

  const [staticPreview, setStaticPreview] = React.useState<StaticPreviewState>({
    scopeKey: previewScopeKey,
    jobs: [],
    loading: false,
    error: null,
  });
  const [staticPreviewRetryNonce, setStaticPreviewRetryNonce] = React.useState(0);
  const staticPreviewSeqRef = React.useRef(0);

  React.useEffect(() => {
    staticPreviewSeqRef.current += 1;
    setStaticPreview({
      scopeKey: previewScopeKey,
      jobs: [],
      loading: false,
      error: null,
    });
  }, [previewScopeKey]);

  const needsStaticPreview = Boolean(
    workflowId &&
    projectId &&
    isStandalone &&
    runtimePreviewJobs.length === 0 &&
    !(latestRunId && latestRunLoading),
  );

  React.useEffect(() => {
    if (!needsStaticPreview) {
      staticPreviewSeqRef.current += 1;
      setStaticPreview((prev) =>
        prev.scopeKey === previewScopeKey && prev.loading
          ? { ...prev, loading: false }
          : prev,
      );
      return;
    }
    const seq = ++staticPreviewSeqRef.current;
    const scopeKey = previewScopeKey;
    let cancelled = false;
    setStaticPreview({ scopeKey, jobs: [], loading: true, error: null });
    const authoringClient = createWorkflowAuthoringClient({ projectId });
    authoringClient
      .getSource(workflowId)
      .then((src) => {
        if (cancelled || seq !== staticPreviewSeqRef.current) { return; }
        const analysis = analyzeWorkflowSourceClient(src.rawYaml, workflowId);
        if (!analysis.spec) {
          setStaticPreview({
            scopeKey,
            jobs: [],
            loading: false,
            error: tRef.current(
              'workflow.definitions.detail.staticPreviewParseError',
              undefined,
              'Could not parse workflow definition preview.',
            ),
          });
          return;
        }
        const projected = projectWorkflowGraphClient(analysis.spec, workflowId, analysis.nodeLineRanges);
        const jobs = projected.jobs.map((job) => ({
          id: job.jobKey,
          jobName: job.jobKey,
          steps: projected.steps
            .filter((s) => s.jobKey === job.jobKey)
            .map((s) => ({ id: s.id, name: s.label })),
        }));
        setStaticPreview({ scopeKey, jobs, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (cancelled || seq !== staticPreviewSeqRef.current) { return; }
        setStaticPreview({
          scopeKey,
          jobs: [],
          loading: false,
          error: err instanceof Error && err.message.trim()
            ? err.message
            : tRef.current(
                'workflow.definitions.detail.staticPreviewLoadError',
                undefined,
                'Failed to load workflow definition preview.',
              ),
        });
      });
    return () => {
      cancelled = true;
      if (seq === staticPreviewSeqRef.current) {
        staticPreviewSeqRef.current += 1;
      }
    };
  }, [needsStaticPreview, workflowId, projectId, previewScopeKey, staticPreviewRetryNonce]);

  const activeStaticPreview = staticPreview.scopeKey === previewScopeKey
    ? staticPreview
    : { scopeKey: previewScopeKey, jobs: [], loading: false, error: null };

  const previewJobs = runtimePreviewJobs.length > 0
    ? runtimePreviewJobs.map((job) => ({
        id: job.id,
        jobName: job.jobName,
        steps: job.steps.map((step) => ({ id: step.id, name: step.spec?.summary ?? step.name })),
      }))
    : activeStaticPreview.jobs;
  const previewIsStatic = runtimePreviewJobs.length === 0 && activeStaticPreview.jobs.length > 0;
  const previewLoading =
    previewJobs.length === 0 &&
    ((runsLoading && !runsData) || (Boolean(latestRunId) && latestRunLoading) || activeStaticPreview.loading);
  const showLatestRunError = Boolean(latestRunId && latestRunError);
  const showStaticPreviewError = runtimePreviewJobs.length === 0 && Boolean(activeStaticPreview.error);
  const showRunsPreviewError = Boolean(runsError && previewJobs.length === 0);

  const runWorkflowMutation = useMutateData<Record<string, unknown>, { runId?: string } | undefined>(
    projectWorkflowEndpoint(projectId, `workflows/${encodeURIComponent(workflowId)}/runs`),
  );


  const runsColumns = [
    {
      title: t('workflow.definitions.columns.runId', undefined, 'Run ID'),
      dataIndex: 'id',
      key: 'id',
      width: 120,
      render: (id: string) => (
        <UITypographyText
          className="typo-caption"
          style={{ cursor: 'pointer', color: 'var(--color-link)', fontFamily: 'var(--font-mono, monospace)', whiteSpace: 'nowrap' }}
          title={id}
          onClick={(e: React.MouseEvent) => {
            e.stopPropagation();
            navigate(`/p/workflows/runs/${id}`);
          }}
        >
          {formatShortRunId(id)}
        </UITypographyText>
      ) },
    {
      title: t('workflow.definitions.columns.status', undefined, 'Status'),
      dataIndex: 'status',
      key: 'status',
      width: 140,
      render: (status: string) => (
        <UIStatusMark tone={STATUS_TONES[status] ?? 'default'} label={translateStatus(status)} />
      ) },
    {
      title: t('workflow.definitions.columns.triggeredBy', undefined, 'Triggered By'),
      dataIndex: 'trigger',
      key: 'user',
      width: 160,
      render: (trigger?: { user?: string }) => (
        <UITypographyText className="typo-caption text-secondary">{trigger?.user ?? '-'}</UITypographyText>
      ) },
    {
      title: t('workflow.definitions.columns.startedAt', undefined, 'Started At'),
      dataIndex: 'startedAt',
      key: 'startedAt',
      width: 160,
      render: (date?: string) => (
        <span className={styles.cellTabular} title={date ? new Date(date).toISOString() : undefined}>
          {formatWorkflowDate(formatDate, date)}
        </span>
      ) },
    {
      title: t('workflow.definitions.columns.duration', undefined, 'Duration'),
      dataIndex: 'durationMs',
      key: 'durationMs',
      width: 100,
      render: (ms?: number) => (
        <span className={styles.cellTabular}>{formatDuration(ms, locale)}</span>
      ) },
    {
      title: t('workflow.definitions.columns.actions', undefined, 'Actions'),
      key: 'actions',
      width: 100,
      fixed: 'right' as const,
      render: (_: unknown, record: WorkflowRunInfo) => {
        const canCancel = record.status === 'running' || record.status === 'queued';
        if (!canCancel) {return null;}
        return <CancelRunButton projectId={projectId} runId={record.id} onSuccess={() => void refetch()} />;
      } },
  ];

  if (!hasProjects) {
    return (
      <UIPage>
        <UIEmptyState
          description={t('workflow.definitions.descriptionEmpty', undefined, 'Select a project to view workflow definitions')}
        />
      </UIPage>
    );
  }

  if (workflowLoading && !workflowDef) {
    return (
      <UIPage>
        <UISkeleton active avatar lines={6} />
      </UIPage>
    );
  }

  const isWorkflowNotFound = workflowError instanceof StudioApiError && workflowError.status === 404;

  if (workflowError && !workflowDef && !isWorkflowNotFound) {
    return (
      <UIPage>
        <UIAlert
          variant="error"
          message={t('workflow.definitions.detail.loadError', undefined, 'Failed to load workflow definition')}
          description={workflowError.message}
          showIcon
          action={
            <UISpace>
              <UIButton size="small" onClick={() => void refetchWorkflow()}>
                {t('workflow.actions.retry', undefined, 'Retry')}
              </UIButton>
              <UIButton size="small" onClick={() => navigate('/p/workflows/definitions')}>
                {t('workflow.actions.backToDefinitions', undefined, 'Back to Definitions')}
              </UIButton>
            </UISpace>
          }
        />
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

  const defIdentity = presentWorkflowIdentity({
    id: workflowDef.id,
    name: workflowDef.name,
    description: workflowDef.description,
    source: workflowDef.source,
    pluginId: workflowDef.pluginId,
  });
  const sourceKind = workflowDef.source === 'manifest' || workflowDef.source === 'plugin' ? 'plugin' : 'standalone';
  const sourceLabel = sourceKind === 'plugin'
    ? (defIdentity.sourceBadge ?? t('workflow.source.plugin', undefined, 'Plugin'))
    : t('workflow.source.standalone', undefined, 'Standalone');
  const redundantTags = new Set(
    [
      sourceKind,
      workflowDef.source,
      sourceLabel,
      workflowDef.pluginId,
      'job',
    ]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.trim().toLowerCase()),
  );
  const uniqueTags = (workflowDef.tags ?? []).filter((tag) => !redundantTags.has(tag.trim().toLowerCase()));

  return (
    <UIPage>
      {contextHolder}
      {workflowError && (
        <UIAlert
          variant="error"
          message={t('workflow.definitions.detail.loadError', undefined, 'Failed to load workflow definition')}
          description={workflowError.message}
          showIcon
          style={{ marginBottom: 'var(--spacing-3, 12px)' }}
          action={
            <UIButton size="small" onClick={() => void refetchWorkflow()}>
              {t('workflow.actions.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      )}
      <UIPageHeader
        title={defIdentity.title}
        description={defIdentity.subtitle}
        actions={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {isStandalone && (
              <UIButton
                onClick={() => navigate(`/p/workflows/studio/${encodeURIComponent(workflowDef.id)}`)}
              >
                {t('workflow.actions.openInStudio', undefined, 'Edit in Studio')}
              </UIButton>
            )}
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
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <UITypographyText code className="typo-caption text-tertiary" title={workflowDef.id}>{workflowDef.id}</UITypographyText>
          <UICopyButton value={workflowDef.id} size="small" />
        </span>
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
          <UITypographyText id="workflow-preview-heading" style={{ fontSize: 14, fontWeight: 600 }}>
            {t('workflow.definitions.detail.executionPreview', undefined, 'Execution Preview')}
          </UITypographyText>
          {previewJobs.length > 0 && (
            <UITypographyText className="typo-caption text-tertiary">
              {previewIsStatic
                ? t('workflow.definitions.detail.executionPreviewFromYaml', undefined, 'From workflow definition')
                : t('workflow.definitions.detail.executionPreviewNote', undefined, 'Based on latest run')}
            </UITypographyText>
          )}
        </div>
        {showRunsPreviewError && (
          <UIAlert
            variant="error"
            message={t('workflow.runs.loadError', undefined, 'Failed to load workflow runs')}
            description={runsError instanceof Error ? runsError.message : String(runsError)}
            showIcon
            style={showLatestRunError || showStaticPreviewError ? { marginBottom: 'var(--spacing-3, 12px)' } : undefined}
            action={
              <UIButton size="small" onClick={() => void refetch()}>
                {t('workflow.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        )}
        {showLatestRunError && (
          <UIAlert
            variant="error"
            message={t('workflow.definitions.detail.latestRunLoadError', undefined, 'Failed to load latest run preview')}
            description={latestRunError instanceof Error ? latestRunError.message : String(latestRunError)}
            showIcon
            style={{ marginBottom: 'var(--spacing-3, 12px)' }}
            action={
              <UIButton size="small" onClick={() => void refetchLatestRun()}>
                {t('workflow.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        )}
        {showStaticPreviewError && (
          <UIAlert
            variant="error"
            message={t('workflow.definitions.detail.staticPreviewLoadError', undefined, 'Failed to load workflow definition preview.')}
            description={
              activeStaticPreview.error &&
              activeStaticPreview.error !==
                t('workflow.definitions.detail.staticPreviewLoadError', undefined, 'Failed to load workflow definition preview.')
                ? activeStaticPreview.error
                : undefined
            }
            showIcon
            style={previewJobs.length > 0 ? { marginBottom: 'var(--spacing-3, 12px)' } : undefined}
            action={
              <UIButton size="small" onClick={() => setStaticPreviewRetryNonce((n) => n + 1)}>
                {t('workflow.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        )}
        {previewLoading ? (
          <UISkeleton active lines={3} />
        ) : previewJobs.length === 0 ? (
          !showStaticPreviewError && !showLatestRunError && !showRunsPreviewError ? (
            <UITypographyText className="typo-caption text-secondary">
              {t('workflow.definitions.detail.executionPreviewEmpty', undefined, 'No steps recorded yet. Run this workflow to inspect its phases and steps.')}
            </UITypographyText>
          ) : null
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
                        <span>{step.name}</span>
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
        <UITypographyText id="workflow-inputs-heading" style={{ display: 'block', marginBottom: 8, fontSize: 14, fontWeight: 600 }}>{t('workflow.definitions.detail.inputs', undefined, 'Inputs')}</UITypographyText>
        {Object.entries(workflowDef.inputs ?? {}).length === 0
          ? <UITypographyText className="typo-caption text-secondary">{t('workflow.definitions.detail.noDeclaredInputs', undefined, 'No declared inputs')}</UITypographyText>
          : Object.entries(workflowDef.inputs ?? {}).map(([name, input]) => (
            <div className={styles.inputRow} key={name}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', whiteSpace: 'nowrap' }}>
                <UITypographyText className="typo-body" strong>{name}</UITypographyText>
                <UITypographyText className="typo-caption text-tertiary">{input.type}{input.required ? t('workflow.definitions.detail.requiredSuffix', undefined, ' · required') : ''}</UITypographyText>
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
        <UITypographyText style={{ display: 'block', marginBottom: 8, fontSize: 14, fontWeight: 600 }}>{t('workflow.definitions.detail.recentRuns', undefined, 'Recent Runs')}</UITypographyText>
        {runsError && (
          <UIAlert
            variant="error"
            message={t('workflow.runs.loadError', undefined, 'Failed to load workflow runs')}
            description={runsError.message}
            showIcon
            style={runsData ? { marginBottom: 'var(--spacing-3, 12px)' } : undefined}
            action={
              <UIButton size="small" onClick={() => void refetch()}>
                {t('workflow.actions.retry', undefined, 'Retry')}
              </UIButton>
            }
          />
        )}
        {!(runsError && !runsData) && !runsLoading && (runsData?.runs?.length ?? 0) === 0 ? (
          <UIEmptyState
            description={t('workflow.definitions.detail.noRunsYet', undefined, 'No runs yet for this workflow.')}
            action={
              <UIButton variant="default" size="small" onClick={() => setRunModalOpen(true)}>
                {t('workflow.actions.run', undefined, 'Run')}
              </UIButton>
            }
          />
        ) : !(runsError && !runsData) ? (
          <UITable
            dataSource={runsData?.runs ?? []}
            columns={runsColumns}
            loading={runsLoading}
            rowKey="id"
            pagination={{ pageSize: 20 }}
            onRow={(record: WorkflowRunInfo) => ({
              style: { cursor: 'pointer' },
              onClick: () => navigate(`/p/workflows/runs/${encodeURIComponent(record.id)}`, { state: { workflowName: workflowDef.name } }) })}
          />
        ) : null}
      </section>

      <RunWorkflowModal
        open={runModalOpen}
        workflow={workflowDef}
        onClose={() => setRunModalOpen(false)}
        onRun={async (_workflowId, input) => {
          const result = await runWorkflowMutation.mutateAsync({ inputs: input });
          if (!result || typeof result.runId !== 'string' || result.runId.trim().length === 0) {
            const msg = t(
              'workflow.definitions.detail.missingRunId',
              undefined,
              'Workflow started, but no run ID was returned.',
            );
            messageApi.error(msg);
            throw new Error(msg);
          }
          navigate(`/p/workflows/runs/${encodeURIComponent(result.runId.trim())}`, { state: { workflowName: workflowDef.name } });
        }}
      />
    </UIPage>
  );
}
