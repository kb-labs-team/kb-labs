import { UISkeleton, UIAlert, UICard, UIEmptyState, UIMarkdownViewer } from '@kb-labs/studio-ui-kit';

export interface PluginMarkdownContentProps {
  content: string | null;
  loading: boolean;
  error: string | null;
  emptyText?: string;
  plain?: boolean;
}

export function PluginMarkdownContent({
  content,
  loading,
  error,
  emptyText = 'No content available',
  plain = false,
}: PluginMarkdownContentProps) {
  if (loading) {
    return (
      <UISkeleton active lines={6} />
    );
  }
  if (error) {
    return <UIAlert variant="error" message="Failed to load content" description={error} showIcon />;
  }
  if (content === null) {
    return <UIEmptyState description={emptyText} />;
  }
  if (plain) return <UIMarkdownViewer content={content} style={{ padding: 0 }} />;
  return (
    <UICard>
      <UIMarkdownViewer content={content} />
    </UICard>
  );
}
