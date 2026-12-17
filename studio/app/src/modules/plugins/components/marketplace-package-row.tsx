import { createElement } from 'react';
import { ArrowRightOutlined, EllipsisOutlined } from '@ant-design/icons';
import { AVAILABLE_ICONS } from '@/components/ui';
import { Link, useNavigate } from 'react-router-dom';
import { UIButton, UIDropdown, UISwitch } from '@kb-labs/studio-ui-kit';
import { getKindDescriptor, type PackageKind } from '../model/marketplace-catalog';
import styles from './marketplace.module.css';

export function resolvePackageIcon(...candidates: (string | undefined)[]): string | undefined {
  return candidates.find(candidate => candidate !== undefined && Boolean(AVAILABLE_ICONS[candidate]));
}

export function PackageMark({ kind, name, icon }: { kind: PackageKind; name: string; icon?: string }) {
  const Icon = icon ? AVAILABLE_ICONS[icon] : undefined;
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  const initials = words.slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
  return <span className={styles.mark} aria-hidden>{Icon ? createElement(Icon) : initials || getKindDescriptor(kind).label[0]}</span>;
}

export function PackageRow({ kind, name, identity, version, source, scope, icon, description, detailPath, enabled, pending, openPath, onToggle, onRemove }: {
  kind: PackageKind;
  name: string;
  identity: string;
  version?: string;
  scope?: 'Project' | 'Platform';
  icon?: string;
  description?: string;
  source: string;
  detailPath: string;
  enabled?: boolean;
  pending?: boolean;
  openPath?: string;
  onToggle?: (enabled: boolean) => void;
  onRemove?: () => void;
}) {
  const navigate = useNavigate();
  const scopeLabel = scope ?? getKindDescriptor(kind).scope;
  const sourceLabel = source ? source.charAt(0).toUpperCase() + source.slice(1) : '';
  return (
    <article className={styles.row}>
      <PackageMark kind={kind} name={name} {...(icon ? { icon } : {})} />
      <div className={styles.rowIdentity}>
        <div className={styles.rowTitle}>
          <Link className={styles.name} to={detailPath} title={identity}>{name}</Link>
          <span className={styles.version}>{version ? `v${version}` : 'Version unavailable'}</span>
        </div>
        {description && <p className={styles.description}>{description}</p>}
      </div>
      <div className={styles.rowMeta}>
        <span>{scopeLabel}</span>
        {sourceLabel && sourceLabel.toLowerCase() !== scopeLabel.toLowerCase() && <span className={styles.rowSource}>{sourceLabel}</span>}
      </div>
      <div className={styles.rowActions}>
        {onToggle && <UISwitch aria-label={`Enable ${name}`} checked={enabled} loading={pending} onChange={onToggle} />}
        {openPath && <UIButton variant="default" size="sm" onClick={() => navigate(openPath)}>
          Open <ArrowRightOutlined aria-hidden />
        </UIButton>}
        {onRemove && <UIDropdown trigger={['click']} menu={{
          items: [{ key: 'remove', label: 'Remove', danger: true, disabled: pending, onClick: onRemove }],
        }}>
          <UIButton variant="text" aria-label={`More actions for ${name}`} icon={<EllipsisOutlined />} />
        </UIDropdown>}
      </div>
    </article>
  );
}
