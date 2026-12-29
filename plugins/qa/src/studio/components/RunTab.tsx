import * as React from 'react';
import {
  UIRow, UICol, UICard, UIButton, UITag, UIAlert,
  UISpace, UIIcon, UIDivider, UITable, UIProgress, UIBadge, UISkeletonTable,
  useMutateData, useData, useTheme, useNotification, usePluginI18n,
} from '@kb-labs/sdk/studio';
import { QA_BASE_PATH, QA_ROUTES } from '../../contracts/index.js';
import type { DevkitRunOutput, DevkitCheckOutput, DevkitGateOutput } from '../../contracts/index.js';
import styles from './RunTab.module.css';

type TasksResponse = { tasks: string[]; defaultTasks: string[] | null };
type RunResult = { raw: DevkitRunOutput; ok: boolean } | null;

function formatElapsed(elapsed: string): string {
  const s = parseFloat(elapsed);
  if (isNaN(s)) return elapsed;
  if (s >= 60) return `${(s / 60).toFixed(1)}m`;
  return `${s.toFixed(1)}s`;
}
type CheckResult = { raw: DevkitCheckOutput; ok: boolean } | null;
type GateResult = { raw: DevkitGateOutput; ok: boolean } | null;
type BaselineResult = { baseline: { timestamp: string; stats: { score: number; grade: string }; git?: { branch: string; commit: string } }; ok: boolean } | null;

// ── Task Runner ──────────────────────────────────────────────────────────────

function TaskRunnerCard({ availableTasks, defaultTasks }: { availableTasks: string[]; defaultTasks: string[] | null }) {
  const { antdToken: token } = useTheme();
  const { t } = usePluginI18n('@kb-labs/qa');
  const notify = useNotification();

  const initial = defaultTasks ?? availableTasks.slice(0, 4);
  const [selected, setSelected] = React.useState<Set<string>>(new Set(initial));
  const [result, setResult] = React.useState<RunResult>(null);

  const run = useMutateData<{ tasks: string[] }, RunResult>(`${QA_BASE_PATH}${QA_ROUTES.RUN}`);

  const toggle = (task: string) =>
    setSelected(prev => {
      const next = new Set(prev);
      next.has(task) ? next.delete(task) : next.add(task);
      return next;
    });

  const handleRun = () => {
    const tasks = [...selected];
    if (tasks.length === 0) {
      notify.error(t('run.selectAtLeastOne', undefined, 'Select at least one task'));
      return;
    }
    run.mutate({ tasks }, {
      onSuccess: (data) => setResult(data),
      onError: (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        notify.error(t('run.runFailed', { error }, `Run failed: ${error}`));
      },
    });
  };

  const taskGroups = result?.raw.results
    ? (() => {
        const map = new Map<string, { passed: number; failed: number; cached: number; failures: string[] }>();
        for (const r of result.raw.results) {
          const e = map.get(r.Task) ?? { passed: 0, failed: 0, cached: 0, failures: [] };
          if (r.Cached) e.cached++;
          else if (r.OK) e.passed++;
          else { e.failed++; e.failures.push(r.Package); }
          map.set(r.Task, e);
        }
        return map;
      })()
    : null;

  return (
    <UICard
      title={t('run.tasksTitle', undefined, 'Run Tasks')}
      extra={
        <UIButton
          variant="primary"
          loading={run.isLoading}
          disabled={selected.size === 0}
          onClick={handleRun}
          icon={<UIIcon name="PlayCircleOutlined" />}
        >
          {selected.size > 0
            ? t('run.runButtonCount', { count: selected.size }, `Run (${selected.size})`)
            : t('run.runButton', undefined, 'Run')}
        </UIButton>
      }
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: token.marginMD }}>
        {availableTasks.map(task => {
          const isSelected = selected.has(task);
          return (
            <div
              key={task}
              onClick={() => toggle(task)}
              className={styles.taskChip}
              style={{
                border: `1px solid ${isSelected ? 'var(--text-primary)' : 'var(--border-hairline-strong, var(--border-primary))'}`,
                background: isSelected ? 'var(--accent-pill-bg, var(--bg-tertiary))' : 'transparent',
                fontSize: token.fontSizeSM,
                fontWeight: isSelected ? 600 : 400,
                color: isSelected ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              {task}
            </div>
          );
        })}
      </div>

      {result && taskGroups && (
        <>
          <UIDivider style={{ margin: `${token.marginSM}px 0` }} />
          <UIRow gutter={[8, 8]}>
            {[...taskGroups.entries()].map(([task, counts]) => {
              const total = counts.passed + counts.failed + counts.cached;
              const pct = total > 0 ? Math.round(((counts.passed + counts.cached) / total) * 100) : 100;
              const failed = counts.failed > 0;
              return (
                <UICol key={task} xs={24} sm={12} lg={8} xl={6}>
                  <div style={{
                    padding: `${token.paddingXS}px ${token.paddingSM}px`,
                    border: `1px solid ${failed ? token.colorErrorBorder : token.colorSuccessBorder}`,
                    borderRadius: token.borderRadius,
                    background: failed ? token.colorErrorBg : token.colorSuccessBg,
                  }}>
                    <div className={styles.resultHeader}>
                      <span style={{ fontWeight: 600, fontSize: token.fontSizeSM }}>{task}</span>
                      <span className={styles.resultMeta} style={{ color: token.colorTextSecondary }}>
                        {counts.passed > 0 && t('run.passShort', { count: counts.passed }, `${counts.passed} pass`)}
                        {counts.passed > 0 && counts.failed > 0 && ' · '}
                        {counts.failed > 0 && (
                          <span style={{ color: token.colorError }}>
                            {t('run.failShort', { count: counts.failed }, `${counts.failed} fail`)}
                          </span>
                        )}
                        {(counts.passed > 0 || counts.failed > 0) && counts.cached > 0 && ' · '}
                        {counts.cached > 0 && t('common.cachedCount', { count: counts.cached }, `${counts.cached} cached`)}
                      </span>
                    </div>
                    <UIProgress percent={pct} size="small" status={failed ? 'exception' : 'success'} showInfo={false} />
                    {counts.failures.length > 0 && (
                      <div className={styles.failureList} style={{ color: token.colorError }}>
                        {counts.failures.slice(0, 2).map(p => (
                          <div key={p} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <UIIcon name="x-circle" size="xs" color="error" />
                            <span>{p}</span>
                          </div>
                        ))}
                        {counts.failures.length > 2 && (
                          <div style={{ color: token.colorTextSecondary }}>
                            {t('common.moreCount', { count: counts.failures.length - 2 }, `+${counts.failures.length - 2} more`)}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </UICol>
              );
            })}
            <UICol xs={24}>
              <span className={styles.summaryText} style={{ color: token.colorTextSecondary }}>
                <UITag
                  variant={result.ok ? 'success' : 'error'}
                  icon={<UIIcon name={result.ok ? 'check' : 'close'} size="xs" />}
                  className={styles.summaryTag}
                >
                  {result.ok
                    ? t('run.statusPassed', undefined, 'passed')
                    : t('run.statusFailed', undefined, 'failed')}
                </UITag>
                {' '}{formatElapsed(result.raw.elapsed)} · {t('run.pkgsCount', { count: result.raw.summary.total ?? 0 }, `${result.raw.summary.total ?? 0} pkgs`)}
              </span>
            </UICol>
          </UIRow>
        </>
      )}
    </UICard>
  );
}

// ── Check Runner ─────────────────────────────────────────────────────────────

function CheckCard() {
  const { antdToken: token } = useTheme();
  const { t } = usePluginI18n('@kb-labs/qa');
  const notify = useNotification();
  const [result, setResult] = React.useState<CheckResult>(null);
  const check = useMutateData<Record<string, never>, CheckResult>(`${QA_BASE_PATH}${QA_ROUTES.CHECK}`);

  const issuePackages = result?.raw.packages
    ? Object.entries(result.raw.packages)
        .filter(([, v]) => v.issues && v.issues.length > 0)
        .map(([pkg, v]) => ({
          key: pkg, pkg,
          errors: v.issues?.filter(i => i.severity === 'error').length ?? 0,
          warnings: v.issues?.filter(i => i.severity === 'warning').length ?? 0,
        }))
    : null;

  return (
    <UICard
      title={t('run.checkTitle', undefined, 'Structural Check')}
      extra={
        <UIButton loading={check.isLoading} icon={<UIIcon name="CheckCircleOutlined" />}
          onClick={() => check.mutate({}, {
            onSuccess: (d) => setResult(d),
            onError: (err: unknown) => {
              const error = err instanceof Error ? err.message : String(err);
              notify.error(t('run.checkFailed', { error }, `Check failed: ${error}`));
            },
          })}
        >
          {t('run.runCheck', undefined, 'Run Check')}
        </UIButton>
      }
    >
      <div style={{ color: token.colorTextSecondary, fontSize: token.fontSizeSM, marginBottom: token.marginMD }}>
        <code>kb-devkit check</code> {t('run.checkDesc', undefined, '— validates README, tsconfig, engines, dependencies, and package structure.')}
      </div>
      {result && (
        <>
          <UIDivider style={{ margin: `${token.marginSM}px 0` }} />
          {!issuePackages?.length
            ? <UIAlert variant="success" showIcon message={t('run.checkAllPass', undefined, 'All packages pass structural checks')} />
            : <UITable dataSource={issuePackages} size="small"
                pagination={issuePackages.length > 8 ? { pageSize: 8 } : false}
                columns={[
                  { title: t('common.package', undefined, 'Package'), dataIndex: 'pkg', key: 'pkg', ellipsis: true },
                  { title: t('common.errors', undefined, 'Errors'), dataIndex: 'errors', key: 'errors', width: 80,
                    render: (n: number) => n > 0 ? <UIBadge count={n} style={{ backgroundColor: token.colorError }} /> : '—' },
                  { title: t('common.warnings', undefined, 'Warnings'), dataIndex: 'warnings', key: 'warnings', width: 90,
                    render: (n: number) => n > 0 ? <UIBadge count={n} style={{ backgroundColor: token.colorWarning }} /> : '—' },
                ]}
              />
          }
        </>
      )}
    </UICard>
  );
}

// ── Gate Check ───────────────────────────────────────────────────────────────

function GateCard() {
  const { antdToken: token } = useTheme();
  const { t } = usePluginI18n('@kb-labs/qa');
  const notify = useNotification();
  const [result, setResult] = React.useState<GateResult>(null);
  const gate = useMutateData<Record<string, never>, GateResult>(`${QA_BASE_PATH}${QA_ROUTES.GATE}`);

  const violations = result?.raw.violations ?? [];

  const severityLabel = (severity: string) => {
    if (severity === 'error' || severity === 'warning' || severity === 'info') {
      return t(`common.severity.${severity}`, undefined, severity);
    }
    return severity;
  };

  return (
    <UICard
      title={t('run.gateTitle', undefined, 'Gate Check')}
      extra={
        <UIButton loading={gate.isLoading} icon={<UIIcon name="ThunderboltOutlined" />}
          onClick={() => gate.mutate({}, {
            onSuccess: (d) => setResult(d),
            onError: (err: unknown) => {
              const error = err instanceof Error ? err.message : String(err);
              notify.error(t('run.gateFailed', { error }, `Gate failed: ${error}`));
            },
          })}
        >
          {t('run.runGate', undefined, 'Run Gate')}
        </UIButton>
      }
    >
      <div style={{ color: token.colorTextSecondary, fontSize: token.fontSizeSM, marginBottom: token.marginMD }}>
        <code>kb-devkit gate</code> {t('run.gateDesc', undefined, '— pre-commit validation on staged files.')}
        {result ? <> {t('run.gateStaged', { count: result.raw.staged_files }, `Staged: ${result.raw.staged_files}`)}</> : ''}
      </div>
      {result && (
        <>
          <UIDivider style={{ margin: `${token.marginSM}px 0` }} />
          {result.ok
            ? <UIAlert variant="success" showIcon message={t('run.gatePassed', undefined, 'Gate passed — safe to commit')} />
            : <>
                <UIAlert
                  variant="error"
                  showIcon
                  message={t(
                    'run.violationsCount',
                    { count: violations.length },
                    `${violations.length} violation${violations.length !== 1 ? 's' : ''}`,
                  )}
                  style={{ marginBottom: token.marginSM }}
                />
                <UITable dataSource={violations.map((v, i) => ({ ...v, key: i }))} size="small" pagination={false}
                  columns={[
                    { title: t('common.package', undefined, 'Package'), dataIndex: 'package', key: 'package', ellipsis: true },
                    { title: t('common.check', undefined, 'Check'), dataIndex: 'check', key: 'check' },
                    { title: t('common.severity', undefined, 'Severity'), dataIndex: 'severity', key: 'severity', width: 90,
                      render: (s: string) => <UITag variant={s === 'error' ? 'error' : 'warning'}>{severityLabel(s)}</UITag> },
                    { title: t('common.message', undefined, 'Message'), dataIndex: 'message', key: 'message', ellipsis: true },
                  ]}
                />
              </>
          }
        </>
      )}
    </UICard>
  );
}

// ── Baseline ─────────────────────────────────────────────────────────────────

function BaselineCard() {
  const { antdToken: token } = useTheme();
  const { t, locale } = usePluginI18n('@kb-labs/qa');
  const notify = useNotification();
  const [result, setResult] = React.useState<BaselineResult>(null);
  const update = useMutateData<Record<string, never>, BaselineResult>(`${QA_BASE_PATH}${QA_ROUTES.BASELINE_UPDATE}`);

  const baseline = result?.baseline;

  return (
    <UICard
      title={t('run.baselineTitle', undefined, 'Baseline')}
      extra={
        <UIButton loading={update.isLoading} icon={<UIIcon name="SaveOutlined" />}
          onClick={() => update.mutate({}, {
            onSuccess: (d) => {
              setResult(d);
              notify.success(t('run.baselineUpdated', undefined, 'Baseline updated'));
            },
            onError: (err: unknown) => {
              const error = err instanceof Error ? err.message : String(err);
              notify.error(t('run.baselineFailed', { error }, `Failed: ${error}`));
            },
          })}
        >
          {t('run.updateBaseline', undefined, 'Update Baseline')}
        </UIButton>
      }
    >
      <div style={{ color: token.colorTextSecondary, fontSize: token.fontSizeSM, marginBottom: token.marginMD }}>
        <code>kb-devkit check</code> + <code>kb-devkit stats</code> {t('run.baselineDesc', undefined, '— saves current metrics as the new diff baseline.')}
      </div>
      {baseline && (
        <>
          <UIDivider style={{ margin: `${token.marginSM}px 0` }} />
          <UIAlert
            variant="success"
            showIcon
            message={t('run.baselineSaved', undefined, 'Baseline saved')}
            description={
              <UISpace>
                <span>{t('run.baselineScore', undefined, 'Score:')} <strong>{baseline.stats?.score}/100</strong></span>
                <UITag variant="info">{baseline.stats?.grade}</UITag>
                <span style={{ color: token.colorTextSecondary, fontSize: token.fontSizeSM }}>
                  {new Date(baseline.timestamp).toLocaleString(locale)}
                  {baseline.git ? ` · ${baseline.git.branch} (${baseline.git.commit.slice(0, 7)})` : ''}
                </span>
              </UISpace>
            }
          />
        </>
      )}
    </UICard>
  );
}

// ── Main ─────────────────────────────────────────────────────────────────────

export function RunTab() {
  const { antdToken: token } = useTheme();
  const { t } = usePluginI18n('@kb-labs/qa');
  const { data: tasksData, isLoading } = useData<TasksResponse>(`${QA_BASE_PATH}${QA_ROUTES.TASKS}`);

  if (isLoading) {
    return <UISkeletonTable columns={['2fr', '110px', '120px', '110px']} rows={5} />;
  }

  const availableTasks = tasksData?.tasks ?? [];

  return (
    <UISpace direction="vertical" style={{ width: '100%' }} size="large">
      {availableTasks.length === 0 ? (
        <UIAlert
          variant="warning"
          showIcon
          message={t('run.devkitNotFound', undefined, 'devkit.yaml not found')}
          description={t('run.devkitNotFoundDesc', undefined, 'Add a devkit.yaml to the root of your repository to configure available tasks.')}
        />
      ) : (
        <TaskRunnerCard availableTasks={availableTasks} defaultTasks={tasksData?.defaultTasks ?? null} />
      )}
      <UIRow gutter={[16, 16]}>
        <UICol xs={24} lg={12}><CheckCard /></UICol>
        <UICol xs={24} lg={12}><GateCard /></UICol>
      </UIRow>
      <BaselineCard />
    </UISpace>
  );
}
