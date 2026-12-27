import { useWorkflowStudioI18n } from '../../i18n/messages';
/**
 * Polymorphic artifact viewer.
 * Routes to the appropriate sub-component based on artifact type.
 * Wrapped in an ErrorBoundary so a broken artifact never crashes the page.
 */

import { Component } from 'react'
import type { ReactNode } from 'react'
import { UIJsonViewer, UIText } from '@kb-labs/sdk/studio';
import { MarkdownViewer } from './MarkdownViewer'
import { IssuesViewer } from './IssuesViewer'
import { TableViewer } from './TableViewer'
import { DiffViewer } from './DiffViewer'
import { LogViewer } from './LogViewer'
import { LinkViewer } from './LinkViewer'
import { GalleryViewer } from './GalleryViewer'

export type ArtifactViewerType = 'markdown' | 'issues' | 'table' | 'diff' | 'log' | 'json' | 'link' | 'gallery'

export interface ArtifactViewerProps {
  type: ArtifactViewerType
  data: unknown
  label?: string
  projectId?: string
  runId?: string
  editable?: boolean
  onEdit?: (newValue: unknown) => void
}

class ArtifactErrorBoundary extends Component<{ children: ReactNode; errorText: string }, { error: Error | null }> {
  override state = { error: null as Error | null };
   
  static getDerivedStateFromError(error: Error): any { return { error }; }
  override render() {
    if (this.state.error) {
      return (
        <UIText size="xs" color="tertiary" style={{ fontStyle: 'italic' }}>
          {this.props.errorText}
        </UIText>
      )
    }
    return this.props.children
  }
}

function ArtifactViewerInner({ type, data, label, projectId, runId, editable, onEdit }: ArtifactViewerProps) {
  if (data == null) {return null}
  if (type === 'link') {return <LinkViewer data={data} label={label} />}
  if (type === 'gallery') {return <GalleryViewer data={data} label={label} projectId={projectId} runId={runId} />}
  if (type === 'markdown') {return <MarkdownViewer data={data} editable={editable} onEdit={onEdit} />}
  if (type === 'issues') {return <IssuesViewer data={data} />}
  if (type === 'table') {return <TableViewer data={data} />}
  if (type === 'diff') {return <DiffViewer data={data} />}
  if (type === 'log') {return <LogViewer data={data} />}
  if (type === 'json') {return <UIJsonViewer data={data} />}
  return null
}

export function ArtifactViewer(props: ArtifactViewerProps) {
  const { t } = useWorkflowStudioI18n();
  const label = props.label ?? t('workflow.artifacts.defaultLabel', undefined, 'Artifact')
  const errorText = t('workflow.artifacts.renderError', { label }, `${label}: render error`)
  return (
    <ArtifactErrorBoundary errorText={errorText}>
      <ArtifactViewerInner {...props} />
    </ArtifactErrorBoundary>
  )
}
