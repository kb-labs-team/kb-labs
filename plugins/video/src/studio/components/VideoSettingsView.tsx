import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIErrorState,
  UIField,
  UIInput,
  UIMessage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISkeleton,
  UISwitch,
  formatErrorMessage,
  studioFetch,
  usePluginI18n,
  usePluginScope,
  useProjectScope,
} from '@kb-labs/sdk/studio';
import {
  DEFAULT_VIDEO_PLUGIN_SETTINGS,
  VIDEO_PLUGIN_ID,
  type AspectRatio,
  type ThemeMode,
  type VideoPluginSettings,
} from '../../contracts/index.js';
import {
  extractVideoSettingsDraft,
  normalizeHostSettingsDoc,
  type NormalizedHostSettingsDoc,
} from './video-helpers';
import styles from './VideoStudio.module.css';

const HOST_SETTINGS_PATH = '/api/v1/plugins/settings';

export interface VideoSettingsViewProps {
  /** True only when the caller has Host `plugins:write` (required for `scope=project`). */
  canManageProjectSettings: boolean;
  onSaved?: () => void;
}

type UserPreferenceKeys = 'defaultAspect' | 'defaultTheme' | 'defaultBgmPreset';
type UserPreferenceDraft = Pick<VideoPluginSettings, UserPreferenceKeys>;

function pickUserPreferences(settings: VideoPluginSettings): UserPreferenceDraft {
  return {
    defaultAspect: settings.defaultAspect,
    defaultTheme: settings.defaultTheme,
    defaultBgmPreset: settings.defaultBgmPreset,
  };
}

function diffSettingsPatch<T extends object>(
  next: T,
  base: T,
  keys: ReadonlyArray<keyof T>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (next[key] !== base[key]) {
      out[String(key)] = next[key];
    }
  }
  return out;
}

const ALL_PROJECT_SETTING_KEYS: ReadonlyArray<keyof VideoPluginSettings> = [
  'engineUrl',
  'defaultAspect',
  'defaultFps',
  'defaultTheme',
  'defaultBgmPreset',
  'autoLintOnEdit',
];
const USER_PREF_KEYS: ReadonlyArray<UserPreferenceKeys> = [
  'defaultAspect',
  'defaultTheme',
  'defaultBgmPreset',
];

export function VideoSettingsView({
  canManageProjectSettings,
  onSaved,
}: VideoSettingsViewProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');
  const projectScope = useProjectScope();
  const pluginScope = usePluginScope();
  const projectId = projectScope ?? pluginScope?.projectId ?? '';

  const [isLoading, setIsLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<Error | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [isSaving, setIsSaving] = React.useState(false);

  const [projectDoc, setProjectDoc] = React.useState<NormalizedHostSettingsDoc | null>(null);
  const [userDoc, setUserDoc] = React.useState<NormalizedHostSettingsDoc | null>(null);

  const [baseProject, setBaseProject] = React.useState<VideoPluginSettings>(
    DEFAULT_VIDEO_PLUGIN_SETTINGS,
  );
  const [projectDraft, setProjectDraft] = React.useState<VideoPluginSettings>(
    DEFAULT_VIDEO_PLUGIN_SETTINGS,
  );

  const [baseUser, setBaseUser] = React.useState<UserPreferenceDraft>(() =>
    pickUserPreferences(DEFAULT_VIDEO_PLUGIN_SETTINGS),
  );
  const [userDraft, setUserDraft] = React.useState<UserPreferenceDraft>(() =>
    pickUserPreferences(DEFAULT_VIDEO_PLUGIN_SETTINGS),
  );

  const applyLoadedSettings = React.useCallback(
    (
      rawUser: unknown,
      rawProject: unknown | null,
      isCancelled: () => boolean,
    ) => {
      if (isCancelled()) {
        return;
      }
      const normUser = normalizeHostSettingsDoc(rawUser);
      setUserDoc(normUser);
      if (rawProject !== null) {
        const normProject = normalizeHostSettingsDoc(rawProject);
        const resolvedProject = extractVideoSettingsDraft(normProject.effectiveValues);
        const resolvedUser = pickUserPreferences(
          extractVideoSettingsDraft({
            ...normProject.effectiveValues,
            ...normUser.effectiveValues,
          }),
        );
        setProjectDoc(normProject);
        setBaseProject(resolvedProject);
        setProjectDraft(resolvedProject);
        setBaseUser(resolvedUser);
        setUserDraft(resolvedUser);
        return;
      }
      const resolvedUser = pickUserPreferences(
        extractVideoSettingsDraft(normUser.effectiveValues),
      );
      setProjectDoc(null);
      setBaseUser(resolvedUser);
      setUserDraft(resolvedUser);
    },
    [],
  );

  const loadSettings = React.useCallback(
    async (isCancelled: () => boolean) => {
      if (!projectId) {
        if (!isCancelled()) {
          setIsLoading(false);
        }
        return;
      }
      setIsLoading(true);
      setLoadError(null);
      setSaveError(null);
      try {
        const userUrl = `${HOST_SETTINGS_PATH}?projectId=${encodeURIComponent(projectId)}&pluginId=${encodeURIComponent(VIDEO_PLUGIN_ID)}&scope=user`;
        if (canManageProjectSettings) {
          const projectUrl = `${HOST_SETTINGS_PATH}?projectId=${encodeURIComponent(projectId)}&pluginId=${encodeURIComponent(VIDEO_PLUGIN_ID)}&scope=project`;
          const [rawUser, rawProject] = await Promise.all([
            studioFetch<unknown>(userUrl),
            studioFetch<unknown>(projectUrl),
          ]);
          applyLoadedSettings(rawUser, rawProject, isCancelled);
        } else {
          const rawUser = await studioFetch<unknown>(userUrl);
          applyLoadedSettings(rawUser, null, isCancelled);
        }
      } catch (err) {
        if (!isCancelled()) {
          setLoadError(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        if (!isCancelled()) {
          setIsLoading(false);
        }
      }
    },
    [applyLoadedSettings, canManageProjectSettings, projectId],
  );

  React.useEffect(() => {
    let cancelled = false;
    void loadSettings(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadSettings]);

  const activeDraft = canManageProjectSettings ? projectDraft : { ...baseProject, ...userDraft };
  const isProjectDirty =
    canManageProjectSettings && JSON.stringify(projectDraft) !== JSON.stringify(baseProject);
  const isUserDirty =
    !canManageProjectSettings && JSON.stringify(userDraft) !== JSON.stringify(baseUser);
  const isDirty = isProjectDirty || isUserDirty;

  const patchScopeSettings = async (
    scope: 'project' | 'user',
    doc: NormalizedHostSettingsDoc,
    patchSet: Record<string, unknown>,
  ): Promise<NormalizedHostSettingsDoc> => {
    const updated = await studioFetch<unknown>(HOST_SETTINGS_PATH, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId,
        pluginId: VIDEO_PLUGIN_ID,
        scope,
        expectedRevision: doc.expectedRevision,
        ...(doc.registrationId ? { registrationId: doc.registrationId } : {}),
        set: patchSet,
      }),
    });
    return normalizeHostSettingsDoc(updated);
  };

  const saveProjectAndSyncUser = async () => {
    if (!projectDoc) {
      return;
    }
    const normalizedDraft: VideoPluginSettings = {
      ...projectDraft,
      engineUrl: projectDraft.engineUrl.trim(),
    };
    const projectSet = diffSettingsPatch(normalizedDraft, baseProject, ALL_PROJECT_SETTING_KEYS);
    if (Object.keys(projectSet).length > 0) {
      setProjectDoc(await patchScopeSettings('project', projectDoc, projectSet));
      setBaseProject(normalizedDraft);
      setProjectDraft(normalizedDraft);
    }
    if (!userDoc) {
      return;
    }
    const nextUser = pickUserPreferences(normalizedDraft);
    const userSyncSet = diffSettingsPatch(nextUser, baseUser, USER_PREF_KEYS);
    if (Object.keys(userSyncSet).length > 0 && Object.keys(projectSet).length > 0) {
      setUserDoc(await patchScopeSettings('user', userDoc, userSyncSet));
      setBaseUser(nextUser);
      setUserDraft(nextUser);
    }
  };

  const handleSave = async () => {
    if (!isDirty || isSaving || !projectId) {
      return;
    }
    setIsSaving(true);
    setSaveError(null);
    try {
      if (canManageProjectSettings) {
        await saveProjectAndSyncUser();
      } else if (userDoc) {
        const userSet = diffSettingsPatch(userDraft, baseUser, USER_PREF_KEYS);
        if (Object.keys(userSet).length > 0) {
          setUserDoc(await patchScopeSettings('user', userDoc, userSet));
          setBaseUser(userDraft);
        }
      }

      if (typeof document !== 'undefined') {
        void UIMessage.success(t('settings.savedToast', undefined, 'Video settings saved'));
      }
      onSaved?.();
    } catch (err) {
      setSaveError(formatErrorMessage(err));
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) {
    return (
      <div className={styles.settingsStack}>
        <UIPageHeader
          title={t('settings.title', undefined, 'Video settings')}
          description={t(
            'settings.subtitle',
            undefined,
            'Rendering engine connection and default release formats. Changes apply on the next action without restarting the host.',
          )}
        />
        <UISkeleton active lines={6} />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className={styles.settingsStack}>
        <UIPageHeader
          title={t('settings.title', undefined, 'Video settings')}
          description={t(
            'settings.subtitle',
            undefined,
            'Rendering engine connection and default release formats. Changes apply on the next action without restarting the host.',
          )}
        />
        <UIErrorState
          layout="panel"
          title={t('error.loadTitle', undefined, 'Could not load video workspace')}
          description={formatErrorMessage(loadError)}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void loadSettings(() => false)}
        />
      </div>
    );
  }

  const updateDefaultField = <K extends UserPreferenceKeys>(
    key: K,
    value: VideoPluginSettings[K],
  ) => {
    if (canManageProjectSettings) {
      setProjectDraft((prev) => ({ ...prev, [key]: value }));
    } else {
      setUserDraft((prev) => ({ ...prev, [key]: value }));
    }
  };

  return (
    <div className={styles.settingsStack}>
      <UIPageHeader
        title={t('settings.title', undefined, 'Video settings')}
        description={t(
          'settings.subtitle',
          undefined,
          'Rendering engine connection and default release formats. Changes apply on the next action without restarting the host.',
        )}
      />

      {saveError && <UIAlert variant="error" showIcon message={saveError} />}

      <section className={styles.panelSurface}>
        <div className={styles.panelHeader}>
          <h2 className={styles.panelTitle}>
            {t('settings.engineSection', undefined, 'Rendering engine')}
          </h2>
        </div>
        <div className={styles.panelBody}>
          {canManageProjectSettings ? (
            <>
              <UIField
                label={t('settings.engineUrlLabel', undefined, 'Engine URL')}
                htmlFor="video-engine-url"
                hint={t(
                  'settings.engineUrlHint',
                  undefined,
                  'Local loopback or internal container URL for agent-reel-daemon.',
                )}
              >
                <UIInput
                  id="video-engine-url"
                  value={projectDraft.engineUrl}
                  onChange={(val) =>
                    setProjectDraft((prev) => ({ ...prev, engineUrl: val }))
                  }
                />
              </UIField>

              <UIField label={t('settings.fpsLabel', undefined, 'Default frame rate')}>
                <UISegmented
                  value={projectDraft.defaultFps}
                  options={[
                    { label: '30 fps', value: 30 },
                    { label: '60 fps', value: 60 },
                  ]}
                  onChange={(val) =>
                    setProjectDraft((prev) => ({
                      ...prev,
                      defaultFps: Number(val) === 30 ? 30 : 60,
                    }))
                  }
                />
              </UIField>

              <div className={styles.switchRow}>
                <span className={styles.inspectorRowBody}>
                  {t('metrics.frameChecks', undefined, 'Frame checks')}
                </span>
                <UISwitch
                  aria-label={t('metrics.frameChecks', undefined, 'Frame checks')}
                  checked={projectDraft.autoLintOnEdit}
                  onChange={(checked) =>
                    setProjectDraft((prev) => ({ ...prev, autoLintOnEdit: checked }))
                  }
                />
              </div>
            </>
          ) : (
            <span className={styles.inspectorRowBody}>
              {t(
                'settings.readOnlyEngineNotice',
                undefined,
                'Engine connection and frame checks are managed by project administrators.',
              )}
            </span>
          )}
        </div>
      </section>

      <section className={styles.panelSurface}>
        <div className={styles.panelHeader}>
          <h2 className={styles.panelTitle}>
            {t('settings.defaultsSection', undefined, 'Release defaults')}
          </h2>
        </div>
        <div className={styles.panelBody}>
          <UIField label={t('settings.aspectLabel', undefined, 'Default aspect ratio')}>
            <UISegmented
              value={activeDraft.defaultAspect}
              options={[
                { label: '16:9', value: '16:9' },
                { label: '9:16', value: '9:16' },
                { label: '1:1', value: '1:1' },
              ]}
              onChange={(val) =>
                updateDefaultField('defaultAspect', String(val) as AspectRatio)
              }
            />
          </UIField>

          <UIField label={t('settings.themeLabel', undefined, 'Default stage palette')}>
            <UISegmented
              value={activeDraft.defaultTheme}
              options={[
                { label: t('settings.themeObsidian', undefined, 'Obsidian'), value: 'obsidian' },
                { label: t('settings.themePaper', undefined, 'Paper'), value: 'paper' },
              ]}
              onChange={(val) =>
                updateDefaultField('defaultTheme', String(val) as ThemeMode)
              }
            />
          </UIField>

          <UIField
            label={t('settings.bgmLabel', undefined, 'Default background music')}
            htmlFor="video-default-bgm"
          >
            <UISelect
              id="video-default-bgm"
              fullWidth
              value={activeDraft.defaultBgmPreset}
              options={[
                { label: 'Obsidian Pulse (116 BPM)', value: 'obsidian-pulse' },
                { label: 'Minimal Grid (108 BPM)', value: 'minimal-grid' },
                { label: 'Launch Drive (124 BPM)', value: 'launch-drive' },
              ]}
              onChange={(val) =>
                updateDefaultField(
                  'defaultBgmPreset',
                  String(val) as VideoPluginSettings['defaultBgmPreset'],
                )
              }
            />
          </UIField>
        </div>
      </section>

      <div className={styles.settingsFooterBar}>
        <UIButton
          variant="default"
          disabled={!isDirty || isSaving}
          onClick={() => {
            setProjectDraft(baseProject);
            setUserDraft(baseUser);
            setSaveError(null);
          }}
        >
          {t('common.cancel', undefined, 'Cancel')}
        </UIButton>
        <UIButton
          variant="primary"
          disabled={
            !isDirty ||
            (canManageProjectSettings && projectDraft.engineUrl.trim().length === 0)
          }
          loading={isSaving}
          onClick={() => void handleSave()}
        >
          {t('settings.save', undefined, 'Save settings')}
        </UIButton>
      </div>
    </div>
  );
}
