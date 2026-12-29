import { useEffect, useMemo, useState } from 'react';
import { UIButton, UIIcon, UIInput, UISkeletonList, usePluginI18n, type StudioPanelProps } from '@kb-labs/sdk/studio';
import type { ArchitectureNode } from '../../contracts/index.js';
import {
  API,
  buildViewerQuery,
  iconForEntry,
  useViewerRequest,
  type ViewerResponse,
} from '../api.js';
import './NavigationPanel.css';

export default function NavigationPanel({ projectId, destinations, search, navigate }: StudioPanelProps) {
  const { t } = usePluginI18n('@kb-labs/viewer');
  const destination = destinations.find((item) => item.queryKeys?.includes('node')) ?? destinations[0];
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const source = params.get('source') ?? 'workspace';
  const folder = params.get('folder') ?? '';
  const selectedNodeParam = params.get('node') ?? undefined;
  const selectedFile = params.get('file') ?? undefined;

  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState<string[]>([]);

  const indexUrl = `${API}/index?${new URLSearchParams({ path: folder, source })}`;
  const { data, isLoading, error, refetch } = useViewerRequest<ViewerResponse>(
    indexUrl,
    projectId,
    Boolean(projectId && destination),
  );

  const nodeById = useMemo(
    () => new Map(data?.architecture.nodes.map((item) => [item.id, item]) ?? []),
    [data],
  );
  const selectedNodeId = selectedNodeParam ?? data?.architecture.root;

  // Auto-expand ancestors of the active node or any node matching the filter query.
  useEffect(() => {
    if (!data) { return; }
    const next = new Set<string>(expanded);
    const query = filter.trim().toLowerCase();
    const targets = query
      ? data.architecture.nodes.filter((item) => item.title.toLowerCase().includes(query))
      : [nodeById.get(selectedNodeId ?? '')].filter((item): item is ArchitectureNode => Boolean(item));
    let changed = false;
    for (const target of targets) {
      let current: ArchitectureNode | undefined = target;
      while (current) {
        if (current.children.length > 0 && !next.has(current.id)) {
          next.add(current.id);
          changed = true;
        }
        current = current.parent ? nodeById.get(current.parent) : undefined;
      }
    }
    if (changed) {
      setExpanded([...next]);
    }
  }, [data, filter, nodeById, selectedNodeId]);

  if (!projectId || !destination) { return null; }

  const goTo = (next: { source?: string; folder?: string; node?: string; file?: string }) => {
    navigate(destination.id, buildViewerQuery(next));
  };

  const toggleNode = (id: string) => {
    setExpanded((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const rootNode = data ? nodeById.get(data.architecture.root) : undefined;
  const query = filter.trim().toLowerCase();

  const matchesSubtree = (item: ArchitectureNode): boolean => {
    if (!query) { return true; }
    if (item.title.toLowerCase().includes(query)) { return true; }
    return item.children.some((childId) => {
      const child = nodeById.get(childId);
      return child ? matchesSubtree(child) : false;
    });
  };

  const renderNode = (item: ArchitectureNode): React.ReactNode => {
    if (!matchesSubtree(item)) { return null; }
    const childNodes = item.children
      .map((childId) => nodeById.get(childId))
      .filter((child): child is ArchitectureNode => Boolean(child))
      .filter(matchesSubtree);
    const hasChildren = item.children.length > 0;
    const isExpanded = Boolean(query) || expanded.includes(item.id);
    const isActive = item.id === selectedNodeId;

    return (
      <div key={item.id}>
        <div className="kb-viewer-panel-row">
          {hasChildren ? (
            <button
              type="button"
              className="kb-viewer-panel-chevron"
              aria-label={
                isExpanded
                  ? t('panel.collapseNode', { title: item.title }, 'Collapse {title}')
                  : t('panel.expandNode', { title: item.title }, 'Expand {title}')
              }
              aria-expanded={isExpanded}
              onClick={() => toggleNode(item.id)}
            >
              <UIIcon name={isExpanded ? 'DownOutlined' : 'RightOutlined'} size="xs" />
            </button>
          ) : (
            <span className="kb-viewer-panel-chevron-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            role="menuitem"
            aria-current={isActive ? 'page' : undefined}
            className={['kb-viewer-panel-item', isActive && 'kb-viewer-panel-item-active'].filter(Boolean).join(' ')}
            onClick={() => goTo({
              source,
              folder,
              node: item.id,
              file: item.diagram ?? item.documents[0],
            })}
          >
            <span className="kb-viewer-panel-item-label">{item.title}</span>
            <span className="kb-viewer-panel-level">{item.level}</span>
          </button>
        </div>
        {hasChildren && isExpanded && childNodes.length > 0 && (
          <div className="kb-viewer-panel-tree-children">
            {childNodes.map(renderNode)}
          </div>
        )}
      </div>
    );
  };

  if (isLoading) {
    return (
      <div className="kb-viewer-panel">
        <UISkeletonList rows={8} secondaryLine={false} trailing="none" bordered={false} compact />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="kb-viewer-panel">
        <div className="kb-viewer-panel-empty">
          {error?.message ?? t('panel.noPackage', undefined, 'No architecture package found.')}
        </div>
        <UIButton size="small" variant="text" onClick={() => void refetch()}>
          {t('common.retry', undefined, 'Retry')}
        </UIButton>
      </div>
    );
  }

  const currentFiles = data.files;

  return (
    <div className="kb-viewer-panel" role="menu" aria-label={t('panel.ariaLabel', undefined, 'Architecture navigation')}>
      <div className="kb-viewer-panel-filter">
        <UIInput
          allowClear
          size="small"
          aria-label={t('panel.filterAriaLabel', undefined, 'Filter components')}
          placeholder={t('panel.filterPlaceholder', undefined, 'Filter components')}
          prefix={<UIIcon name="SearchOutlined" size="xs" />}
          value={filter}
          onChange={(value) => setFilter(value)}
        />
      </div>

      <div className="kb-viewer-panel-section">
        <h2 className="kb-viewer-panel-eyebrow">{data.architecture.title}</h2>
        {rootNode ? renderNode(rootNode) : (
          <div className="kb-viewer-panel-empty">{t('panel.noComponents', undefined, 'No components declared.')}</div>
        )}
        {query && rootNode && !matchesSubtree(rootNode) && (
          <div className="kb-viewer-panel-empty">{t('panel.noMatchingComponents', undefined, 'No matching components.')}</div>
        )}
      </div>

      <div className="kb-viewer-panel-divider" />

      <div className="kb-viewer-panel-section">
        <h2 className="kb-viewer-panel-eyebrow">{t('panel.packageFiles', undefined, 'Package files')}</h2>
        {folder && (
          <button
            type="button"
            role="menuitem"
            className="kb-viewer-panel-item"
            onClick={() => goTo({
              source,
              folder: folder.split('/').slice(0, -1).join('/'),
              node: selectedNodeId,
              file: selectedFile,
            })}
          >
            <span className="kb-viewer-panel-icon" aria-hidden="true">
              <UIIcon name="ArrowLeftOutlined" size="xs" />
            </span>
            <span className="kb-viewer-panel-item-label">{t('panel.upOneLevel', undefined, 'Up one level')}</span>
          </button>
        )}
        {currentFiles.length === 0 ? (
          <div className="kb-viewer-panel-empty">{t('panel.noFiles', undefined, 'No files in this folder.')}</div>
        ) : (
          currentFiles.map((item) => {
            const active = selectedFile === item.path;
            return (
              <button
                key={item.path}
                type="button"
                role="menuitem"
                aria-current={active ? 'page' : undefined}
                className={['kb-viewer-panel-item', active && 'kb-viewer-panel-item-active'].filter(Boolean).join(' ')}
                onClick={() => {
                  if (item.kind === 'directory') {
                    goTo({ source, folder: item.path, node: selectedNodeId, file: selectedFile });
                  } else {
                    goTo({ source, folder, node: selectedNodeId, file: item.path });
                  }
                }}
              >
                <span className="kb-viewer-panel-icon" aria-hidden="true">
                  <UIIcon name={iconForEntry(item.kind)} size="xs" />
                </span>
                <span className="kb-viewer-panel-item-label">{item.name}</span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
