import { useWorkflowStudioI18n } from '../i18n/messages';
/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-runs-page
 * All workflow runs list — Triage / Board / Table views
 */

import { useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  UIAlert, UIButton, UIEmptyState, UISegmented, UISelect, UISkeleton, UIIcon, useUIMessage } from '@kb-labs/sdk/studio';
import { useData, useMutateData } from '@kb-labs/sdk/studio';
import type { WorkflowRun, WorkflowInfo } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { UIPage, UIPageHeader } from '@kb-labs/sdk/studio';
import { ViewModeSelector } from '../components/shared/ViewModeSelector';
import { TriageView } from '../components/triage/TriageView';
import { BoardView } from '../components/board/BoardView';
import { TableView } from '../components/table/TableView';
import { RunWorkflowModal } from '../components/RunWorkflowModal';
import { deriveEffectiveRunStatus, isSystemWorkflowRun } from '../components/shared/workflow-presentation';
import { useProjectScope } from '@kb-labs/sdk/studio';

type ViewMode = 'triage' | 'board' | 'table';
type RunScope = 'all' | 'user' | 'system';

export default function WorkflowsRuns() {
  const { t } = useWorkflowStudioI18n();
  const navigate = useNavigate();
  const [messageApi, contextHolder] = useUIMessage();
  const views = {
    triage: { label: t('workflow.views.triage', undefined, 'Triage') },
    board:  { label: t('workflow.views.board', undefined, 'Board') },
    table:  { label: t('workflow.views.table', undefined, 'Table') } };
  const [viewMode, setViewMode] = useState<ViewMode>('triage');
  const [scope, setScope] = useState<RunScope>('all');
  const [filters, setFilters] = useState<{ limit: number; status?: string }>({ limit: 50 });
  const [runModalOpen, setRunModalOpen] = useState(false);
  const selectedProjectId = useProjectScope();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);

  const { data, isLoading, error, refetch } = useData<{ runs: WorkflowRun[]; total: number }>(projectWorkflowEndpoint(projectId, 'runs'), {
    params: { limit: filters.limit, ...(filters.status && filters.status !== 'waiting_approval' ? { status: filters.status } : {}) },
    enabled: hasProjects,
    pollingMs: viewMode !== 'table' ? 5000 : undefined });
  const { data: workflowsData } = useData<{ workflows: WorkflowInfo[] }>(projectWorkflowEndpoint(projectId, 'workflows'), { params: { limit: 100 }, enabled: hasProjects });
  const runWorkflowMutation = useMutateData<{ workflowId: string; input: Record<string, unknown> }, { runId?: string } | undefined>(
    (params) => projectWorkflowEndpoint(projectId, `workflows/${encodeURIComponent(params.workflowId)}/runs`),
    { mapBody: (params) => ({ inputs: params.input }) },
  );

  const allRuns = data?.runs ?? [];
  const hasUserRuns = useMemo(() => allRuns.some((run) => !isSystemWorkflowRun(run)), [allRuns]);
  const hasSystemRuns = useMemo(() => allRuns.some((run) => isSystemWorkflowRun(run)), [allRuns]);
  const runs = useMemo(() => {
    return allRuns.filter((run) => {
      if (scope === 'user' && isSystemWorkflowRun(run)) { return false; }
      if (scope === 'system' && !isSystemWorkflowRun(run)) { return false; }
      if (filters.status === 'waiting_approval') {
        return deriveEffectiveRunStatus(run) === 'waiting_approval';
      }
      return true;
    });
  }, [allRuns, scope, filters.status]);
  const openRun = (id: string) => navigate(`/p/workflows/runs/${encodeURIComponent(id)}`, { state: { workflowName: allRuns.find(run => run.id === id)?.name } });

  return (
    <UIPage>
      {contextHolder}
      <UIPageHeader
        title={t('workflow.runs.title', undefined, 'Workflow Runs')}
        description={hasProjects ? t('workflow.runs.description', undefined, 'Workflow executions for the selected project') : t('workflow.runs.descriptionEmpty', undefined, 'Register a project to view workflow executions')}
        actions={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <ViewModeSelector views={views} current={viewMode} onChange={setViewMode} />
            <UIButton
              aria-label={t('workflow.actions.refreshRuns', undefined, 'Refresh workflow runs')}
              icon={<UIIcon name="ReloadOutlined" spin={isLoading} />}
              onClick={() => refetch()}
            />
            <UIButton
              variant="primary"
              icon={<UIIcon name="PlayCircleOutlined" />}
              onClick={() => setRunModalOpen(true)}
            >
              {t('workflow.actions.runWorkflow', undefined, 'Run Workflow')}
            </UIButton>
          </div>
        }
      />

      {/* Toolbar — one row, no labels, placeholders do the talking */}
      {hasProjects && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 'var(--spacing-section)' }}>
          {(scope !== 'all' || (hasUserRuns && hasSystemRuns)) && (
            <UISegmented
              value={scope}
              onChange={(value) => setScope(value as RunScope)}
              options={[
                { label: t('workflow.scope.all', undefined, 'All'), value: 'all' },
                { label: t('workflow.scope.user', undefined, 'My workflows'), value: 'user' },
                { label: t('workflow.scope.system', undefined, 'System'), value: 'system' },
              ]}
            />
          )}
          <UISelect
            style={{ flex: '1 1 140px', maxWidth: 220 }}
            placeholder={t('workflow.status.allStatuses', undefined, 'All statuses')}
            allowClear
            value={filters.status}
            onChange={(status) => setFilters({ ...filters, status: status as string | undefined })}
            options={[
              { label: t('workflow.status.waitingApproval', undefined, 'Waiting for approval'), value: 'waiting_approval' },
              { label: t('workflow.status.running', undefined, 'Running'), value: 'running' },
              { label: t('workflow.status.success', undefined, 'Success'), value: 'success' },
              { label: t('workflow.status.failed', undefined, 'Failed'), value: 'failed' },
              { label: t('workflow.status.dlq', undefined, 'Dead Letter'), value: 'dlq' },
              { label: t('workflow.status.cancelled', undefined, 'Cancelled'), value: 'cancelled' },
              { label: t('workflow.status.queued', undefined, 'Queued'), value: 'queued' },
            ]}
          />
          <UISelect
            style={{ width: 96 }}
            value={filters.limit}
            onChange={(limit) => setFilters({ ...filters, limit: limit as number })}
            options={[
              { label: '25', value: 25 },
              { label: '50', value: 50 },
              { label: '100', value: 100 },
              { label: '200', value: 200 },
            ]}
          />
        </div>
      )}

      {/* States & View */}
      {!hasProjects && (
        <UIEmptyState
          description={t('workflow.runs.descriptionEmpty', undefined, 'Register a project to view workflow executions')}
        />
      )}
      {hasProjects && error && (
        <UIAlert
          variant="error"
          message={t('workflow.runs.loadError', undefined, 'Failed to load workflow runs')}
          description={error.message}
          showIcon
          style={data ? { marginBottom: 'var(--spacing-3, 12px)' } : undefined}
          action={
            <UIButton size="small" onClick={() => void refetch()}>
              {t('workflow.actions.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      )}
      {hasProjects && !(error && !data) && (
        <>
          {isLoading && !data && viewMode !== 'table' && (
            <UISkeleton active lines={5} />
          )}
          {!(isLoading && !data && viewMode !== 'table') && viewMode === 'triage' && (
            <TriageView
              runs={runs}
              loading={isLoading}
              error={error}
              onRetry={() => void refetch()}
              onRunClick={openRun}
            />
          )}
          {!(isLoading && !data && viewMode !== 'table') && viewMode === 'board' && (
            <BoardView runs={runs} onRunClick={openRun} />
          )}
          {viewMode === 'table' && (
            <TableView runs={runs} loading={isLoading} onRunClick={openRun} />
          )}
        </>
      )}

      <RunWorkflowModal
        open={runModalOpen}
        workflows={workflowsData?.workflows ?? []}
        onClose={() => setRunModalOpen(false)}
        onRun={async (workflowId, input) => {
          const result = await runWorkflowMutation.mutateAsync({ workflowId, input });
          if (!result || typeof result.runId !== 'string' || result.runId.trim().length === 0) {
            const msg = t(
              'workflow.definitions.detail.missingRunId',
              undefined,
              'Workflow started, but no run ID was returned.',
            );
            messageApi.error(msg);
            throw new Error(msg);
          }
          const workflowName = workflowsData?.workflows.find((workflow) => workflow.id === workflowId)?.name ?? workflowId;
          navigate(`/p/workflows/runs/${encodeURIComponent(result.runId.trim())}`, { state: { workflowName } });
        }}
      />
    </UIPage>
  );
}
