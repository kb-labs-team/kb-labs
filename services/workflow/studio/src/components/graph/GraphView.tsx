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
  const [selectedJobId, setSelectedJobId] = useState(run.jobs?.[0]?.id ?? '');
  const jobIndex = Math.max(0, run.jobs?.findIndex((job) => job.id === selectedJobId) ?? 0);
  const job = run.jobs?.[jobIndex];
  const { nodes, edges } = useWorkflowGraph(run, jobIndex);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null);
  const selected = job?.steps.find((step) => step.id === selectedStepId) ?? null;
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

  if (!job?.steps.length) {
    return (
      <div style={{ padding: '24px 0', color: 'var(--text-tertiary)', fontSize: 14 }}>
        {t('workflow.runDetail.noExecutionData', undefined, 'No execution data yet.')}
      </div>
    );
  }

  const stepIdFromNode = (nodeId: string) => nodeId.replace(/^step:/, '');

  const activateNode = (nodeId: string) => {
    const stepId = stepIdFromNode(nodeId);
    const step = job.steps.find((s) => s.id === stepId);
    if (step) {
      setSelectedStepId(step.id);
      setDetailsOpen(true);
    }
  };

  const stepEvents = events.filter(
    (e) => e.stepId === selected?.id && (!e.jobId || e.jobId === selected?.jobId),
  );
  const hasArcs = edges.some(
    (e) => e.data?.kind === 'restartFrom' || e.data?.kind === 'skipTo',
  );

  return (
    <div style={{ position: 'relative', marginTop: 14 }}>
      {run.jobs?.length > 1 && (
        <JobSelector
          jobs={run.jobs}
          selectedJobId={job?.id ?? ''}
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
        key={job.id}
        className={styles.canvas}
        role="region"
        aria-label={t(
          'workflow.graph.regionAria',
          { jobName: job.jobName },
          `Execution graph for ${job.jobName}`,
        )}
        tabIndex={0}
        onKeyDownCapture={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') {
            return;
          }
          const node = (event.target as HTMLElement).closest<HTMLElement>('.react-flow__node');
          if (!node?.dataset.id) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          activateNode(node.dataset.id);
        }}
        style={{
          border: '1px solid var(--border-primary)',
          borderRadius: 8,
          overflow: 'hidden',
          background: 'var(--bg-primary)',
        }}
      >
        <UIGraphCanvas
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
          fitKey={job.id}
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
              { jobName: job.jobName },
              `Execution graph for ${job.jobName}`,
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
