import React, { useCallback } from 'react';
import { UIMarkdownViewer, useNavigation, useNotification, usePluginI18n } from '@kb-labs/sdk/studio';
import { classifyMarkdownLink } from '../workspace-link';

export function WorkspaceMarkdown({
  content,
  className,
  style,
}: {
  content: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  const { navigate } = useNavigation();
  const notify = useNotification();
  const { t } = usePluginI18n('@kb-labs/agents');

  const handleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    const anchor = target.closest('a');
    if (!anchor) {
      return;
    }
    const classified = classifyMarkdownLink(anchor.getAttribute('href'));
    if (classified.kind === 'external' || classified.kind === 'anchor' || classified.kind === 'studio-route') {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (classified.kind === 'viewer') {
      navigate(`/p/viewer?file=${encodeURIComponent(classified.path)}`);
      return;
    }
    const copyPath = async () => {
      try {
        await navigator.clipboard.writeText(classified.path);
        notify.info(
          t('conversation.workspaceLinkCopied', { path: classified.path }, 'Workspace path copied: {path}'),
        );
      } catch {
        notify.info(
          t('conversation.workspaceLinkHint', { path: classified.path }, 'Workspace path: {path}'),
        );
      }
    };
    void copyPath();
  }, [navigate, notify, t]);

  return (
    <div onClick={handleClick} style={{ minWidth: 0 }}>
      <UIMarkdownViewer content={content} className={className} style={style} />
    </div>
  );
}
