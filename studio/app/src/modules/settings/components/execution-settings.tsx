import * as React from 'react';
import { UIAlert, UIChoiceGroup, UIConfirmModal, UIMessage, UISelect, UITooltip } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { authClient } from '@/auth/shared-client';
import { isCloudOutageConfirmError } from '@/auth/cloud-outage';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { useSettings, type ExecutionMode } from '@/providers/settings-provider';
import styles from '../pages/settings.module.css';

const DEFAULT_INHERIT_VALUE = '__default__';

export interface ExecutionProjectOption {
  id: string;
  name: string;
  executionResidency?: ExecutionMode;
}

export interface ExecutionSettingsProps {
  /** Optional explicit project list (used by tests or embedded views). */
  projects?: ExecutionProjectOption[];
  /** Optional execution request routed through executeWithCloudFallback confirmation. */
  pendingExecution?: {
    projectName?: string;
    requestPayload: Record<string, unknown>;
    invoke: (payload: Record<string, unknown>) => Promise<unknown>;
    onResult?: (result: unknown) => void;
    onError?: (error: unknown) => void;
  };
}

export interface CloudOutageFallbackDialogProps {
  open: boolean;
  projectName?: string;
  onRunLocally: () => void;
  onCancel: () => void;
}

export function CloudOutageFallbackDialog({
  open,
  projectName,
  onRunLocally,
  onCancel,
}: CloudOutageFallbackDialogProps) {
  const { t } = useLocale();
  const description = projectName
    ? t(
        'settings.execution.outageDescriptionWithProject',
        { project: projectName },
        'The remote execution host is unreachable for {project}. Nothing runs locally until you confirm.',
      )
    : t(
        'settings.execution.outageDescription',
        undefined,
        'The remote execution host is unreachable. Nothing runs locally until you confirm.',
      );

  return (
    <UIConfirmModal
      open={open}
      title={t('settings.execution.outageTitle', undefined, 'Cloud unreachable — run locally?')}
      description={description}
      confirmLabel={t('settings.execution.outageConfirm', undefined, 'Run locally')}
      cancelLabel={t('common.cancel', undefined, 'Cancel')}
      onConfirm={onRunLocally}
      onCancel={onCancel}
    />
  );
}

function formatCompactId(id: string): string {
  if (id.length <= 18) return id;
  return `${id.slice(0, 10)}…${id.slice(-4)}`;
}

function isExecutionMode(value: string): value is ExecutionMode {
  return value === 'local-only' || value === 'prefer-local' || value === 'prefer-cloud';
}

export { isCloudOutageConfirmError };

function readExecutionResidency(project: object): ExecutionMode | undefined {
  if (!('executionResidency' in project)) return undefined;
  const candidate = (project as { executionResidency?: unknown }).executionResidency;
  return typeof candidate === 'string' && isExecutionMode(candidate) ? candidate : undefined;
}

export async function executeWithCloudFallback<T>(
  requestPayload: Record<string, unknown>,
  invoke: (payload: Record<string, unknown>) => Promise<T>,
  onConfirmRequired: (controls: { confirmLocalRun: () => Promise<T>; cancel: () => void }) => void,
): Promise<T | undefined> {
  try {
    return await invoke(requestPayload);
  } catch (error) {
    if (!isCloudOutageConfirmError(error)) {
      throw error;
    }
    return new Promise<T | undefined>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      onConfirmRequired({
        confirmLocalRun: () => {
          const retryPromise = invoke({
            ...requestPayload,
            localFallbackConfirmed: true,
          });
          retryPromise.then(
            (result) => finish(() => resolve(result)),
            (retryError) => finish(() => reject(retryError)),
          );
          return retryPromise;
        },
        cancel: () => finish(() => resolve(undefined)),
      });
    });
  }
}

export function ExecutionSettings({
  projects: explicitProjects,
  pendingExecution,
}: ExecutionSettingsProps) {
  const { t } = useLocale();
  const { settings, updateSettings } = useSettings();
  const sources = React.useContext(DataSourcesContext);
  const [loadedProjects, setLoadedProjects] = React.useState<ExecutionProjectOption[]>([]);
  const [persistedModes, setPersistedModes] = React.useState<Record<string, ExecutionMode | null>>({});
  const [savingProjectIds, setSavingProjectIds] = React.useState<Record<string, boolean>>({});
  const [pendingOutageRetry, setPendingOutageRetry] = React.useState<{
    projectName?: string;
    confirmLocalRun: () => void;
    cancel: () => void;
  } | null>(null);

  React.useEffect(() => {
    if (!pendingExecution) {
      return;
    }
    let active = true;
    void executeWithCloudFallback(
      pendingExecution.requestPayload,
      pendingExecution.invoke,
      ({ confirmLocalRun, cancel }) => {
        if (!active) {
          cancel();
          return;
        }
        setPendingOutageRetry({
          projectName: pendingExecution.projectName,
          confirmLocalRun: () => {
            setPendingOutageRetry(null);
            void confirmLocalRun();
          },
          cancel: () => {
            setPendingOutageRetry(null);
            cancel();
          },
        });
      },
    )
      .then((result) => {
        if (active && result !== undefined) {
          pendingExecution.onResult?.(result);
        }
      })
      .catch((error) => {
        if (active) {
          pendingExecution.onError?.(error);
        }
      });
    return () => {
      active = false;
    };
  }, [pendingExecution]);

  React.useEffect(() => {
    if (explicitProjects || !sources?.projects) {
      return;
    }
    let active = true;
    void sources.projects
      .listProjects()
      .then((list) => {
        if (!active) return;
        const mapped = list.map((project) => {
          const executionResidency = readExecutionResidency(project);
          return {
            id: project.id,
            name: project.name ?? project.id,
            ...(executionResidency ? { executionResidency } : {}),
          };
        });
        setLoadedProjects(mapped);
        setPersistedModes((prev) => {
          const next = { ...prev };
          for (const project of mapped) {
            if (project.executionResidency) {
              next[project.id] = project.executionResidency;
            } else {
              delete next[project.id];
            }
          }
          return next;
        });
      })
      .catch(() => {
        if (active) setLoadedProjects([]);
      });
    return () => {
      active = false;
    };
  }, [explicitProjects, sources]);

  const projects = explicitProjects ?? loadedProjects;
  const { defaultMode, projectOverrides } = settings.execution;

  const modeOptions: Array<{ value: ExecutionMode; label: string }> = [
    {
      value: 'local-only',
      label: t('settings.execution.modes.localOnly', undefined, 'Local only'),
    },
    {
      value: 'prefer-local',
      label: t('settings.execution.modes.preferLocal', undefined, 'Prefer local'),
    },
    {
      value: 'prefer-cloud',
      label: t('settings.execution.modes.preferCloud', undefined, 'Prefer cloud'),
    },
  ];

  const handleDefaultModeChange = (value: string) => {
    if (!isExecutionMode(value)) return;
    updateSettings({
      execution: {
        ...settings.execution,
        defaultMode: value,
      },
    });
  };

  const persistProjectResidency = async (
    project: ExecutionProjectOption,
    nextMode: ExecutionMode | null,
  ) => {
    setSavingProjectIds((prev) => ({ ...prev, [project.id]: true }));
    try {
      await authClient.fetch(
        `/v1/projects/${encodeURIComponent(project.id)}/execution-residency`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            executionResidency: nextMode,
          }),
        },
      );
      setPersistedModes((prev) => ({
        ...prev,
        [project.id]: nextMode,
      }));
      if (nextMode === null) {
        if (project.id in projectOverrides) {
          const nextOverrides = { ...projectOverrides };
          delete nextOverrides[project.id];
          updateSettings({
            execution: {
              ...settings.execution,
              projectOverrides: nextOverrides,
            },
          });
        }
      } else {
        updateSettings({
          execution: {
            ...settings.execution,
            projectOverrides: {
              ...projectOverrides,
              [project.id]: nextMode,
            },
          },
        });
      }
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : t('settings.execution.persistErrorFallback', undefined, 'Unexpected error');
      UIMessage.error(
        t(
          'settings.execution.persistError',
          { project: project.name, message },
          'Could not save execution residency for {project}: {message}',
        ),
      );
    } finally {
      setSavingProjectIds((prev) => {
        const next = { ...prev };
        delete next[project.id];
        return next;
      });
    }
  };

  const handleProjectOverrideChange = async (project: ExecutionProjectOption, value: string) => {
    if (value === DEFAULT_INHERIT_VALUE) {
      await persistProjectResidency(project, null);
      return;
    }

    if (!isExecutionMode(value)) {
      return;
    }
    await persistProjectResidency(project, value);
  };

  return (
    <>
      <section className={styles.section}>
        <h2>{t('settings.execution.defaultHeading', undefined, 'Default execution residency')}</h2>
        <p>
          {t(
            'settings.execution.defaultDescription',
            undefined,
            'Choose where runs execute by default on this installation.',
          )}
        </p>
        <UIChoiceGroup
          label={t('settings.execution.defaultLabel', undefined, 'Execution residency')}
          value={defaultMode}
          options={modeOptions}
          onChange={handleDefaultModeChange}
        />

        {defaultMode === 'local-only' && (
          <div className={styles.policyNotice}>
            <UIAlert
              variant="info"
              showIcon
              message={t('settings.execution.localOnlyLockTitle', undefined, 'Local-only lock enabled')}
              description={t(
                'settings.execution.localOnlyLockDescription',
                undefined,
                'No cloud registration, sync, or telemetry leave this machine once saved on the host per project below. Local overrides in .kb/kb.config.local.jsonc are excluded from cloud sync and commits.',
              )}
            />
          </div>
        )}

        {defaultMode === 'prefer-cloud' && (
          <div className={styles.policyNotice}>
            <UIAlert
              variant="warning"
              showIcon
              message={t('settings.execution.cloudOutageTitle', undefined, 'Explicit fallback on cloud outage')}
              description={t(
                'settings.execution.cloudOutageDescription',
                undefined,
                'If the cloud host is unreachable, Studio asks before running locally. Runs never fall back silently.',
              )}
            />
          </div>
        )}
      </section>

      <section className={styles.section}>
        <h2>{t('settings.execution.overridesHeading', undefined, 'Per-project overrides')}</h2>
        <p>
          {t(
            'settings.execution.overridesDescription',
            undefined,
            'Override the default residency policy for individual projects.',
          )}
        </p>
        {projects.length === 0 ? (
          <div className={styles.empty}>
            {t('settings.execution.emptyProjects', undefined, 'No projects available for override.')}
          </div>
        ) : (
          <>
            <div className={`${styles.overrideRow} ${styles.overrideRowHeader}`} aria-hidden="true">
              <span>{t('settings.execution.colProject', undefined, 'Project')}</span>
              <span>{t('settings.execution.colMode', undefined, 'Execution mode')}</span>
            </div>
            {projects.map((project) => {
              const effectiveMode = project.id in persistedModes
                ? (persistedModes[project.id] ?? undefined)
                : project.executionResidency;
              const isSaving = Boolean(savingProjectIds[project.id]);
              return (
                <div key={project.id} className={styles.overrideRow}>
                  <div className={styles.appRowInfo}>
                    <span className={styles.appRowTitle}>{project.name}</span>
                    <UITooltip title={project.id}>
                      <span className={styles.projectIdMono}>
                        {formatCompactId(project.id)}
                      </span>
                    </UITooltip>
                  </div>
                  <div className={styles.overrideSelect}>
                    <UISelect
                      aria-label={t(
                        'settings.execution.projectModeAria',
                        { project: project.name },
                        'Execution mode for {project}',
                      )}
                      fullWidth
                      disabled={isSaving}
                      value={effectiveMode ?? DEFAULT_INHERIT_VALUE}
                      onChange={(value) => {
                        if (typeof value === 'string') {
                          void handleProjectOverrideChange(project, value);
                        }
                      }}
                      options={[
                        {
                          value: DEFAULT_INHERIT_VALUE,
                          label: t(
                            'settings.execution.inheritDefault',
                            { mode: modeOptions.find((o) => o.value === defaultMode)?.label ?? defaultMode },
                            'Default ({mode})',
                          ),
                        },
                        ...modeOptions,
                      ]}
                    />
                  </div>
                </div>
              );
            })}
          </>
        )}
      </section>

      <CloudOutageFallbackDialog
        open={pendingOutageRetry !== null}
        projectName={pendingOutageRetry?.projectName}
        onCancel={() => {
          pendingOutageRetry?.cancel();
        }}
        onRunLocally={() => {
          pendingOutageRetry?.confirmLocalRun();
        }}
      />
    </>
  );
}
