import { useContext, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { UIButton, UIIcon, UITooltip } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { useRecentMarketplacePackages } from '../model/marketplace-recent';
import { usePendingTrustCount } from '../model/marketplace-trust';
import { useAvailableUpdatesCount } from './marketplace-updates';
import styles from './marketplace-panel.module.css';

const packageIcons = {
  RobotOutlined: 'bot',
  CheckCircleOutlined: 'check-circle',
  GitlabOutlined: 'git-commit-horizontal',
  ApiOutlined: 'cable',
} as const;

type MarketplaceTab = 'installed' | 'discover' | 'updates' | 'sources';

function MarketplacePendingTrustBadge() {
  const { t } = useLocale();
  const count = usePendingTrustCount();
  if (count <= 0) return null;
  return (
    <UITooltip
      title={t(
        'plugins.trust.sidebarPendingTooltip',
        { count },
        count === 1
          ? '1 package awaiting trust approval'
          : `${count} packages awaiting trust approval`,
      )}
    >
      <span className={styles.trustCountPill} aria-hidden="true">
        {count}
      </span>
    </UITooltip>
  );
}

function MarketplaceUpdatesCountBadge() {
  const { t } = useLocale();
  const updatesCount = useAvailableUpdatesCount();
  return (
    <span>
      {updatesCount > 0
        ? t('plugins.marketplace.updatesCount', { count: updatesCount }, 'Updates ({count})')
        : t('plugins.marketplace.updates', undefined, 'Updates')}
    </span>
  );
}

export function MarketplacePanel({ onAfterNavigate }: { onAfterNavigate?: () => void } = {}) {
  const { t } = useLocale();
  const { pathname, search } = useLocation();
  const recent = useRecentMarketplacePackages();
  const hasDataSources = Boolean(useContext(DataSourcesContext));
  const [recentOpen, setRecentOpen] = useState(true);
  const current = new URLSearchParams(search);
  const onList = pathname === '/marketplace' || pathname === '/marketplace/';
  const returnTo = current.get('returnTo');
  const listSearch = onList ? search : returnTo?.startsWith('/marketplace?') ? returnTo.slice('/marketplace'.length) : '';
  const params = new URLSearchParams(listSearch);
  const rawTab = params.get('tab');
  const tab: MarketplaceTab = rawTab === 'discover' || rawTab === 'updates' || rawTab === 'sources' ? rawTab : 'installed';

  function listPath(nextTab: MarketplaceTab) {
    const next = new URLSearchParams(params);
    if (nextTab === 'installed') {
      next.delete('tab');
      next.delete('source');
    } else {
      next.set('tab', nextTab);
      if (nextTab !== 'discover') {
        next.delete('source');
      }
    }
    const query = next.toString();
    return '/marketplace' + (query ? '?' + query : '');
  }

  return <nav className={styles.panel} aria-label={t('plugins.marketplace.panelAria', undefined, 'Marketplace navigation')}>
    <Link className={styles.link} to={listPath('installed')} aria-current={onList && tab === 'installed' ? 'page' : undefined} onClick={onAfterNavigate}>
      <UIIcon name="package-check" size="sm" /><span>{t('plugins.marketplace.installed', undefined, 'Installed')}</span>
      {hasDataSources && <MarketplacePendingTrustBadge />}
    </Link>
    <Link className={styles.link} to={listPath('discover')} aria-current={onList && tab === 'discover' ? 'page' : undefined} onClick={onAfterNavigate}>
      <UIIcon name="compass" size="sm" /><span>{t('plugins.marketplace.discover', undefined, 'Discover')}</span>
    </Link>
    <Link className={styles.link} to={listPath('updates')} aria-current={onList && tab === 'updates' ? 'page' : undefined} onClick={onAfterNavigate}>
      <UIIcon name="refresh" size="sm" />
      {hasDataSources ? <MarketplaceUpdatesCountBadge /> : <span>{t('plugins.marketplace.updates', undefined, 'Updates')}</span>}
    </Link>
    <Link className={styles.link} to={listPath('sources')} aria-current={onList && tab === 'sources' ? 'page' : undefined} onClick={onAfterNavigate}>
      <UIIcon name="shield-check" size="sm" /><span>{t('plugins.marketplace.sourcesTrust', undefined, 'Sources & Trust')}</span>
    </Link>
    {recent.length > 0 && <section className={styles.group}>
      <UIButton variant="text" size="small" aria-expanded={recentOpen} onClick={() => setRecentOpen(!recentOpen)}
        icon={<UIIcon name={recentOpen ? 'chevron-down' : 'chevron-right'} size="sm" />}>
        {t('plugins.marketplace.recent', undefined, 'Recent')}
      </UIButton>
      {recentOpen && <div>{recent.map(item => {
        const path = item.path.split('?')[0];
        const iconName = item.icon && Object.prototype.hasOwnProperty.call(packageIcons, item.icon)
          ? packageIcons[item.icon as keyof typeof packageIcons] : 'package';
        return (
          <UITooltip key={item.identity} title={item.name}>
            <Link className={styles.link} to={item.path}
              onClick={onAfterNavigate}
              aria-current={pathname === path || pathname.startsWith(path + '/') ? 'page' : undefined}>
              <UIIcon name={iconName} size="sm" /><span>{item.name}</span>
            </Link>
          </UITooltip>
        );
      })}</div>}
    </section>}
  </nav>;
}
