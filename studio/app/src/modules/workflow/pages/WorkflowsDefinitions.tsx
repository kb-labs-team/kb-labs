/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-definitions-page
 * Workflow definitions catalog.
 */

import * as React from 'react';
import { useData, useMutateData, useLocale } from '@kb-labs/studio-hooks';
import { Link, useNavigate } from 'react-router-dom';
import {
  UITable, UITypographyText, UIButton, UIIcon, UIInput,
  UIPage, UIPageHeader, UIStatusMark,
} from '@kb-labs/studio-ui-kit';
import type { WorkflowInfo } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { RunWorkflowModal } from '../components/RunWorkflowModal';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './workflow-collections.module.css';

const STATUS_LABEL_KEYS: Record<string, string> = {
  active: 'workflow.status.active',
  inactive: 'workflow.status.inactive',
  pending: 'workflow.status.pending',
};

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1).toLowerCase() : value;
}

export default function WorkflowsDefinitions() {
  const { t } = useLocale();
  const navigate = useNavigate();
  const translateStatus = (status: string) => {
    const key = STATUS_LABEL_KEYS[status];
    const fallback = capitalize(status);
    return key ? t(key, undefined, fallback) : fallback;
  };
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
      title: t('workflow.definitions.columns.workflow', undefined, 'Workflow'), dataIndex: 'name', key: 'name', width: 400,
      render: (name: string, workflow: WorkflowInfo) => {
        const desc = workflow.description?.trim();
        const showDesc = Boolean(desc && desc !== name.trim());
        return (
          <div>
            <Link
              className={styles.workflowNameLink}
              to={`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`}
              onClick={(event) => event.stopPropagation()}
            >
              {name}
            </Link>
            {showDesc && <div className={styles.cellSecondary}>{desc}</div>}
            <div className={styles.cellMonoMuted} title={workflow.id}>{workflow.id}</div>
          </div>
        );
      },
    },
    {
      title: t('workflow.definitions.columns.source', undefined, 'Source'), dataIndex: 'source', key: 'source', width: 240,
      render: (source: WorkflowInfo['source'], workflow: WorkflowInfo) => {
        const kind = source === 'manifest' || source === 'plugin' ? t('workflow.source.plugin', undefined, 'Plugin') : t('workflow.source.standalone', undefined, 'Standalone');
        return (
          <div className={styles.cellInlineMeta}>
            <span>{kind}</span>
            {workflow.pluginId && <span className={styles.cellMuted}>· {workflow.pluginId}</span>}
            {workflow.version && <span className={styles.cellMuted}>· v{workflow.version}</span>}
          </div>
        );
      },
    },
    {
      title: t('workflow.definitions.columns.status', undefined, 'Status'), dataIndex: 'status', key: 'status', width: 120,
      render: (status?: WorkflowInfo['status']) => status ? (
        <UIStatusMark
          tone={status === 'active' ? 'success' : status === 'inactive' ? 'default' : 'warning'}
          label={translateStatus(String(status))}
        />
      ) : null,
    },
    {
      title: '', key: 'actions', width: 100, align: 'right' as const,
      render: (_: unknown, workflow: WorkflowInfo) => (
        <UIButton
          variant="default"
          size="small"
          icon={<UIIcon name="PlayCircleOutlined" size="sm" />}
          onClick={(event) => {
            event.stopPropagation();
            setRunModalWorkflow(workflow);
          }}
        >
          {t('workflow.actions.run', undefined, 'Run')}
        </UIButton>
      ),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader title={t('workflow.definitions.title', undefined, 'Workflow Definitions')} description={t('workflow.definitions.description', undefined, 'Find a workflow, inspect its inputs and run it in this project.')}
        breadcrumbs={[
          { title: t('workflow.breadcrumbs.home', undefined, 'Home'), href: '/' },
          { title: t('workflow.breadcrumbs.workflows', undefined, 'Workflows'), href: '/p/workflows/runs' },
          { title: t('workflow.breadcrumbs.definitions', undefined, 'Definitions') },
        ]} />
      <div className={styles.toolbar}>
        <UIInput aria-label={t('workflow.definitions.searchLabel', undefined, 'Search workflows')} placeholder={t('workflow.definitions.searchPlaceholder', undefined, 'Search workflows')} value={query} onChange={(value) => setQuery(value)} style={{ flex: '1 1 220px', maxWidth: 340, minWidth: 0 }} allowClear />
        <UITypographyText className="typo-caption text-tertiary" style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', flexShrink: 0 }}>
          {t(
            'workflow.definitions.count',
            { count: visibleWorkflows.length },
            `${visibleWorkflows.length} ${visibleWorkflows.length === 1 ? 'workflow' : 'workflows'}`,
          )}
        </UITypographyText>
      </div>
      <UITable dataSource={visibleWorkflows} columns={columns} loading={isLoading} rowKey="id" scroll={{ x: 780 }} pagination={false}
        mobileCardRender={(workflow: WorkflowInfo) => {
          const desc = workflow.description?.trim();
          const showDesc = Boolean(desc && desc !== workflow.name.trim());
          return (
            <div
              className={`${styles.mobileCard} ${styles.mobileCardClickable}`}
              onClick={() => navigate(`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`)}
            >
              <div className={styles.mobileCardHeader}>
                <Link
                  className={styles.workflowNameLink}
                  to={`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`}
                  onClick={(event) => event.stopPropagation()}
                >
                  {workflow.name}
                </Link>
                <UIButton
                  size="small"
                  variant="primary"
                  icon={<UIIcon name="PlayCircleOutlined" size="sm" />}
                  onClick={(event) => {
                    event.stopPropagation();
                    setRunModalWorkflow(workflow);
                  }}
                >
                  {t('workflow.actions.run', undefined, 'Run')}
                </UIButton>
              </div>
              {showDesc && <div className={styles.mobileCardDesc}>{desc}</div>}
              <div className={styles.mobileCardCode}>{workflow.id}</div>
              <div className={styles.mobileCardMeta}>
                <span>{workflow.source === 'manifest' || workflow.source === 'plugin' ? t('workflow.source.plugin', undefined, 'Plugin') : t('workflow.source.standalone', undefined, 'Standalone')}</span>
                {workflow.pluginId && <span>· {workflow.pluginId}</span>}
                {workflow.version && <span>· v{workflow.version}</span>}
                {workflow.status && <span>· {translateStatus(String(workflow.status))}</span>}
              </div>
            </div>
          );
        }}
        onRow={(workflow: WorkflowInfo) => ({ onClick: () => navigate(`/p/workflows/definitions/${encodeURIComponent(workflow.id)}`) })} />
      <RunWorkflowModal open={!!runModalWorkflow} workflow={runModalWorkflow}
        onClose={() => setRunModalWorkflow(null)} onRun={async (workflowId, input) => {
          const result = await runWorkflowMutation.mutateAsync({ workflowId, input });
          navigate(`/p/workflows/runs/${encodeURIComponent(result.runId)}`, { state: { workflowName: runModalWorkflow?.name ?? workflowId } });
        }} />
    </UIPage>
  );
}
