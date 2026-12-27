/**
 * Run Detail Graph view — powered by the unified `@kb-labs/sdk/studio-canvas`
 * (`UIGraphCanvas` + ELK) engine so Studio has exactly one graph renderer.
 */

import { useMemo, useState } from 'react';
import { UIGraphCanvas } from '@kb-labs/sdk/studio-canvas';
import type { WorkflowRun, StepRun } from '@kb-labs/workflow-contracts';
import type { WorkflowLogEvent } from '@kb-labs/workflow-contracts/rest-api';
import { useWorkflowStudioI18n } from '../../i18n/messages';
import { useWorkflowGraph } from '../../hooks/use-workflow-graph';
import { StepNode } from './StepNode';
import styles from './graph.module.css';
import { StepDetailDrawer } from '../pipeline/StepDetailDrawer';
import { JobSelector } from '../shared/JobSelector';

const RUN_NODE_TYPES = { workflowStep: StepNode };

interface GraphViewProps {
  run: WorkflowRun;
  events: WorkflowLogEvent[];
  onApprove?: (step: StepRun) => void;
}

export function GraphView({ run, events, onApprove }: GraphViewProps) {
  const { t } = useWorkflowStudioI18n();
  const hasMultipleJobs = (run.jobs?.length ?? 0) > 1;
  const [selectedJobId, setSelectedJobId] = useState(hasMultipleJobs ? '__all__' : (run.jobs?.[0]?.id ?? ''));
  const showAllJobs = hasMultipleJobs && selectedJobId === '__all__';
  const jobIndex = showAllJobs ? 'all' : Math.max(0, run.jobs?.findIndex((job) => job.id === selectedJobId) ?? 0);
  const job = showAllJobs ? undefined : run.jobs?.[jobIndex as number];
  const { nodes, edges } = useWorkflowGraph(run, jobIndex);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null);
  const allSteps = useMemo(() => run.jobs?.flatMap((item) => item.steps) ?? [], [run.jobs]);
  const selected = (showAllJobs ? allSteps : (job?.steps ?? [])).find((step) => step.id === selectedStepId) ?? null;
  const [detailsOpen, setDetailsOpen] = useState(false);

  const visibleEdges = useMemo(
    () =>
      edges.filter((edge) => {
        const kind = edge.data?.kind;
        if (kind === 'restartFrom' || kind === 'skipTo') {
          if (focusNodeId !== null) {
            return edge.source === focusNodeId || edge.target === focusNodeId;
          }
          if (selectedStepId !== null) {
            const selectedNode = `step:${selectedStepId}`;
            return edge.source === selectedNode || edge.target === selectedNode;
          }
        }
        return true;
      }),
    [edges, focusNodeId, selectedStepId],
  );

  const totalSteps = showAllJobs ? allSteps.length : (job?.steps.length ?? 0);
  if (totalSteps === 0) {
    return (
      <div style={{ padding: '24px 0', color: 'var(--text-tertiary)', fontSize: 14 }}>
        {t('workflow.runDetail.noExecutionData', undefined, 'No execution data yet.')}
      </div>
    );
  }

  const stepIdFromNode = (nodeId: string) => nodeId.replace(/^step:/, '');

  const activateNode = (nodeId: string) => {
    const stepId = stepIdFromNode(nodeId);
    const pool = showAllJobs ? allSteps : (job?.steps ?? []);
    const step = pool.find((s) => s.id === stepId);
    if (step) {
      setSelectedStepId(step.id);
      setDetailsOpen(true);
    }
  };

  const regionJobName = showAllJobs ? run.name : (job?.jobName ?? run.name);
  const fitKey = showAllJobs ? `all:${run.id}:${nodes.length}` : (job?.id ?? run.id);
  const isCompactSingle = !showAllJobs && totalSteps === 1;

  const stepEvents = events.filter(
    (e) => e.stepId === selected?.id && (!e.jobId || e.jobId === selected?.jobId),
  );
  const hasArcs = edges.some(
    (e) => e.data?.kind === 'restartFrom' || e.data?.kind === 'skipTo',
  );

  return (
    <div style={{ position: 'relative', marginTop: 14 }}>
      {hasMultipleJobs && (
        <JobSelector
          jobs={run.jobs}
          runStatus={run.status}
          showAllOption
          selectedJobId={selectedJobId}
          onSelect={(id) => {
            setSelectedJobId(id);
            setSelectedStepId(null);
            setDetailsOpen(false);
          }}
        />
      )}
      {hasArcs && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 16,
            fontSize: 12,
            color: 'var(--text-tertiary)',
            marginBottom: 8,
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 16, height: 0, borderTop: '1.5px solid var(--border-primary)' }} />
            {t('workflow.graph.normalPath', undefined, 'normal path')}
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 16, height: 0, borderTop: '2px dashed var(--warning)' }} />
            {t('workflow.graph.reworkLoop', undefined, '↩ rework loop (hover the gate)')}
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 16, height: 0, borderTop: '1.5px dotted var(--text-tertiary)' }} />
            {t('workflow.graph.forwardSkip', undefined, '⇥ forward skip (hover the gate)')}
          </span>
        </div>
      )}
      <div
        key={fitKey}
        className={`${styles.canvas} ${isCompactSingle ? styles.canvasCompact : ''}`}
        role="region"
        aria-label={t(
          'workflow.graph.regionAria',
          { jobName: regionJobName },
          `Execution graph for ${regionJobName}`,
        )}
        tabIndex={0}
        style={{
          border: '1px solid var(--border-primary)',
          borderRadius: 8,
          overflow: 'hidden',
          background: 'var(--bg-primary)',
        }}
      >
        <UIGraphCanvas
          className={styles.graphInner}
          nodes={nodes}
          edges={visibleEdges}
          nodeTypes={RUN_NODE_TYPES}
          selectedNodeId={selectedStepId ? `step:${selectedStepId}` : null}
          hoveredNodeId={focusNodeId}
          onNodeClick={(nodeId) => activateNode(nodeId)}
          onNodeHover={(nodeId) => setFocusNodeId(nodeId)}
          onPaneClick={() => {
            setSelectedStepId(null);
            setDetailsOpen(false);
          }}
          connectable={false}
          draggable={false}
          fitKey={fitKey}
          labels={{
            zoomOut: t('canvas.zoomOut'),
            zoomIn: t('canvas.zoomIn'),
            resetZoom: t('canvas.resetZoom'),
            fitToView: t('canvas.fitToView'),
            autoLayout: t('canvas.autoLayout'),
            directionTB: t('canvas.directionTB'),
            directionLR: t('canvas.directionLR'),
            minimapToggle: t('canvas.minimapToggle'),
            ariaLabel: t(
              'workflow.graph.regionAria',
              { jobName: regionJobName },
              `Execution graph for ${regionJobName}`,
            ),
          }}
        />
      </div>

      <StepDetailDrawer
        step={selected}
        events={stepEvents}
        open={detailsOpen && selected !== null}
        onClose={() => setDetailsOpen(false)}
        onApprove={
          selected?.status === 'waiting_approval' && onApprove
            ? () => {
                onApprove(selected);
                setDetailsOpen(false);
              }
            : undefined
        }
      />
    </div>
  );
}
