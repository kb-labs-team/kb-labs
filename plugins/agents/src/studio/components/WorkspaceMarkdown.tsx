import React, { createContext, useCallback, useContext } from 'react';
import { UIMarkdownViewer, useNavigation, useNotification, usePluginI18n } from '@kb-labs/sdk/studio';
import { classifyMarkdownLink, type FileLineRange } from '../workspace-link';

export type WorkspaceFileOpener = (path: string, highlightLines?: FileLineRange) => void;

const WorkspaceFileOpenerContext = createContext<WorkspaceFileOpener | null>(null);

export function WorkspaceFileOpenerProvider({
  onOpenFile,
  children,
}: {
  onOpenFile: WorkspaceFileOpener;
  children: React.ReactNode;
}) {
  return (
    <WorkspaceFileOpenerContext.Provider value={onOpenFile}>
      {children}
    </WorkspaceFileOpenerContext.Provider>
  );
}

export function useWorkspaceFileOpener(): WorkspaceFileOpener | null {
  return useContext(WorkspaceFileOpenerContext);
}

export function WorkspaceMarkdown({
  content,
  className,
  style,
  onOpenFile,
}: {
  content: string;
  className?: string;
  style?: React.CSSProperties;
  onOpenFile?: WorkspaceFileOpener;
}) {
  const { navigate } = useNavigation();
  const notify = useNotification();
  const { t } = usePluginI18n('@kb-labs/agents');
  const contextOpener = useWorkspaceFileOpener();
  const openFile = onOpenFile ?? contextOpener;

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
    if (openFile) {
      openFile(classified.path, classified.highlightLines);
      return;
    }
    const displayPath = classified.highlightLines
      ? `${classified.path}:${classified.highlightLines.start}`
      : classified.path;
    const copyPath = async () => {
      try {
        await navigator.clipboard.writeText(displayPath);
        notify.info(
          t('conversation.workspaceLinkCopied', { path: displayPath }, 'Workspace path copied: {path}'),
        );
      } catch {
        notify.info(
          t('conversation.workspaceLinkHint', { path: displayPath }, 'Workspace path: {path}'),
        );
      }
    };
    void copyPath();
  }, [navigate, notify, openFile, t]);

  return (
    <div onClick={handleClick} style={{ minWidth: 0, maxWidth: '100%' }}>
      <UIMarkdownViewer content={content} className={className} style={style} />
    </div>
  );
}
