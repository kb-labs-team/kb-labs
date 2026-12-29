/**
 * @module @kb-labs/studio-app/modules/plugins/pages/plugin-settings-page
 *
 * Human-first, hairline-grouped Plugin Settings page (ADR-0065 / S-417 / S-418):
 *   - Lives at `/marketplace/settings?pluginId=...` (avoids `/plugins/` proxy collision).
 *   - Uses `useShellBack({ to: '/marketplace' })`, typographic `UIPageHeader` with
 *     integrated `UITabs` (single hairline separator).
 *   - Groups fields by section with horizontal controls for toggles/numbers/short enums,
 *     restrained provenance notes (no pill soup), and a floating Save bar when dirty.
 */

import * as React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  UIAlert,
  UIButton,
  UIEmptyState,
  UIInput,
  UIInputNumber,
  UIInputTextArea,
  UIMessage,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeletonDetail,
  UIStatusMark,
  UISwitch,
  UITabs,
  UITag,
} from '@kb-labs/studio-ui-kit';
import {
  KBError,
  usePatchPluginSettings,
  usePluginSettings,
  useProjectPlugins,
  type PluginSettingsDocument,
  type PluginSettingsScope,
} from '@kb-labs/studio-data-client';
import { useLocale, useShellBack } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import {
  humanizeFieldDescription,
  humanizeFieldKey,
  humanizeSectionKey,
  isPlainObject,
  smartNumberStep,
} from '@/modules/admin/humanize-config';
import { packageDisplayName } from '../model/marketplace-catalog';
import { resolveEffectivePluginSettingsMeta } from '../utils/plugin-settings-navigation';
import {
  fetchDependentTriggers,
  manifestDeclaresEvents,
  type DependentTriggersResult,
} from '../api/dependent-triggers';
import styles from './plugin-settings-page.module.css';

interface JsonSchemaProperty {
  type?: string | string[];
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  integer?: boolean;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
}

interface FlattenedField {
  path: string;
  sectionKey: string;
  leafKey: string;
  title?: string;
  description?: string;
  schema: JsonSchemaProperty;
}

function primarySchemaType(schema: JsonSchemaProperty): string | undefined {
  if (typeof schema.type === 'string') {
    return schema.type;
  }
  if (Array.isArray(schema.type)) {
    return schema.type.find((item) => item !== 'null') ?? schema.type[0];
  }
  if (schema.properties) {
    return 'object';
  }
  if (schema.enum) {
    return 'enum';
  }
  return undefined;
}

function flattenJsonSchema(
  schema: Record<string, unknown> | null,
  prefix = '',
  sectionKey = 'general',
  allowedPaths?: ReadonlySet<string>,
): FlattenedField[] {
  if (!schema || !isPlainObject(schema.properties)) {
    return [];
  }
  const fields: FlattenedField[] = [];
  for (const [key, rawProp] of Object.entries(schema.properties)) {
    if (!isPlainObject(rawProp)) {
      continue;
    }
    const prop = rawProp as JsonSchemaProperty;
    const fullPath = prefix ? `${prefix}.${key}` : key;
    const nextSection = prefix === '' ? key : sectionKey;
    const type = primarySchemaType(prop);

    if (type === 'object' && isPlainObject(prop.properties)) {
      fields.push(...flattenJsonSchema(prop as Record<string, unknown>, fullPath, nextSection, allowedPaths));
      continue;
    }
    if (allowedPaths && !allowedPaths.has(fullPath)) {
      continue;
    }
    fields.push({
      path: fullPath,
      sectionKey: prefix === '' ? 'general' : sectionKey,
      leafKey: key,
      ...(typeof prop.title === 'string' ? { title: prop.title } : {}),
      ...(typeof prop.description === 'string' ? { description: prop.description } : {}),
      schema: prop,
    });
  }
  return fields;
}

function readByDottedPath(obj: Record<string, unknown>, dottedPath: string): unknown {
  const parts = dottedPath.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (!isPlainObject(current) || !(part in current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function StringListEditor({
  value,
  disabled,
  placeholder,
  addLabel,
  onChange,
}: {
  value: string[];
  disabled?: boolean;
  placeholder: string;
  addLabel: string;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = React.useState('');

  const addItem = () => {
    const trimmed = draft.trim();
    if (!trimmed || value.includes(trimmed)) {
      setDraft('');
      return;
    }
    onChange([...value, trimmed]);
    setDraft('');
  };

  return (
    <div>
      {value.length > 0 && (
        <div className={styles.tagsRow}>
          {value.map((item) => (
            <UITag
              key={item}
              closable={!disabled}
              onClose={() => onChange(value.filter((entry) => entry !== item))}
            >
              {item}
            </UITag>
          ))}
        </div>
      )}
      {!disabled && (
        <div className={styles.tagInputRow}>
          <UIInput
            value={draft}
            placeholder={placeholder}
            onChange={setDraft}
            onPressEnter={addItem}
          />
          <UIButton onClick={addItem} disabled={!draft.trim()}>
            {addLabel}
          </UIButton>
        </div>
      )}
    </div>
  );
}

function ScopeSettingsEditor({
  projectId,
  pluginId,
  scope,
}: {
  projectId: string;
  pluginId: string;
  scope: PluginSettingsScope;
}) {
  const { locale, t } = useLocale();
  const { projectPlugins: source } = useDataSources();
  const query = usePluginSettings(source, projectId, pluginId, scope);
  const patch = usePatchPluginSettings(source);

  const [dirtySet, setDirtySet] = React.useState<Record<string, unknown>>({});
  const [dirtyUnset, setDirtyUnset] = React.useState<string[]>([]);
  const [jsonText, setJsonText] = React.useState('');
  const [jsonDirty, setJsonDirty] = React.useState(false);
  const [jsonFieldErrors, setJsonFieldErrors] = React.useState<Record<string, string>>({});
  const [saveError, setSaveError] = React.useState<{ code?: string; message: string; hint?: string } | null>(null);

  const doc: PluginSettingsDocument | undefined = query.data;

  React.useEffect(() => {
    setDirtySet({});
    setDirtyUnset([]);
    setJsonFieldErrors({});
    setSaveError(null);
    if (doc) {
      setJsonText(JSON.stringify(doc.values ?? {}, null, 2));
      setJsonDirty(false);
    }
  }, [doc?.revision, doc?.scope, doc?.pluginId]);

  if (query.isLoading) {
    return <UISkeletonDetail variant="page" />;
  }

  if (query.isError) {
    const err = query.error;
    const isForbidden = err instanceof KBError && (
      err.status === 403
      || err.code === 'KB_FORBIDDEN'
      || err.code === 'KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN'
    );
    if (isForbidden) {
      return (
        <UIAlert
          variant="warning"
          showIcon
          message={t('plugins.settings.forbiddenTitle', undefined, 'Settings unavailable')}
          description={
            err instanceof KBError && err.message
              ? err.message
              : t(
                  'plugins.settings.forbiddenDescription',
                  undefined,
                  'You do not have permission to view or edit settings for this plugin.',
                )
          }
        />
      );
    }
    return (
      <UIAlert
        variant="error"
        showIcon
        message={err instanceof KBError ? err.message : t('plugins.settings.loadError', undefined, 'Failed to load plugin settings.')}
        description={err instanceof KBError ? err.hint : undefined}
        action={
          <UIButton size="sm" onClick={() => void query.refetch()}>
            {t('plugins.common.retry', undefined, 'Retry')}
          </UIButton>
        }
      />
    );
  }

  if (!doc) {
    return (
      <UIEmptyState
        title={t('plugins.settings.emptyTitle', undefined, 'No settings available')}
        description={t('plugins.settings.emptyDescription', undefined, 'This plugin does not expose configurable settings for this scope.')}
      />
    );
  }

  const allowedUserPaths =
    scope === 'user' && doc.userOverridable.length > 0
      ? new Set(doc.userOverridable)
      : undefined;
  const fields =
    doc.schemaMode === 'json-schema'
      ? flattenJsonSchema(doc.schema, '', 'general', allowedUserPaths)
      : [];
  const useJsonFallback = doc.schemaMode !== 'json-schema' || fields.length === 0;
  const dirtyCount = useJsonFallback
    ? (jsonDirty ? 1 : 0)
    : Object.keys(dirtySet).length + dirtyUnset.length;
  const isDirty = dirtyCount > 0;
  const hasInvalidJsonField = Object.keys(jsonFieldErrors).length > 0;

  const groupedSections: Array<{ key: string; fields: FlattenedField[] }> = [];
  for (const field of fields) {
    const existing = groupedSections.find((s) => s.key === field.sectionKey);
    if (existing) {
      existing.fields.push(field);
    } else {
      groupedSections.push({ key: field.sectionKey, fields: [field] });
    }
  }

  const setFieldValue = (fieldPath: string, nextValue: unknown) => {
    setSaveError(null);
    setDirtySet((prev) => ({ ...prev, [fieldPath]: nextValue }));
    setDirtyUnset((prev) => prev.filter((item) => item !== fieldPath));
  };

  const resetFieldToInherited = (fieldPath: string) => {
    setSaveError(null);
    setDirtySet((prev) => {
      const next = { ...prev };
      delete next[fieldPath];
      return next;
    });
    setDirtyUnset((prev) => (prev.includes(fieldPath) ? prev : [...prev, fieldPath]));
  };

  const handleDiscard = () => {
    setDirtySet({});
    setDirtyUnset([]);
    setJsonFieldErrors({});
    setSaveError(null);
    setJsonText(JSON.stringify(doc.values ?? {}, null, 2));
    setJsonDirty(false);
  };

  const handleSave = async () => {
    setSaveError(null);
    try {
      if (useJsonFallback) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(jsonText || '{}');
        } catch {
          setSaveError({
            message: t('plugins.settings.invalidJson', undefined, 'Settings JSON is invalid. Fix syntax errors before saving.'),
          });
          return;
        }
        if (!isPlainObject(parsed)) {
          setSaveError({
            message: t('plugins.settings.invalidJsonObject', undefined, 'Settings must be a JSON object.'),
          });
          return;
        }
        const setPayload: Record<string, unknown> = {};
        if (scope === 'user' && doc.userOverridable.length > 0) {
          for (const keyPath of doc.userOverridable) {
            const val = readByDottedPath(parsed, keyPath);
            if (val !== undefined) {
              setPayload[keyPath] = val;
            }
          }
        } else {
          Object.assign(setPayload, parsed);
        }
        await patch.mutateAsync({
          projectId,
          pluginId,
          scope,
          expectedRevision: doc.revision,
          ...(doc.registrationId ? { registrationId: doc.registrationId } : {}),
          set: setPayload,
        });
      } else {
        await patch.mutateAsync({
          projectId,
          pluginId,
          scope,
          expectedRevision: doc.revision,
          ...(doc.registrationId ? { registrationId: doc.registrationId } : {}),
          ...(Object.keys(dirtySet).length > 0 ? { set: dirtySet } : {}),
          ...(dirtyUnset.length > 0 ? { unset: dirtyUnset } : {}),
        });
      }
      UIMessage.success(t('plugins.settings.savedToast', undefined, 'Settings saved.'));
    } catch (error) {
      if (error instanceof KBError) {
        setSaveError({ code: error.code, message: error.message, hint: error.hint });
      } else {
        setSaveError({
          message: error instanceof Error ? error.message : t('plugins.settings.saveError', undefined, 'Failed to save settings.'),
        });
      }
    }
  };

  const renderProvenanceNote = (layer: string | undefined, canReset: boolean, fieldPath: string) => {
    if (layer === scope) {
      return (
        <span className={styles.provenanceNote}>
          <span className={`${styles.statusDot} ${scope === 'user' ? styles.statusDotUser : ''}`} />
          <span>{t('plugins.settings.customized', undefined, 'Customized')}</span>
          {canReset && (
            <UIButton variant="text" size="sm" onClick={() => resetFieldToInherited(fieldPath)}>
              {t('plugins.settings.resetToInherited', undefined, 'Reset to inherited')}
            </UIButton>
          )}
        </span>
      );
    }
    if (layer === 'project' || layer === 'overlay') {
      return (
        <span className={styles.provenanceNote}>
          {t('plugins.settings.inheritedProject', undefined, 'Inherited from project')}
        </span>
      );
    }
    if (layer === 'platform' || layer === 'local' || layer === 'container') {
      return (
        <span className={styles.provenanceNote}>
          {t('plugins.settings.inheritedPlatform', undefined, 'Inherited from platform')}
        </span>
      );
    }
    return null;
  };

  return (
    <div className={styles.body}>
      {saveError && (
        <UIAlert
          variant="error"
          showIcon
          className={styles.notice}
          message={saveError.message}
          description={saveError.hint}
          action={
            saveError.code === 'KB_CONFIG_CONFLICT' ? (
              <UIButton size="sm" onClick={() => void query.refetch()}>
                {t('plugins.settings.reloadLatest', undefined, 'Reload latest')}
              </UIButton>
            ) : undefined
          }
        />
      )}

      {useJsonFallback ? (
        <section className={styles.section}>
          {doc.schemaMode === 'zod-json-editor' && (
            <p className={`${styles.fieldDescription} ${styles.zodNotice}`}>
              {t(
                'plugins.settings.zodFallbackNotice',
                undefined,
                'This plugin validates settings with a runtime schema. Edit the JSON document below; validation runs on save.',
              )}
            </p>
          )}
          <UIInputTextArea
            aria-label={t('plugins.settings.jsonEditorAria', undefined, 'Plugin settings JSON')}
            className={styles.monoTextarea}
            rows={14}
            value={jsonText}
            disabled={doc.readOnly}
            onChange={(event) => {
              setSaveError(null);
              setJsonText(event.target.value);
              setJsonDirty(true);
            }}
          />
        </section>
      ) : (
        groupedSections.map((section) => (
          <section key={section.key} className={styles.section}>
            <h2 className={styles.sectionTitle}>{humanizeSectionKey(section.key, locale)}</h2>
            <div className={styles.sectionCard}>
              {section.fields.map((field) => {
                const propType = primarySchemaType(field.schema);
                const label = field.title ?? humanizeFieldKey(field.leafKey, locale);
                const currentLayer = doc.provenance[field.path]?.layer;
                const isUnsetQueued = dirtyUnset.includes(field.path);
                const value = isUnsetQueued
                  ? undefined
                  : field.path in dirtySet
                    ? dirtySet[field.path]
                    : readByDottedPath(doc.effectiveValues, field.path) ?? field.schema.default;
                const canReset = !doc.readOnly && currentLayer === scope && !isUnsetQueued;

                const isCompact = propType === 'boolean' || propType === 'number' || propType === 'integer' || Array.isArray(field.schema.enum);

                let control: React.ReactNode;
                if (propType === 'boolean') {
                  control = (
                    <UISwitch
                      aria-label={field.path}
                      checked={Boolean(value)}
                      disabled={doc.readOnly}
                      onChange={(checked) => setFieldValue(field.path, checked)}
                    />
                  );
                } else if (Array.isArray(field.schema.enum)) {
                  control = (
                    <UISelect
                      aria-label={field.path}
                      style={{ minWidth: 180 }}
                      options={field.schema.enum.map((entry) => ({
                        label: String(entry),
                        value: typeof entry === 'number' ? entry : String(entry),
                      }))}
                      value={value as string | number | undefined}
                      disabled={doc.readOnly}
                      onChange={(next) => setFieldValue(field.path, next)}
                    />
                  );
                } else if (propType === 'number' || propType === 'integer') {
                  control = (
                    <UIInputNumber
                      aria-label={field.path}
                      style={{ width: 120 }}
                      value={typeof value === 'number' ? value : null}
                      min={field.schema.minimum}
                      max={field.schema.maximum}
                      step={smartNumberStep(field.path, field.schema, value)}
                      disabled={doc.readOnly}
                      onChange={(next) => {
                        if (typeof next === 'number' && Number.isFinite(next)) {
                          setFieldValue(field.path, next);
                        }
                      }}
                    />
                  );
                } else if (propType === 'array' && primarySchemaType(field.schema.items ?? {}) === 'string') {
                  const list = Array.isArray(value) ? value.map(String) : [];
                  control = (
                    <StringListEditor
                      value={list}
                      disabled={doc.readOnly}
                      placeholder={t('plugins.settings.addTagPlaceholder', undefined, 'Add value…')}
                      addLabel={t('plugins.settings.addTag', undefined, 'Add')}
                      onChange={(next) => setFieldValue(field.path, next)}
                    />
                  );
                } else if (propType === 'array' || propType === 'object') {
                  const serialized =
                    typeof value === 'string' ? value : JSON.stringify(value ?? (propType === 'array' ? [] : {}), null, 2);
                  control = (
                    <div>
                      <UIInputTextArea
                        aria-label={field.path}
                        className={styles.monoTextarea}
                        rows={4}
                        value={serialized}
                        disabled={doc.readOnly}
                        onChange={(event) => {
                          const raw = event.target.value;
                          try {
                            const parsed = JSON.parse(raw);
                            setJsonFieldErrors((prev) => {
                              const next = { ...prev };
                              delete next[field.path];
                              return next;
                            });
                            setFieldValue(field.path, parsed);
                          } catch {
                            setJsonFieldErrors((prev) => ({
                              ...prev,
                              [field.path]: t('plugins.settings.invalidJson', undefined, 'Settings JSON is invalid. Fix syntax errors before saving.'),
                            }));
                            setDirtySet((prev) => ({ ...prev, [field.path]: raw }));
                          }
                        }}
                      />
                      {jsonFieldErrors[field.path] && (
                        <p className={styles.fieldDescription} style={{ color: 'var(--error)' }}>
                          {jsonFieldErrors[field.path]}
                        </p>
                      )}
                    </div>
                  );
                } else {
                  control = (
                    <UIInput
                      aria-label={field.path}
                      value={value === undefined || value === null ? '' : String(value)}
                      disabled={doc.readOnly}
                      onChange={(next) => setFieldValue(field.path, next)}
                    />
                  );
                }

                const fieldDescription = humanizeFieldDescription(field.path, field.description, locale);
                return (
                  <div key={field.path} className={isCompact ? styles.row : styles.rowStacked}>
                    <div className={styles.rowInfo}>
                      <div className={styles.labelLine}>
                        <span className={styles.fieldLabel}>{label}</span>
                        {renderProvenanceNote(currentLayer, canReset, field.path)}
                      </div>
                      {fieldDescription && <p className={styles.fieldDescription}>{fieldDescription}</p>}
                    </div>
                    <div className={isCompact ? styles.controlCompact : styles.controlWide}>{control}</div>
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}

      {!doc.readOnly && isDirty && (
        <div className={styles.saveBar}>
          <span className={styles.saveBarCount}>
            {t('plugins.settings.unsavedChanges', { count: dirtyCount }, '{count} unsaved changes')}
          </span>
          <div className={styles.saveBarActions}>
            <UIButton disabled={patch.isPending} onClick={handleDiscard}>
              {t('plugins.settings.discard', undefined, 'Discard changes')}
            </UIButton>
            <UIButton
              variant="primary"
              disabled={hasInvalidJsonField}
              loading={patch.isPending}
              onClick={() => void handleSave()}
            >
              {t('plugins.settings.save', undefined, 'Save changes')}
            </UIButton>
          </div>
        </div>
      )}
    </div>
  );
}

function PluginAutomationsSection({
  projectId,
  pluginId,
}: {
  projectId: string;
  pluginId: string;
}) {
  const { locale, t } = useLocale();
  const isRu = locale.startsWith('ru');
  const sources = useDataSources();
  const [dependent, setDependent] = React.useState<DependentTriggersResult | null>(null);
  const [manifestHasEvents, setManifestHasEvents] = React.useState(false);

  React.useEffect(() => {
    const controller = new AbortController();
    setDependent(null);
    void fetchDependentTriggers(projectId, pluginId, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setDependent(result);
      }
    });
    const pluginsSource = sources?.plugins;
    if (pluginsSource && typeof pluginsSource.getPlugins === 'function') {
      void pluginsSource
        .getPlugins()
        .then((res) => {
          if (controller.signal.aborted) {
            return;
          }
          const matched = res?.manifests?.find((entry) => entry.pluginId === pluginId);
          setManifestHasEvents(manifestDeclaresEvents(matched?.manifest));
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setManifestHasEvents(false);
          }
        });
    } else {
      setManifestHasEvents(false);
    }
    return () => {
      controller.abort();
    };
  }, [projectId, pluginId, sources]);

  const triggers = dependent?.triggers ?? [];
  const shouldRender = manifestHasEvents || Boolean(dependent?.hasEvents) || triggers.length > 0;
  if (!shouldRender) {
    return null;
  }

  const connectHref = `/p/workflows/triggers?source=plugin:${encodeURIComponent(pluginId)}&create=1`;

  return (
    <section className={styles.section} aria-labelledby="plugin-automations-heading">
      <div className={styles.automationsHeader}>
        <h2 id="plugin-automations-heading" className={styles.sectionTitle}>
          {t('plugins.settings.automationsTitle', undefined, isRu ? 'Автоматизации' : 'Automations')}
        </h2>
        <Link to={connectHref} className={styles.connectWorkflowLink}>
          {t(
            'plugins.settings.connectWorkflow',
            undefined,
            isRu ? '+ Подключить workflow' : '+ Connect workflow',
          )}
        </Link>
      </div>
      <div className={styles.sectionCard}>
        {triggers.length === 0 ? (
          <div className={styles.automationsEmpty}>
            {t(
              'plugins.settings.automationsEmpty',
              undefined,
              isRu
                ? 'Этот плагин публикует события. Подключите workflow, чтобы реагировать на них автоматически.'
                : 'This plugin publishes domain events. Connect a workflow to react automatically.',
            )}
          </div>
        ) : (
          triggers.map((trigger) => {
            const isActive = trigger.enabled && trigger.status !== 'paused' && trigger.status !== 'disabled';
            return (
              <div key={trigger.subscriptionId} className={styles.row}>
                <div className={styles.rowInfo}>
                  <div className={styles.labelLine}>
                    <span className={styles.fieldLabel}>{trigger.name}</span>
                    <UIStatusMark
                      tone={isActive ? 'success' : 'default'}
                      label={
                        isActive
                          ? t('plugins.settings.triggerActive', undefined, isRu ? 'Активен' : 'Active')
                          : t('plugins.settings.triggerPaused', undefined, isRu ? 'На паузе' : 'Paused')
                      }
                    />
                  </div>
                  {(trigger.event || trigger.workflowRef) && (
                    <div className={styles.automationMeta}>
                      {trigger.event && <span className={styles.automationEvent}>{trigger.event}</span>}
                      {trigger.workflowRef && <span>→ {trigger.workflowRef}</span>}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

export function PluginSettingsPage() {
  useShellBack({ to: '/marketplace' });
  const { locale, t } = useLocale();
  const auth = useAuth();
  const { registry, loading: registryLoading } = useRegistryV2();
  const [params, setParams] = useSearchParams();
  const { projectId } = useProjectContext();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const { projectPlugins: source } = useDataSources();
  const pluginId = params.get('pluginId')?.trim() ?? '';
  const requestedScope = params.get('scope') === 'user' ? 'user' : 'project';

  const listQuery = useProjectPlugins(source, projectId);
  const pluginEntry = listQuery.data?.find((entry) => entry.id === pluginId);
  const registeredPlugin = registry.plugins.find((entry) => entry.pluginId === pluginId);
  const permissions = auth?.status === 'authenticated' ? auth.permissions : undefined;
  const authEnabled = auth?.status === 'authenticated' && Boolean(auth.enforcePluginAccess);
  const meta = resolveEffectivePluginSettingsMeta({
    pluginId,
    settingsMeta: pluginEntry?.settingsMeta,
    registryPlugins: registry.plugins,
    permissions,
    authEnabled,
  });

  const hasExplicitAuthDenial = Boolean(
    authEnabled
    && permissions
    && !permissions.has('*')
    && !permissions.has('plugins:write')
    && !permissions.has(`plugin:${pluginId}:access`),
  );

  const canProject = meta ? Boolean(meta.canEditProject) : !hasExplicitAuthDenial;
  const canUser = meta ? Boolean(meta.canEditUser) : false;

  const effectiveScope: PluginSettingsScope =
    requestedScope === 'user' && (canUser || !meta)
      ? 'user'
      : canProject
        ? 'project'
        : canUser
          ? 'user'
          : requestedScope;

  const localizedName = locale !== 'en' ? manifestI18n[pluginId]?.manifest?.display?.name : undefined;
  const pageTitle =
    localizedName
    || pluginEntry?.displayName
    || registeredPlugin?.displayName
    || (pluginId ? packageDisplayName(pluginId, 'plugin') : t('plugins.settings.title', undefined, 'Plugin settings'));

  if (!pluginId || !projectId) {
    return (
      <UIPage width="narrow">
        <UIPageHeader title={t('plugins.settings.title', undefined, 'Plugin settings')} />
        <UIEmptyState
          title={t('plugins.settings.missingContextTitle', undefined, 'Select a plugin')}
          description={t('plugins.settings.missingContextDescription', undefined, 'Open settings from a project plugin to edit its configuration.')}
        />
      </UIPage>
    );
  }

  if ((listQuery.isLoading || registryLoading) && !meta) {
    return (
      <UIPage width="narrow">
        <UIPageHeader title={pageTitle} />
        <UISkeletonDetail variant="page" />
      </UIPage>
    );
  }

  if ((meta && !meta.canEditProject && !meta.canEditUser) || (!meta && hasExplicitAuthDenial)) {
    return (
      <UIPage width="narrow">
        <UIPageHeader title={pageTitle} />
        <UIAlert
          variant="warning"
          showIcon
          message={t('plugins.settings.forbiddenTitle', undefined, 'Settings unavailable')}
          description={t(
            'plugins.settings.forbiddenDescription',
            undefined,
            'You do not have permission to view or edit settings for this plugin.',
          )}
        />
      </UIPage>
    );
  }

  const tabsNode = canProject && canUser ? (
    <UITabs
      activeKey={effectiveScope}
      items={[
        { key: 'project', label: t('plugins.settings.tabProject', undefined, 'Project settings'), children: null },
        { key: 'user', label: t('plugins.settings.tabUser', undefined, 'My preferences'), children: null },
      ]}
      onChange={(nextKey) => {
        const next = new URLSearchParams(params);
        next.set('scope', nextKey);
        setParams(next, { replace: true });
      }}
    />
  ) : undefined;

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={pageTitle}
        description={t(
          'plugins.settings.immediateApplyNotice',
          undefined,
          'Changes apply on the next run — no host restart required.',
        )}
        tabs={tabsNode}
      />
      <ScopeSettingsEditor projectId={projectId} pluginId={pluginId} scope={effectiveScope} />
      <PluginAutomationsSection projectId={projectId} pluginId={pluginId} />
    </UIPage>
  );
}
