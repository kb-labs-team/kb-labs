/**
 * Graph view — node/edge visualization of a job's step control flow.
 *
 * Step level only for now (all workflows in .kb/workflows/ are single-job).
 * Node ids are namespaced (`step:<id>`) and `buildStepGraph` takes a single
 * JobRun so a future job-level DAG can be added as a second lane in this
 * same canvas without renaming anything here.
 */

import { useState, useMemo } from 'react'
import { useLocale } from '@kb-labs/studio-hooks';
import ReactFlow, { Background, BackgroundVariant, Controls, type NodeMouseHandler } from 'reactflow'
import 'reactflow/dist/style.css'
import type { WorkflowRun, StepRun } from '@kb-labs/workflow-contracts'
import type { WorkflowLogEvent } from '@kb-labs/workflow-contracts/rest-api'
import { useWorkflowGraph } from '../../hooks/use-workflow-graph'
import { StepNode } from './StepNode'
import { WorkflowEdge } from './WorkflowEdge'
import styles from './graph.module.css'
import { StepDetailDrawer } from '../pipeline/StepDetailDrawer'
import { JobSelector } from '../shared/JobSelector'

const nodeTypes = { workflowStep: StepNode }
const edgeTypes = { workflowEdge: WorkflowEdge }

interface GraphViewProps {
  run: WorkflowRun
  events: WorkflowLogEvent[]
  onApprove?: (step: StepRun) => void
}

export function GraphView({ run, events, onApprove }: GraphViewProps) {
  const { t } = useLocale()
  const [selectedJobId, setSelectedJobId] = useState(run.jobs?.[0]?.id ?? '')
  const jobIndex = Math.max(0, run.jobs?.findIndex(job => job.id === selectedJobId) ?? 0)
  const job = run.jobs?.[jobIndex]
  const { nodes, edges } = useWorkflowGraph(run, jobIndex)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const selected = job?.steps.find(step => step.id === selectedStepId) ?? null
  const [detailsOpen, setDetailsOpen] = useState(false)
  const selectableNodes = useMemo(() => nodes.map(node => ({ ...node, selected: node.data.stepRun.id === selectedStepId })), [nodes, selectedStepId])
  // Branch/loop arcs (restartFrom, skipTo) are dimmed by default — with
  // several gates in one run they'd otherwise all stack on top of each
  // other with no way to tell which arc belongs to which gate. Hovering
  // (or clicking) the gate brings just its own arcs to full opacity.
  const [focusStepId, setFocusStepId] = useState<string | null>(null)

  const styledEdges = useMemo(
    () => edges.map(e => {
      const isArc = e.data?.kind === 'restartFrom' || e.data?.kind === 'skipTo'
      const sourceStepId = e.source.replace(/^step:/, '')
      const isFocused = focusStepId !== null && sourceStepId === focusStepId
      return {
        ...e,
        type: 'workflowEdge',
        data: { ...e.data, dimmed: isArc && !isFocused },
      }
    }),
    [edges, focusStepId],
  )

  if (!job?.steps.length) {
    return <div style={{ padding: '24px 0', color: 'var(--text-tertiary)', fontSize: 14 }}>{t('workflow.runDetail.noExecutionData', undefined, 'No execution data yet.')}</div>
  }

  const stepIdFromNode = (nodeId: string) => nodeId.replace(/^step:/, '')

  const activateNode = (nodeId: string) => {
    const stepId = stepIdFromNode(nodeId)
    const step = job.steps.find(s => s.id === stepId)
    if (step) {setSelectedStepId(step.id); setDetailsOpen(true)}
  }

  const handleNodeClick: NodeMouseHandler = (_evt, node) => activateNode(node.id)

  const handleNodeMouseEnter: NodeMouseHandler = (_evt, node) => {
    setFocusStepId(stepIdFromNode(node.id))
  }

  const handleNodeMouseLeave: NodeMouseHandler = () => {
    setFocusStepId(null)
  }

  const stepEvents = events.filter(e => e.stepId === selected?.id && (!e.jobId || e.jobId === selected?.jobId))
  const hasArcs = edges.some(e => e.data?.kind === 'restartFrom' || e.data?.kind === 'skipTo')

  return (
    <div style={{ position: 'relative', marginTop: 14 }}>
      {run.jobs?.length > 1 && <JobSelector jobs={run.jobs} selectedJobId={job?.id ?? ''} onSelect={id => { setSelectedJobId(id); setSelectedStepId(null); setDetailsOpen(false) }} />}
      {hasArcs && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 16,
          fontSize: 12, color: 'var(--text-tertiary)',
          marginBottom: 8,
        }}>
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
        aria-label={t('workflow.graph.regionAria', { jobName: job.jobName }, `Execution graph for ${job.jobName}`)}
        tabIndex={0}
        onKeyDownCapture={event => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          const node = (event.target as HTMLElement).closest<HTMLElement>('.react-flow__node')
          if (!node?.dataset.id) return
          event.preventDefault()
          event.stopPropagation()
          activateNode(node.dataset.id)
        }}
        style={{
          border: '1px solid var(--border-primary)',
          borderRadius: 8,
          background: 'var(--bg-primary)',
        }}
      >
        <ReactFlow
          nodes={selectableNodes}
          edges={styledEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodeClick={handleNodeClick}
          onPaneClick={() => { setSelectedStepId(null); setDetailsOpen(false) }}
          onNodeMouseEnter={handleNodeMouseEnter}
          onNodeMouseLeave={handleNodeMouseLeave}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable
          fitView
          fitViewOptions={{ padding: 0.16, maxZoom: 1 }}
          minZoom={0.25}
          maxZoom={1}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="color-mix(in srgb, var(--text-tertiary) 18%, transparent)" />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>

      <StepDetailDrawer
        step={selected}
        events={stepEvents}
        open={detailsOpen && selected !== null}
        onClose={() => setDetailsOpen(false)}
        onApprove={
          selected?.status === 'waiting_approval' && onApprove
            ? () => { onApprove(selected); setDetailsOpen(false) }
            : undefined
        }
      />
    </div>
  )
}
