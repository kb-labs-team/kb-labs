/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-runs-page
 * All workflow runs list — Triage / Board / Table views
 */

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  UIButton, UISelect, UIIcon } from '@kb-labs/studio-ui-kit';
import { useData, useMutateData, useLocale } from '@kb-labs/studio-hooks';
import type { WorkflowRun, WorkflowInfo } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { ViewModeSelector } from '../components/shared/ViewModeSelector';
import { TriageView } from '../components/triage/TriageView';
import { BoardView } from '../components/board/BoardView';
import { TableView } from '../components/table/TableView';
import { RunWorkflowModal } from '../components/RunWorkflowModal';
import { useProjectContext } from '@/providers/project-context-provider';

type ViewMode = 'triage' | 'board' | 'table';

export default function WorkflowsRuns() {
  const { t } = useLocale();
  const navigate = useNavigate();
  const views = {
    triage: { label: t('workflow.views.triage', undefined, 'Triage') },
    board:  { label: t('workflow.views.board', undefined, 'Board') },
    table:  { label: t('workflow.views.table', undefined, 'Table') },
  };
  const [viewMode, setViewMode] = useState<ViewMode>('triage');
  const [filters, setFilters] = useState<{ limit: number; status?: string }>({ limit: 50 });
  const [runModalOpen, setRunModalOpen] = useState(false);
  const { projectId: selectedProjectId } = useProjectContext();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);

  const { data, isLoading, refetch } = useData<{ runs: WorkflowRun[]; total: number }>(projectWorkflowEndpoint(projectId, 'runs'), {
    params: { limit: filters.limit, ...(filters.status ? { status: filters.status } : {}) },
    enabled: hasProjects,
    pollingMs: viewMode !== 'table' ? 5000 : undefined,
  });
  const { data: workflowsData } = useData<{ workflows: WorkflowInfo[] }>(projectWorkflowEndpoint(projectId, 'workflows'), { params: { limit: 100 }, enabled: hasProjects });
  const runWorkflowMutation = useMutateData<{ workflowId: string; input: Record<string, unknown> }, { runId: string }>(
    (params) => projectWorkflowEndpoint(projectId, `workflows/${encodeURIComponent(params.workflowId)}/runs`),
    { mapBody: (params) => ({ inputs: params.input }) },
  );


  const runs = data?.runs ?? [];
  const openRun = (id: string) => navigate(`/p/workflows/runs/${encodeURIComponent(id)}`, { state: { workflowName: runs.find(run => run.id === id)?.name } });

  return (
    <UIPage>
      <UIPageHeader
        title={t('workflow.runs.title', undefined, 'Workflow Runs')}
        description={hasProjects ? t('workflow.runs.description', undefined, 'Workflow executions for the selected project') : t('workflow.runs.descriptionEmpty', undefined, 'Register a project to view workflow executions')}
        breadcrumbs={[
          { title: t('workflow.breadcrumbs.home', undefined, 'Home'), href: '/' },
          { title: t('workflow.breadcrumbs.workflows', undefined, 'Workflows'), href: '/p/workflows/runs' },
          { title: t('workflow.breadcrumbs.runs', undefined, 'Runs') },
        ]}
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
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 'var(--spacing-section)' }}>
        <UISelect
          style={{ flex: '1 1 140px', maxWidth: 220 }}
          placeholder={t('workflow.status.allStatuses', undefined, 'All statuses')}
          allowClear
          value={filters.status}
          onChange={(status) => setFilters({ ...filters, status: status as string | undefined })}
          options={[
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

      {/* View */}
      {viewMode === 'triage' && (
        <TriageView runs={runs} onRunClick={openRun} />
      )}
      {viewMode === 'board' && (
        <BoardView runs={runs} onRunClick={openRun} />
      )}
      {viewMode === 'table' && (
        <TableView runs={runs} loading={isLoading} onRunClick={openRun} />
      )}

      <RunWorkflowModal
        open={runModalOpen}
        workflows={workflowsData?.workflows ?? []}
        onClose={() => setRunModalOpen(false)}
        onRun={async (workflowId, input) => {
          const result = await runWorkflowMutation.mutateAsync({ workflowId, input });
          const workflowName = workflowsData?.workflows.find((workflow) => workflow.id === workflowId)?.name ?? workflowId;
          navigate(`/p/workflows/runs/${encodeURIComponent(result.runId)}`, { state: { workflowName } });
        }}
      />
    </UIPage>
  );
}
