/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-definitions-page
 * Workflow definitions catalog.
 */

import * as React from 'react';
import { useData, useMutateData } from '@kb-labs/studio-hooks';
import { Link, useNavigate } from 'react-router-dom';
import {
  UITable, UISpace, UITypographyText, UIButton, UIIcon, UIInput,
  UIPage, UIPageHeader,
} from '@kb-labs/studio-ui-kit';
import type { WorkflowInfo } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { RunWorkflowModal } from '../components/RunWorkflowModal';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './workflow-collections.module.css';

export default function WorkflowsDefinitions() {
  const navigate = useNavigate();
  const [runModalWorkflow, setRunModalWorkflow] = React.useState<WorkflowInfo | null>(null);
  const [query, setQuery] = React.useState('');
  const { projectId: selectedProjectId } = useProjectContext();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);
  const { data: workflowsData, isLoading } = useData<{ workflows: WorkflowInfo[] }>(projectWorkflowEndpoint(projectId, 'workflows'), {
    params: { limit: 100 }, enabled: hasProjects,
  });
  const runWorkflowMutation = useMutateData<{ workflowId: string; input: Record<string, unknown> }, { runId: string }>(
    (params) => projectWorkflowEndpoint(projectId, `workflows/${encodeURIComponent(params.workflowId)}/runs`),
    { mapBody: (params) => ({ inputs: params.input }) },
  );
  const workflows = workflowsData?.workflows ?? [];
  const normalizedQuery = query.trim().toLowerCase();
  const visibleWorkflows = workflows.filter((workflow) =>
    `${workflow.name} ${workflow.id} ${workflow.description ?? ''} ${workflow.pluginId ?? ''}`.toLowerCase().includes(normalizedQuery));

  const columns = [
    {
      title: 'Workflow', dataIndex: 'name', key: 'name', width: 390,
      render: (name: string, workflow: WorkflowInfo) => (
        <div>
          <Link className={styles.workflowNameLink} to={`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`} onClick={(event) => event.stopPropagation()}>{name}</Link>
          {workflow.description && workflow.description.trim() !== name.trim() && <UITypographyText className="typo-caption text-secondary" style={{ display: 'block' }}>{workflow.description}</UITypographyText>}
          <UITypographyText className="typo-caption text-tertiary" code title={workflow.id} style={{ display: 'block', overflowWrap: 'anywhere' }}>{workflow.id}</UITypographyText>
        </div>
      ),
    },
    {
      title: 'Source', dataIndex: 'source', key: 'source', width: 200,
      render: (source: WorkflowInfo['source'], workflow: WorkflowInfo) => (
        <UISpace direction="vertical" className="gap-tight">
          <UITypographyText className="typo-caption text-secondary">{source === 'manifest' || source === 'plugin' ? 'Plugin' : 'Standalone'}</UITypographyText>
          {workflow.pluginId && <UITypographyText className="typo-caption text-tertiary">{workflow.pluginId}</UITypographyText>}
          {workflow.version && <UITypographyText className="typo-caption text-tertiary">v{workflow.version}</UITypographyText>}
        </UISpace>
      ),
    },
    {
      title: 'Status', dataIndex: 'status', key: 'status', width: 110,
      render: (status?: WorkflowInfo['status']) => status ? <UITypographyText className="typo-caption text-secondary">{status}</UITypographyText> : null,
    },
    {
      title: 'Actions', key: 'actions', width: 150,
      render: (_: unknown, workflow: WorkflowInfo) => (
        <UISpace className="gap-tight">
          <UIButton variant="link" size="small" icon={<UIIcon name="PlayCircleOutlined" />} onClick={(event) => {
            event.stopPropagation(); setRunModalWorkflow(workflow);
          }}>Run</UIButton>
        </UISpace>
      ),
    },
  ];

  return (
    <UIPage width="full">
      <UIPageHeader title="Workflow Definitions" description="Find a workflow, inspect its inputs and run it in this project."
        breadcrumbs={[{ title: 'Home', href: '/' }, { title: 'Workflows', href: '/p/workflows/runs' }, { title: 'Definitions' }]} />
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
        <UIInput aria-label="Search workflows" placeholder="Search workflows" value={query} onChange={(value) => setQuery(value)} style={{ width: 320, maxWidth: '100%' }} />
        <UITypographyText className="typo-caption text-secondary">{visibleWorkflows.length} workflows</UITypographyText>
      </div>
      <UITable dataSource={visibleWorkflows} columns={columns} loading={isLoading} rowKey="id" scroll={{ x: 820 }} pagination={false}
        onRow={(workflow: WorkflowInfo) => ({ onClick: () => navigate(`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`) })} />
      <RunWorkflowModal open={!!runModalWorkflow} workflow={runModalWorkflow}
        onClose={() => setRunModalWorkflow(null)} onRun={async (workflowId, input) => {
          const result = await runWorkflowMutation.mutateAsync({ workflowId, input });
          navigate(`/p/workflows/runs/${encodeURIComponent(result.runId)}`, { state: { workflowName: runModalWorkflow?.name ?? workflowId } });
        }} />
    </UIPage>
  );
}
