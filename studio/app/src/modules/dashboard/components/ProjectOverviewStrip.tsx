import { Link } from 'react-router-dom';
import { useHealthStatus, useProjects } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  formatBytes,
  UIIcon,
  UISkeletonText,
  UIStatusBadge,
  UIStatusMark,
  type UIStatusMarkTone,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useOptionalProjectContext } from '../../../providers/project-context-provider';
import styles from './ProjectOverviewStrip.module.css';

function isFiniteReading(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value);
}

function formatUptime(
  seconds: number,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) {
    return t('dashboard.units.uptimeDhm', { days, hours, minutes }, `${days}d ${hours}h ${minutes}m`);
  }
  if (hours > 0) {
    return t('dashboard.units.uptimeHm', { hours, minutes }, `${hours}h ${minutes}m`);
  }
  return t('dashboard.units.uptimeM', { minutes }, `${minutes}m`);
}

function healthTone(status: string): UIStatusMarkTone {
  if (status === 'healthy') { return 'success'; }
  if (status === 'degraded') { return 'warning'; }
  return 'error';
}

export function ProjectOverviewStrip() {
  const { locale, t } = useLocale();
  const sources = useDataSources();
  const projectCtx = useOptionalProjectContext();
  const projectsQuery = useProjects(sources.projects);
  const healthQuery = useHealthStatus(sources.system);

  const projects = projectsQuery.data ?? [];
  const activeProject = projectCtx?.projectId
    ? projects.find((project) => project.id === projectCtx.projectId) ?? null
    : projects[0] ?? null;

  const snapshot = healthQuery.data?.snapshot;
  const resources = snapshot?.snapshot;
  const unavailable = t('dashboard.common.unavailable', undefined, 'Unavailable');

  return (
    <div className={styles.strip}>
      <section
        className={styles.projectCard}
        aria-label={t('dashboard.overview.activeProject', undefined, 'Active project')}
        data-testid="dashboard-active-project"
      >
        <div className={styles.projectIdentity}>
          <span className={styles.projectIcon} aria-hidden="true">
            <UIIcon name="folder-open" size="lg" />
          </span>
          <div className={styles.projectText}>
            {projectsQuery.isLoading ? (
              <UISkeletonText width={['96px', '180px', '240px']} height="14px" gap={6} />
            ) : activeProject ? (
              <>
                <div className={styles.projectMetaRow}>
                  <span className={styles.eyebrow}>
                    {t('dashboard.overview.activeProject', undefined, 'Active project')}
                  </span>
                  <UIStatusBadge status={activeProject.runtime.state} />
                </div>
                <span className={styles.projectName}>{activeProject.name}</span>
                <UITooltip title={activeProject.path} onlyWhenTruncated>
                  <span className={styles.projectPath}>
                    {activeProject.path}
                  </span>
                </UITooltip>
              </>
            ) : (
              <>
                <span className={styles.eyebrow}>
                  {t('dashboard.overview.activeProject', undefined, 'Active project')}
                </span>
                <span className={styles.projectEmptyText}>
                  {projectsQuery.isError
                    ? t('dashboard.overview.projectsUnavailable', undefined, 'Projects list unavailable')
                    : t('dashboard.overview.noProject', undefined, 'No project selected')}
                </span>
              </>
            )}
          </div>
        </div>
        <Link to="/projects" className={styles.actionLink}>
          <UIIcon name="folder-kanban" size="xs" />
          <span>{t('dashboard.overview.manageProjects', undefined, 'Projects')}</span>
        </Link>
      </section>

      <section
        className={styles.healthBar}
        aria-label={t('dashboard.healthStrip.label', undefined, 'System health')}
        data-testid="dashboard-system-health"
      >
        <div className={styles.healthLeft}>
          <span className={styles.healthLabel}>
            {t('dashboard.healthStrip.gateway', undefined, 'Gateway')}
          </span>
          {healthQuery.isLoading ? (
            <span className={styles.metricMuted}>
              {t('dashboard.resources.collecting', undefined, 'Collecting…')}
            </span>
          ) : snapshot ? (
            <>
              <UIStatusMark
                tone={healthTone(snapshot.status)}
                label={t(`dashboard.status.${snapshot.status.toLowerCase()}`, undefined, snapshot.status)}
              />
              <div className={styles.healthMetrics}>
                <span className={styles.healthMetric}>
                  <span className={styles.metricKey}>{t('dashboard.resources.uptime', undefined, 'Uptime')}</span>
                  <span className={isFiniteReading(snapshot.uptimeSec) ? styles.metricValue : styles.metricMuted}>
                    {isFiniteReading(snapshot.uptimeSec) ? formatUptime(snapshot.uptimeSec, t) : '—'}
                  </span>
                </span>
                <span className={styles.metricSep} aria-hidden="true">·</span>
                <span className={styles.healthMetric}>
                  <span className={styles.metricKey}>{t('dashboard.resources.rss', undefined, 'RSS')}</span>
                  <span className={isFiniteReading(resources?.rssBytes) ? styles.metricValue : styles.metricMuted}>
                    {isFiniteReading(resources?.rssBytes) ? formatBytes(resources.rssBytes, locale) : '—'}
                  </span>
                </span>
                <span className={styles.metricSep} aria-hidden="true">·</span>
                <span className={styles.healthMetric}>
                  <span className={styles.metricKey}>{t('dashboard.healthStrip.cpu', undefined, 'CPU')}</span>
                  <span className={isFiniteReading(resources?.cpuPercent) ? styles.metricValue : styles.metricMuted}>
                    {isFiniteReading(resources?.cpuPercent) ? `${resources.cpuPercent.toFixed(1)}%` : '—'}
                  </span>
                </span>
              </div>
            </>
          ) : (
            <UIStatusMark tone="default" label={unavailable} />
          )}
        </div>

        <Link to="/observability/prometheus-metrics" className={styles.healthLink}>
          <UIIcon name="eye" size="xs" />
          <span>{t('dashboard.healthStrip.openObservability', undefined, 'Open Observability')}</span>
        </Link>
      </section>
    </div>
  );
}
