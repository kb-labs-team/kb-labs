import { UICard } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import clsx from 'clsx';
import styles from './permissions.module.css';

interface PlatformServicePermissionObject {
  models?: string[];
  collections?: string[];
  namespaces?: string[];
  paths?: string[];
  publish?: string[];
  subscribe?: string[];
}

interface PlatformServicesPermissions {
  llm?: boolean | PlatformServicePermissionObject;
  vectorStore?: boolean | PlatformServicePermissionObject;
  cache?: boolean | PlatformServicePermissionObject;
  storage?: boolean | PlatformServicePermissionObject;
  analytics?: boolean | PlatformServicePermissionObject;
  embeddings?: boolean | PlatformServicePermissionObject;
  events?: boolean | PlatformServicePermissionObject;
}

interface PlatformServicesProps {
  permissions: PlatformServicesPermissions;
}

interface ServiceRow {
  key: string;
  label: string;
  enabled: boolean;
  scopes: Array<{ label: string; values: string[] }>;
}

export function PlatformServices({ permissions }: PlatformServicesProps) {
  const { t } = useLocale();
  const rows: ServiceRow[] = [];

  if (permissions.llm !== undefined) {
    const obj = typeof permissions.llm === 'object' ? permissions.llm : undefined;
    rows.push({
      key: 'llm',
      label: t('plugins.permissions.llmService', undefined, 'LLM Service'),
      enabled: Boolean(permissions.llm),
      scopes: obj?.models?.length ? [{ label: t('plugins.permissions.models', undefined, 'Models'), values: obj.models }] : [],
    });
  }

  if (permissions.vectorStore !== undefined) {
    const obj = typeof permissions.vectorStore === 'object' ? permissions.vectorStore : undefined;
    rows.push({
      key: 'vectorStore',
      label: t('plugins.permissions.vectorStore', undefined, 'Vector Store'),
      enabled: Boolean(permissions.vectorStore),
      scopes: obj?.collections?.length ? [{ label: t('plugins.permissions.collections', undefined, 'Collections'), values: obj.collections }] : [],
    });
  }

  if (permissions.cache !== undefined) {
    const obj = typeof permissions.cache === 'object' ? permissions.cache : undefined;
    rows.push({
      key: 'cache',
      label: t('plugins.permissions.cache', undefined, 'Cache'),
      enabled: Boolean(permissions.cache),
      scopes: obj?.namespaces?.length ? [{ label: t('plugins.permissions.namespaces', undefined, 'Namespaces'), values: obj.namespaces }] : [],
    });
  }

  if (permissions.storage !== undefined) {
    const obj = typeof permissions.storage === 'object' ? permissions.storage : undefined;
    rows.push({
      key: 'storage',
      label: t('plugins.permissions.storage', undefined, 'Storage'),
      enabled: Boolean(permissions.storage),
      scopes: obj?.paths?.length ? [{ label: t('plugins.permissions.paths', undefined, 'Paths'), values: obj.paths }] : [],
    });
  }

  if (permissions.analytics !== undefined) {
    rows.push({
      key: 'analytics',
      label: t('plugins.permissions.analytics', undefined, 'Analytics'),
      enabled: Boolean(permissions.analytics),
      scopes: [],
    });
  }

  if (permissions.embeddings !== undefined) {
    rows.push({
      key: 'embeddings',
      label: t('plugins.permissions.embeddings', undefined, 'Embeddings'),
      enabled: Boolean(permissions.embeddings),
      scopes: [],
    });
  }

  if (permissions.events !== undefined) {
    const obj = typeof permissions.events === 'object' ? permissions.events : undefined;
    const scopes: Array<{ label: string; values: string[] }> = [];
    if (obj?.publish?.length) {
      scopes.push({ label: t('plugins.permissions.publish', undefined, 'Publish'), values: obj.publish });
    }
    if (obj?.subscribe?.length) {
      scopes.push({ label: t('plugins.permissions.subscribe', undefined, 'Subscribe'), values: obj.subscribe });
    }
    rows.push({
      key: 'events',
      label: t('plugins.permissions.eventBus', undefined, 'Event Bus'),
      enabled: Boolean(permissions.events),
      scopes,
    });
  }

  if (rows.length === 0) {
    return null;
  }

  return (
    <UICard
      title={t('plugins.permissions.platformTitle', undefined, 'Platform Services')}
      subtitle={t('plugins.permissions.platformSubtitle', undefined, 'Access to KB Labs platform services such as LLM, vector store, cache, and analytics.')}
    >
      <div className={styles.serviceList}>
        {rows.map((row) => (
          <div key={row.key} className={styles.serviceRow}>
            <div className={styles.serviceMeta}>
              <span
                className={clsx(styles.serviceDot, row.enabled && styles.serviceDotEnabled)}
                aria-hidden="true"
              />
              <span className={styles.serviceName}>{row.label}</span>
              <span className={styles.serviceState}>{row.enabled ? t('plugins.common.enabled', undefined, 'Enabled') : t('plugins.common.disabled', undefined, 'Disabled')}</span>
            </div>
            {row.scopes.length > 0 && (
              <div className={styles.serviceScopes}>
                {row.scopes.map((scope) => (
                  <div key={scope.label} className={styles.scopeGroup}>
                    <span className={styles.scopeLabel}>{scope.label}</span>
                    <div className={styles.codeList}>
                      {scope.values.map((val, idx) => (
                        <code key={idx} className={styles.codeChip}>
                          {val}
                        </code>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </UICard>
  );
}
