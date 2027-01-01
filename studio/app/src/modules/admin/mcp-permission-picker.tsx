/**
 * @module @kb-labs/studio-app/modules/admin/mcp-permission-picker
 *
 * Vercel/Linear-grade grouped permission picker for project-scoped MCP tokens:
 *   - Humanizes plugin IDs and strips raw `plugin:@kb-labs/...:access` noise
 *     from primary labels while keeping compact monospace IDs as Tier-4 hints.
 *   - Sticky search bar with live selected counter (`tabular-nums`) and
 *     Select all / Clear controls.
 *   - Clean 2-column responsive interactive grid grouped into Plugins and
 *     Platform & projects.
 */

import * as React from 'react';
import { UIButton, UICheckbox, UIInput, UITooltip } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './mcp-permission-picker.module.css';

export interface CatalogPermissionItem {
  id?: string;
  permissionId?: string;
  title?: string;
  description?: string;
}

export interface RawRbacCatalog {
  platformPermissions?: ReadonlyArray<string | CatalogPermissionItem>;
  plugins?: ReadonlyArray<{
    pluginId: string;
    title?: string;
    displayName?: string;
    accessPermission?: CatalogPermissionItem;
    accessPermissionId?: string;
    capabilities?: readonly CatalogPermissionItem[];
  }>;
}

export interface NormalizedPermissionOption {
  value: string;
  title: string;
  meta?: string;
  description?: string;
  group: 'plugins' | 'platform';
  searchText: string;
}

const ACRONYMS: Readonly<Record<string, string>> = {
  ai: 'AI',
  api: 'API',
  ci: 'CI',
  cli: 'CLI',
  iam: 'IAM',
  id: 'ID',
  llm: 'LLM',
  mcp: 'MCP',
  oidc: 'OIDC',
  pr: 'PR',
  qa: 'QA',
  rbac: 'RBAC',
  sdk: 'SDK',
  ui: 'UI',
  url: 'URL',
};

const PLATFORM_DOMAIN_LABELS: Readonly<Record<string, { en: string; ru: string }>> = {
  activity: { en: 'Activity', ru: 'Активность' },
  analytics: { en: 'Analytics', ru: 'Аналитика' },
  audit: { en: 'Audit', ru: 'Аудит' },
  auth: { en: 'Auth', ru: 'Авторизация' },
  iam: { en: 'Access', ru: 'Доступ' },
  invites: { en: 'Invites', ru: 'Приглашения' },
  logs: { en: 'Logs', ru: 'Логи' },
  machine: { en: 'Nodes', ru: 'Ноды' },
  marketplace: { en: 'Marketplace', ru: 'Маркетплейс' },
  observability: { en: 'Observability', ru: 'Наблюдаемость' },
  platform: { en: 'Platform', ru: 'Платформа' },
  'platform-settings': { en: 'Platform settings', ru: 'Настройки платформы' },
  plugins: { en: 'Plugins', ru: 'Плагины' },
  project: { en: 'Project', ru: 'Проект' },
  projects: { en: 'Projects', ru: 'Проекты' },
  registry: { en: 'Registry', ru: 'Registry' },
  tokens: { en: 'Tokens', ru: 'Токены' },
  users: { en: 'Users', ru: 'Пользователи' },
  workflow: { en: 'Workflow', ru: 'Workflow' },
  workflows: { en: 'Workflows', ru: 'Workflow' },
};

const PLATFORM_ACTION_LABELS: Readonly<Record<string, { en: string; ru: string }>> = {
  admin: { en: 'Admin', ru: 'Управление' },
  approve: { en: 'Approve', ru: 'Одобрение' },
  create: { en: 'Create', ru: 'Создание' },
  delete: { en: 'Delete', ru: 'Удаление' },
  execute: { en: 'Run', ru: 'Запуск' },
  install: { en: 'Install', ru: 'Установка' },
  manage: { en: 'Manage', ru: 'Управление' },
  read: { en: 'Read', ru: 'Чтение' },
  run: { en: 'Run', ru: 'Запуск' },
  write: { en: 'Edit', ru: 'Изменение' },
};

function titleCaseSegment(segment: string): string {
  const lower = segment.toLowerCase();
  if (lower in ACRONYMS) {
    return ACRONYMS[lower]!;
  }
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function humanizePluginId(pluginId: string): string {
  const stripped = pluginId.replace(/^@[^/]+\//, '');
  const words = stripped
    .split(/[-_/]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (words.length === 0) {
    return pluginId;
  }
  return words.map(titleCaseSegment).join(' ');
}

function humanizePlatformPermission(id: string, locale: string): string {
  const parts = id.split(':').filter(Boolean);
  if (parts.length === 0) {
    return id;
  }
  const domain = parts[0]!;
  const domainEntry = PLATFORM_DOMAIN_LABELS[domain];
  const domainLabel = domainEntry
    ? (locale === 'ru' ? domainEntry.ru : domainEntry.en)
    : titleCaseSegment(domain);
  if (parts.length === 1) {
    return domainLabel;
  }
  const rest = parts.slice(1).map((seg) => {
    const action = PLATFORM_ACTION_LABELS[seg];
    return action
      ? (locale === 'ru' ? action.ru : action.en)
      : titleCaseSegment(seg);
  });
  return `${domainLabel} · ${rest.join(' / ')}`;
}

export function normalizeCatalogPermissions(
  catalog: RawRbacCatalog,
  locale: string = 'en',
): NormalizedPermissionOption[] {
  const out: NormalizedPermissionOption[] = [];
  const seen = new Set<string>();

  const pushOption = (option: NormalizedPermissionOption) => {
    if (!option.value || option.value === '*' || seen.has(option.value)) {
      return;
    }
    seen.add(option.value);
    out.push(option);
  };

  for (const plugin of catalog.plugins ?? []) {
    const rawTitle = plugin.title?.trim() || plugin.displayName?.trim();
    const pluginLabel = rawTitle || humanizePluginId(plugin.pluginId);
    const accessId =
      plugin.accessPermissionId
      ?? plugin.accessPermission?.id
      ?? plugin.accessPermission?.permissionId;
    if (accessId) {
      pushOption({
        value: accessId,
        title: pluginLabel,
        meta: plugin.pluginId,
        description: plugin.accessPermission?.description,
        group: 'plugins',
        searchText: `${pluginLabel} ${plugin.pluginId} ${accessId} ${plugin.accessPermission?.title ?? ''}`.toLowerCase(),
      });
    }
    for (const cap of plugin.capabilities ?? []) {
      const capId = cap.id ?? cap.permissionId;
      if (!capId || capId === accessId) {
        continue;
      }
      const capTitle = cap.title?.trim() || titleCaseSegment(capId.split(':').pop() ?? capId);
      pushOption({
        value: capId,
        title: `${pluginLabel} · ${capTitle}`,
        meta: capId,
        description: cap.description,
        group: 'plugins',
        searchText: `${pluginLabel} ${capTitle} ${plugin.pluginId} ${capId}`.toLowerCase(),
      });
    }
  }

  for (const entry of catalog.platformPermissions ?? []) {
    const rawId = typeof entry === 'string' ? entry : (entry.id ?? entry.permissionId);
    if (!rawId) {
      continue;
    }
    const rawTitle = typeof entry === 'string' ? undefined : entry.title?.trim();
    const looksRaw = !rawTitle || rawTitle === rawId || rawTitle.includes(':');
    const title = looksRaw ? humanizePlatformPermission(rawId, locale) : rawTitle;
    const description = typeof entry === 'string' ? undefined : entry.description;
    pushOption({
      value: rawId,
      title,
      meta: rawId,
      description,
      group: 'platform',
      searchText: `${title} ${rawId} ${description ?? ''}`.toLowerCase(),
    });
  }

  out.sort((a, b) => {
    if (a.group !== b.group) {
      return a.group === 'plugins' ? -1 : 1;
    }
    return a.title.localeCompare(b.title);
  });

  return out;
}

/** Check whether a caller permission set covers a specific candidate permission ID. */
export function permissionSetCovers(granted: ReadonlySet<string>, candidate: string): boolean {
  if (granted.has('*') || granted.has(candidate)) {
    return true;
  }
  for (const perm of granted) {
    if (perm.endsWith(':*') && candidate.startsWith(perm.slice(0, -1))) {
      return true;
    }
  }
  return false;
}

/** Narrow normalized catalog options to permissions the caller can legally delegate. */
export function filterGrantablePermissions(
  options: readonly NormalizedPermissionOption[],
  granted: ReadonlySet<string> | null | undefined,
): NormalizedPermissionOption[] {
  if (!granted) {
    return [...options];
  }
  return options.filter((opt) => permissionSetCovers(granted, opt.value));
}

export interface McpPermissionPickerProps {
  options: readonly NormalizedPermissionOption[];
  selected: readonly string[];
  onChange: (next: string[]) => void;
}

export function McpPermissionPicker({
  options,
  selected,
  onChange,
}: McpPermissionPickerProps) {
  const { t } = useLocale();
  const [search, setSearch] = React.useState('');

  const selectedSet = React.useMemo(() => new Set(selected), [selected]);

  const filtered = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) {
      return options;
    }
    return options.filter((opt) => opt.searchText.includes(q));
  }, [options, search]);

  const pluginOptions = React.useMemo(
    () => filtered.filter((opt) => opt.group === 'plugins'),
    [filtered],
  );
  const platformOptions = React.useMemo(
    () => filtered.filter((opt) => opt.group === 'platform'),
    [filtered],
  );

  const togglePermission = (value: string, checked: boolean) => {
    if (checked) {
      onChange([...new Set([...selected, value])]);
      return;
    }
    onChange(selected.filter((item) => item !== value));
  };

  const selectAllVisible = () => {
    const next = new Set(selected);
    for (const opt of filtered) {
      next.add(opt.value);
    }
    onChange([...next]);
  };

  const clearAll = () => {
    onChange([]);
  };

  const renderGroup = (
    key: string,
    title: string,
    items: readonly NormalizedPermissionOption[],
  ) => {
    if (items.length === 0) {
      return null;
    }
    return (
      <div key={key} className={styles.group}>
        <div className={styles.groupHeader}>
          <span className={styles.groupTitle}>{title}</span>
          <span className={styles.groupCount}>{items.length}</span>
        </div>
        <div className={styles.grid}>
          {items.map((opt) => {
            const checked = selectedSet.has(opt.value);
            return (
              <UITooltip
                key={opt.value}
                title={opt.description || opt.meta || opt.value}
              >
                <label
                  className={checked ? `${styles.item} ${styles.itemChecked}` : styles.item}
                >
                <span className={styles.checkboxWrap}>
                  <UICheckbox
                    checked={checked}
                    onChange={(nextChecked) => togglePermission(opt.value, nextChecked)}
                    aria-label={opt.title}
                  />
                </span>
                <span className={styles.itemBody}>
                  <span className={styles.itemTitle}>{opt.title}</span>
                  {opt.meta && opt.meta !== opt.title && (
                    <span className={styles.itemMeta}>{opt.meta}</span>
                  )}
                </span>
              </label>
              </UITooltip>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <div className={styles.searchWrap}>
          <UIInput
            size="small"
            value={search}
            onChange={setSearch}
            placeholder={t(
              'admin.mcp.searchPermissionsPlaceholder',
              undefined,
              'Search plugins or permissions…',
            )}
          />
        </div>
        <div className={styles.toolbarMeta}>
          <span className={styles.counter}>
            {t(
              'admin.mcp.selectedPermissionsCount',
              { selected: selected.length, total: options.length },
              `${selected.length} / ${options.length} selected`,
            )}
          </span>
          <UIButton
            variant="text"
            size="small"
            disabled={filtered.length === 0}
            onClick={selectAllVisible}
          >
            {t('admin.mcp.selectAll', undefined, 'Select all')}
          </UIButton>
          <UIButton
            variant="text"
            size="small"
            disabled={selected.length === 0}
            onClick={clearAll}
          >
            {t('admin.mcp.clearSelection', undefined, 'Clear')}
          </UIButton>
        </div>
      </div>

      <div className={styles.scrollBody}>
        {filtered.length === 0 ? (
          <div className={styles.empty}>
            {t(
              'admin.mcp.noPermissionsMatch',
              undefined,
              'No plugins or permissions match this filter.',
            )}
          </div>
        ) : (
          <>
            {renderGroup(
              'plugins',
              t('admin.mcp.permGroupPlugins', undefined, 'Plugins'),
              pluginOptions,
            )}
            {renderGroup(
              'platform',
              t('admin.mcp.permGroupPlatform', undefined, 'Platform & projects'),
              platformOptions,
            )}
          </>
        )}
      </div>
    </div>
  );
}
