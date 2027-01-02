import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIEmptyState,
  UIErrorState,
  UIMessage,
  UISkeleton,
  UIStatusBadge,
  UITable,
  UITag,
  UITimestamp,
  formatBytes,
  formatErrorMessage,
  usePluginI18n,
  useProjectScope,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import { formatTimecode, type ExportRecord } from '../../contracts/index.js';
import { SceneThumbCanvas } from './TimelineTrackDeck';
import {
  downloadExportMp4,
  type NormalizedVideoOverview,
  type ReelCatalogRow,
  type TranslateFn,
  type VideoTemplateDescriptor,
} from './video-helpers';
import styles from './VideoStudio.module.css';

export function buildReelCatalogColumns(options: {
  t: TranslateFn;
  canManage: boolean;
  statusLabels: Record<string, string>;
  statusMapForBadge: Record<string, string>;
  onRequestDelete: (row: ReelCatalogRow) => void;
}): UITableColumn<ReelCatalogRow>[] {
  const { t, canManage, statusLabels, statusMapForBadge, onRequestDelete } = options;
  return [
    {
      key: 'reel',
      title: t('table.reel', undefined, 'Reel'),
      render: (_val, row) => (
        <div className={styles.catalogReelCell}>
          {row.project && (
            <div className={styles.catalogPosterThumb}>
              <SceneThumbCanvas
                reel={row.project}
                timeMs={Math.min(480, Math.max(220, Math.round(row.durationMs * 0.08)))}
                aspect="16:9"
                thumbWidth={92}
                className={styles.thumbCanvas}
              />
            </div>
          )}
          <div className={styles.reelPrimaryCell}>
            <div className={styles.reelTitleRow}>
              <span className={styles.reelTitleText}>{row.title}</span>
              <span className={styles.reelSlugChip}>{row.id}</span>
            </div>
            {row.brief && <span className={styles.reelBriefText}>{row.brief}</span>}
          </div>
        </div>
      ),
    },
    {
      key: 'structure',
      title: t('table.structure', undefined, 'Structure'),
      render: (_val, row) => (
        <span className={styles.tabularMeta}>
          {[
            t('table.scenesCount', { count: row.sceneCount }, `${row.sceneCount} scenes`),
            t(
              'table.revisionsCount',
              { count: row.revisionCount },
              `${row.revisionCount} revisions`,
            ),
            row.durationMs > 0 ? formatTimecode(row.durationMs) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      ),
    },
    {
      key: 'formats',
      title: t('table.formats', undefined, 'Formats'),
      responsive: ['lg'],
      render: (_val, row) => (
        <div className={styles.tagCluster}>
          {row.targets.map((fmt) => (
            <UITag key={fmt} variant="neutral">
              {fmt}
            </UITag>
          ))}
        </div>
      ),
    },
    {
      key: 'status',
      title: t('table.status', undefined, 'Status'),
      render: (_val, row) => (
        <UIStatusBadge
          status={statusMapForBadge[row.status] ?? row.status}
          label={statusLabels[row.status] ?? row.status}
        />
      ),
    },
    {
      key: 'updated',
      title: t('table.updated', undefined, 'Updated'),
      render: (_val, row) => (
        <div className={styles.trailingRowActions}>
          <UITimestamp value={row.updatedAt} mode="relative" />
          {canManage && (
            <UIButton
              variant="text"
              size="small"
              danger
              onClick={(e) => {
                e.stopPropagation();
                onRequestDelete(row);
              }}
            >
              {t('common.delete', undefined, 'Delete')}
            </UIButton>
          )}
        </div>
      ),
    },
  ];
}

export interface ExportsCatalogTabProps {
  overview: NormalizedVideoOverview | null;
  isInitialLoading: boolean;
  isLoadError: boolean;
  statusLabels: Record<string, string>;
  onRetry: () => void;
  onSelectReel: (reelId: string) => void;
}

export function ExportsCatalogTab({
  overview,
  isInitialLoading,
  isLoadError,
  statusLabels,
  onRetry,
  onSelectReel,
}: ExportsCatalogTabProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');
  const projectScope = useProjectScope();
  const [downloadingExportId, setDownloadingExportId] = React.useState<string | null>(null);

  if (isInitialLoading) {
    return <UISkeleton active lines={5} />;
  }
  if (isLoadError || !overview) {
    return (
      <UIErrorState
        layout="panel"
        title={t('error.loadTitle', undefined, 'Could not load video workspace')}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={onRetry}
      />
    );
  }
  if (overview.exports.length === 0) {
    return (
      <section className={styles.panelSurface}>
        <UIEmptyState
          title={t('tabs.exports', undefined, 'Exports')}
          description={
            overview.engine.reachable
              ? t(
                  'empty.exportsOnlineBody',
                  undefined,
                  'No rendered MP4 files yet. Open a reel and click Export MP4 to encode H.264 deliverables.',
                )
              : t(
                  'engine.unconfiguredBody',
                  undefined,
                  '60 fps live preview, storyboard edits, 4D pins, and SRT subtitles work immediately. Start agent-reel-daemon to encode H.264 MP4 files.',
                )
          }
        />
      </section>
    );
  }

  const exportColumns: UITableColumn<ExportRecord>[] = [
    {
      key: 'reel',
      title: t('table.reel', undefined, 'Reel'),
      render: (_val, exp) => (
        <div className={styles.reelTitleRow}>
          <span className={styles.reelTitleText}>{exp.reelId}</span>
          <span className={styles.reelSlugChip}>
            {t('player.revShort', { rev: exp.revision }, `rev ${exp.revision}`)}
          </span>
        </div>
      ),
    },
    {
      key: 'format',
      title: t('table.formats', undefined, 'Formats'),
      render: (_val, exp) => (
        <div className={styles.tagCluster}>
          <UITag variant="neutral">{exp.aspect}</UITag>
          <span className={styles.tabularMeta}>{`${exp.fps} fps`}</span>
        </div>
      ),
    },
    {
      key: 'status',
      title: t('table.status', undefined, 'Status'),
      render: (_val, exp) => (
        <div className={styles.tagCluster}>
          <UIStatusBadge status={exp.status} labels={statusLabels} />
          <span className={styles.tabularMeta}>
            {exp.byteSize !== undefined
              ? formatBytes(exp.byteSize)
              : `${exp.cachedSegments}/${exp.totalSegments}`}
          </span>
        </div>
      ),
    },
    {
      key: 'updated',
      title: t('table.updated', undefined, 'Updated'),
      render: (_val, exp) => (
        <div className={styles.trailingRowActions}>
          <UITimestamp value={exp.updatedAt} mode="relative" />
          {exp.status === 'ready' && (
            <UIButton
              variant="default"
              size="small"
              loading={downloadingExportId === exp.id}
              onClick={async (e) => {
                e.stopPropagation();
                if (downloadingExportId) {
                  return;
                }
                setDownloadingExportId(exp.id);
                try {
                  await downloadExportMp4(exp.reelId, exp, projectScope);
                } catch (err) {
                  if (typeof document !== 'undefined') {
                    void UIMessage.error(formatErrorMessage(err));
                  }
                } finally {
                  setDownloadingExportId(null);
                }
              }}
            >
              {t('player.downloadMp4', undefined, 'Download MP4')}
            </UIButton>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className={styles.pageStack}>
      {overview.hasPartialExportFailure && (
        <UIAlert
          variant="warning"
          showIcon
          message={t(
            'engine.partialFailure',
            undefined,
            'Some format exports failed. Ready formats remain available for download below.',
          )}
        />
      )}
      <section className={[styles.panelSurface, styles.tablePanelSurface].join(' ')}>
        <UITable<ExportRecord>
          ariaLabel={t('tabs.exports', undefined, 'Exports')}
          rowKey="id"
          columns={exportColumns}
          dataSource={overview.exports}
          pagination={false}
          onRow={(exp) => ({
            onClick: () => onSelectReel(exp.reelId),
          })}
          mobileCardRender={(exp) => (
            <div className={styles.mobileRowContent}>
              <div className={styles.mobileRowTop}>
                <span className={styles.reelTitleText}>
                  {`${exp.reelId} (${exp.aspect})`}
                </span>
                <UIStatusBadge status={exp.status} labels={statusLabels} />
              </div>
              <div className={styles.mobileRowBottom}>
                <span>{`${exp.fps} fps`}</span>
                <UITimestamp value={exp.updatedAt} mode="relative" />
              </div>
            </div>
          )}
        />
      </section>
    </div>
  );
}

export interface TemplatesCatalogTabProps {
  templates: readonly VideoTemplateDescriptor[];
  isInitialLoading: boolean;
}

export function TemplatesCatalogTab({
  templates,
  isInitialLoading,
}: TemplatesCatalogTabProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');

  if (isInitialLoading) {
    return <UISkeleton active lines={5} />;
  }

  const templateColumns: UITableColumn<VideoTemplateDescriptor>[] = [
    {
      key: 'name',
      title: t('tabs.templates', undefined, 'Templates'),
      render: (_val, tpl) => (
        <div className={styles.reelPrimaryCell}>
          <div className={styles.reelTitleRow}>
            <span className={styles.reelTitleText}>
              {t(`templates.${tpl.id}.name`, undefined, tpl.name)}
            </span>
            <span className={styles.reelSlugChip}>{tpl.id}</span>
          </div>
          <span className={styles.inspectorRowBody}>
            {t(`templates.${tpl.id}.description`, undefined, tpl.description)}
          </span>
        </div>
      ),
    },
    {
      key: 'fields',
      title: t('table.structure', undefined, 'Structure'),
      render: (_val, tpl) => (
        <div className={styles.tagCluster}>
          {tpl.fields.map((f) => (
            <UITag key={f} variant="neutral">
              {f}
            </UITag>
          ))}
        </div>
      ),
    },
  ];

  return (
    <section className={[styles.panelSurface, styles.tablePanelSurface].join(' ')}>
      <UITable<VideoTemplateDescriptor>
        ariaLabel={t('tabs.templates', undefined, 'Templates')}
        rowKey="id"
        columns={templateColumns}
        dataSource={[...templates]}
        pagination={false}
        mobileCardRender={(tpl) => (
          <div className={styles.mobileRowContent}>
            <div className={styles.mobileRowTop}>
              <span className={styles.reelTitleText}>
                {t(`templates.${tpl.id}.name`, undefined, tpl.name)}
              </span>
              <span className={styles.reelSlugChip}>{tpl.id}</span>
            </div>
            <span className={styles.inspectorRowBody}>
              {t(`templates.${tpl.id}.description`, undefined, tpl.description)}
            </span>
          </div>
        )}
      />
    </section>
  );
}
