import { createElement, type ReactNode } from 'react';
import { AVAILABLE_ICONS } from '@/components/ui';
import { Link, useNavigate } from 'react-router-dom';
import { UIButton, UIDropdown, UIIcon, UISwitch } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { getKindDescriptor, type PackageKind } from '../model/marketplace-catalog';
import styles from './marketplace.module.css';

const SOURCE_KEYS: Record<string, { key: string; fallback: string }> = {
  gateway: { key: 'plugins.source.gateway', fallback: 'Gateway' },
  registry: { key: 'plugins.source.registry', fallback: 'Registry' },
  local: { key: 'plugins.source.local', fallback: 'Local' },
  workspace: { key: 'plugins.source.workspace', fallback: 'Workspace' },
  marketplace: { key: 'plugins.source.marketplace', fallback: 'Marketplace' },
  npm: { key: 'plugins.source.npm', fallback: 'npm' },
  direct: { key: 'plugins.source.direct', fallback: 'direct' },
};

export function resolvePackageIcon(...candidates: (string | undefined)[]): string | undefined {
  return candidates.find(candidate => candidate !== undefined && Boolean(AVAILABLE_ICONS[candidate]));
}

export function PackageMark({ kind, name, icon }: { kind: PackageKind | 'mcp-server'; name: string; icon?: string }) {
  const Icon = icon ? AVAILABLE_ICONS[icon] : undefined;
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  const initials = words.slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
  const fallbackInitial = kind === 'mcp-server' ? 'M' : getKindDescriptor(kind).label[0];
  return <span className={styles.mark} aria-hidden>{Icon ? createElement(Icon) : initials || fallbackInitial}</span>;
}

function formatShortIntegrity(integrity: string | undefined): string | null {
  if (!integrity) { return null; }
  const dash = integrity.indexOf('-');
  if (dash <= 0) { return null; }
  const algo = integrity.slice(0, dash);
  const digest = integrity.slice(dash + 1, dash + 9);
  return digest ? `${algo}:${digest}` : null;
}

export function PackageRow({ kind, name, identity, version, integrity, source, scope, icon, description, badges, detailPath, enabled, pending, openPath, settingsPath, onToggle, onRemove }: {
  kind: PackageKind;
  name: string;
  identity: string;
  version?: string;
  integrity?: string;
  scope?: 'Project' | 'Platform';
  icon?: string;
  description?: string;
  badges?: ReactNode;
  source: string;
  detailPath: string;
  enabled?: boolean;
  pending?: boolean;
  openPath?: string;
  settingsPath?: string;
  onToggle?: (enabled: boolean) => void;
  onRemove?: () => void;
}) {
  const { t } = useLocale();
  const navigate = useNavigate();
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
  return (
    <article className={styles.row}>
      <PackageMark kind={kind} name={name} {...(icon ? { icon } : {})} />
      <div className={styles.rowIdentity}>
        <div className={styles.rowTitle}>
          <Link className={styles.name} to={detailPath} title={identity}>{name}</Link>
          <span className={styles.version}>{version ? `v${version}` : t('plugins.common.versionUnavailable', undefined, 'Version unavailable')}</span>
          {formatShortIntegrity(integrity) && (
            <span className={styles.version} title={integrity}>{formatShortIntegrity(integrity)}</span>
          )}
          {badges}
        </div>
        {description && <p className={styles.description}>{description}</p>}
      </div>
      <div className={styles.rowMeta}>
        <span>{scopeLabel}</span>
        {sourceLabel && sourceKey !== rawScope.toLowerCase() && <span className={styles.rowSource}>{sourceLabel}</span>}
      </div>
      <div className={styles.rowActions}>
        {onToggle && <UISwitch aria-label={t('plugins.installed.enableAria', { name }, 'Enable {name}')} checked={enabled} loading={pending} onChange={onToggle} />}
        {settingsPath && <UIButton variant="default" size="sm" onClick={() => navigate(settingsPath)}>
          {t('plugins.settings.openButton', undefined, 'Settings')}
        </UIButton>}
        {openPath && <UIButton variant="default" size="sm" onClick={() => navigate(openPath)}>
          {t('plugins.common.open', undefined, 'Open')} <UIIcon name="arrow-right" size="xs" />
        </UIButton>}
        {onRemove && <UIDropdown trigger={['click']} menu={{
          items: [{ key: 'remove', label: t('plugins.common.remove', undefined, 'Remove'), danger: true, disabled: pending, onClick: onRemove }],
        }}>
          <UIButton variant="text" aria-label={t('plugins.installed.moreActionsAria', { name }, 'More actions for {name}')} icon={<UIIcon name="more-horizontal" />} />
        </UIDropdown>}
      </div>
    </article>
  );
}
