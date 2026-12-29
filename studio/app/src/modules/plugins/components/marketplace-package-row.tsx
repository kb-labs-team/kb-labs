import { createElement, type ReactNode } from 'react';
import { AVAILABLE_ICONS } from '@/components/ui';
import { Link, useNavigate } from 'react-router-dom';
import { UIButton, UIDropdown, UIIcon, UISwitch, UITooltip, useUIMessage } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { getKindDescriptor, getMonogramTone, type PackageKind } from '../model/marketplace-catalog';
import styles from './marketplace.module.css';

const SOURCE_KEYS: Record<string, { key: string; fallback: string }> = {
  gateway: { key: 'plugins.source.localInstallation', fallback: 'Available on this installation' },
  registry: { key: 'plugins.source.registry', fallback: 'Registry' },
  local: { key: 'plugins.source.local', fallback: 'Local' },
  workspace: { key: 'plugins.source.workspace', fallback: 'Workspace' },
  marketplace: { key: 'plugins.source.marketplace', fallback: 'Marketplace' },
  npm: { key: 'plugins.source.npm', fallback: 'npm' },
  direct: { key: 'plugins.source.direct', fallback: 'direct' },
};

function isSafeStaticIconUrl(value: string | undefined): value is string {
  if (!value) { return false; }
  return value.startsWith('/') || value.startsWith('data:image/') || value.startsWith('blob:');
}

export function resolvePackageIcon(...candidates: (string | undefined)[]): string | undefined {
  return candidates.find(candidate => candidate !== undefined && Boolean(AVAILABLE_ICONS[candidate]));
}

export function PackageMark({
  kind,
  name,
  identity,
  icon,
  iconUrl,
  size = 'md',
}: {
  kind: PackageKind | 'mcp-server';
  name: string;
  identity?: string;
  icon?: string;
  iconUrl?: string;
  size?: 'md' | 'lg';
}) {
  const sizeClass = size === 'lg' ? styles.markLg : '';
  if (isSafeStaticIconUrl(iconUrl)) {
    return (
      <span className={`${styles.mark} ${sizeClass}`.trim()} aria-hidden>
        <img src={iconUrl} alt="" className={styles.markImg} />
      </span>
    );
  }
  const Icon = icon ? AVAILABLE_ICONS[icon] : undefined;
  if (Icon) {
    return (
      <span className={`${styles.mark} ${sizeClass}`.trim()} aria-hidden>
        {createElement(Icon)}
      </span>
    );
  }
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  const initials = words.slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
  const tone = getMonogramTone(identity || name);
  const fallbackInitial = kind === 'mcp-server' ? 'M' : getKindDescriptor(kind).label[0];
  return (
    <span className={`${styles.mark} ${styles.markMonogram} ${styles[tone] ?? ''} ${sizeClass}`.trim()} aria-hidden>
      {initials || fallbackInitial}
    </span>
  );
}

export function formatShortIntegrity(integrity: string | undefined): string | null {
  if (!integrity) { return null; }
  const dash = integrity.indexOf('-');
  if (dash <= 0) { return null; }
  const algo = integrity.slice(0, dash);
  const digest = integrity.slice(dash + 1, dash + 9);
  return digest ? `${algo}:${digest}` : null;
}

export function PackageRow({
  kind,
  name,
  identity,
  version,
  integrity: _integrity,
  source,
  scope,
  icon,
  iconUrl,
  description,
  badges,
  precedenceBadge,
  detailPath,
  enabled,
  pending,
  openPath,
  settingsPath,
  manageSlotsPath,
  cliCommand,
  readOnlyLabel,
  onToggle,
  onRemove,
}: {
  kind: PackageKind;
  name: string;
  identity: string;
  version?: string;
  integrity?: string;
  scope?: 'Project' | 'Platform';
  icon?: string;
  iconUrl?: string;
  description?: string;
  badges?: ReactNode;
  precedenceBadge?: ReactNode;
  source: string;
  detailPath: string;
  enabled?: boolean;
  pending?: boolean;
  openPath?: string;
  settingsPath?: string;
  manageSlotsPath?: string;
  cliCommand?: string;
  readOnlyLabel?: string;
  onToggle?: (enabled: boolean) => void;
  onRemove?: () => void;
}) {
  const { t } = useLocale();
  const navigate = useNavigate();
  const [messageApi, contextHolder] = useUIMessage();
  const rawScope = scope ?? getKindDescriptor(kind).scope;
  const scopeLabel = rawScope === 'Platform'
    ? t('plugins.scope.platform', undefined, 'Platform')
    : t('plugins.scope.project', undefined, 'Project');
  const sourceKey = source.trim().toLowerCase();
  const knownSource = Object.hasOwn(SOURCE_KEYS, sourceKey) ? SOURCE_KEYS[sourceKey] : undefined;
  const sourceLabel = knownSource
    ? t(knownSource.key, undefined, knownSource.fallback)
    : source
      ? source.charAt(0).toUpperCase() + source.slice(1)
      : '';
  const hasQuickActions = Boolean(manageSlotsPath || settingsPath || openPath);
  const copyCliText = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below when clipboard API is blocked in non-focused contexts.
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      return copied;
    } catch {
      return false;
    }
  };
  const menuItems = [
    ...(cliCommand
      ? [{
          key: 'copy-cli',
          label: t('plugins.detail.copyCliCommand', undefined, 'Copy CLI command'),
          onClick: () => {
            void copyCliText(cliCommand).then((ok) => {
              if (ok) {
                messageApi.success(t('plugins.detail.cliCopied', undefined, 'Copied'));
              } else {
                messageApi.error(t('plugins.detail.cliCopyError', undefined, 'Could not copy CLI command.'));
              }
            });
          },
        }]
      : []),
    ...(onRemove
      ? [{
          key: 'remove',
          label: t('plugins.common.remove', undefined, 'Remove'),
          danger: true,
          disabled: pending,
          onClick: onRemove,
        }]
      : []),
  ];

  return (
    <article className={styles.row}>
      {contextHolder}
      <PackageMark kind={kind} name={name} identity={identity} {...(icon ? { icon } : {})} {...(iconUrl ? { iconUrl } : {})} />
      <div className={styles.rowIdentity}>
        <div className={styles.rowTitle}>
          <UITooltip title={identity}>
            <Link className={styles.name} to={detailPath}>{name}</Link>
          </UITooltip>
          <span className={styles.version}>{version ? `v${version}` : t('plugins.common.versionUnavailable', undefined, 'Version unavailable')}</span>
          {precedenceBadge}
          {badges}
        </div>
        {description && <p className={styles.description}>{description}</p>}
      </div>
      {hasQuickActions && (
        <div className={styles.rowQuickActions}>
          {manageSlotsPath && (
            <UIButton
              variant="default"
              size="sm"
              icon={<UIIcon name="sliders-horizontal" size="xs" />}
              onClick={() => navigate(manageSlotsPath)}
            >
              {t('plugins.adapters.manageSlots', undefined, 'Manage slots')}
            </UIButton>
          )}
          {settingsPath && (
            <UIButton variant="default" size="sm" onClick={() => navigate(settingsPath)}>
              {t('plugins.settings.openButton', undefined, 'Settings')}
            </UIButton>
          )}
          {openPath && (
            <UIButton variant="default" size="sm" onClick={() => navigate(openPath)}>
              {t('plugins.common.open', undefined, 'Open')}
            </UIButton>
          )}
        </div>
      )}
      <div className={styles.rowMeta}>
        <span>{scopeLabel}</span>
        {sourceLabel && sourceKey !== rawScope.toLowerCase() && <span className={styles.rowSource}>{sourceLabel}</span>}
        {readOnlyLabel && <span className={styles.rowReadOnly}>{readOnlyLabel}</span>}
      </div>
      <div className={styles.rowControls}>
        {onToggle ? (
          <UISwitch aria-label={t('plugins.installed.enableAria', { name }, 'Enable {name}')} checked={enabled} loading={pending} onChange={onToggle} />
        ) : (
          <span className={styles.controlSpacer} aria-hidden />
        )}
        {menuItems.length > 0 ? (
          <UIDropdown trigger={['click']} menu={{ items: menuItems }}>
            <UIButton variant="text" aria-label={t('plugins.installed.moreActionsAria', { name }, 'More actions for {name}')} icon={<UIIcon name="more-horizontal" />} />
          </UIDropdown>
        ) : (
          <span className={styles.controlSpacer} aria-hidden />
        )}
      </div>
    </article>
  );
}
