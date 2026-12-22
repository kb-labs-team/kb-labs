import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { UIButton } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { Bot, Cable, CheckCircle2, ChevronDown, ChevronRight, Compass, GitCommitHorizontal, Package, PackageCheck } from 'lucide-react';
import { useRecentMarketplacePackages } from '../model/marketplace-recent';
import styles from './marketplace-panel.module.css';

const packageIcons = {
  RobotOutlined: Bot,
  CheckCircleOutlined: CheckCircle2,
  GitlabOutlined: GitCommitHorizontal,
  ApiOutlined: Cable,
} as const;

export function MarketplacePanel({ onAfterNavigate }: { onAfterNavigate?: () => void } = {}) {
  const { t } = useLocale();
  const { pathname, search } = useLocation();
  const recent = useRecentMarketplacePackages();
  const [recentOpen, setRecentOpen] = useState(true);
  const current = new URLSearchParams(search);
  const onList = pathname === '/marketplace' || pathname === '/marketplace/';
  const returnTo = current.get('returnTo');
  const listSearch = onList ? search : returnTo?.startsWith('/marketplace?') ? returnTo.slice('/marketplace'.length) : '';
  const params = new URLSearchParams(listSearch);
  const tab = params.get('tab') === 'discover' ? 'discover' : 'installed';

  function listPath(nextTab: 'installed' | 'discover') {
    const next = new URLSearchParams(params);
    if (nextTab === 'installed') next.delete('tab');
    else next.set('tab', 'discover');
    const query = next.toString();
    return '/marketplace' + (query ? '?' + query : '');
  }

  return <nav className={styles.panel} aria-label={t('plugins.marketplace.panelAria', undefined, 'Marketplace navigation')}>
    <Link className={styles.link} to={listPath('installed')} aria-current={onList && tab === 'installed' ? 'page' : undefined} onClick={onAfterNavigate}>
      <PackageCheck aria-hidden size={15} strokeWidth={1.6} /><span>{t('plugins.marketplace.installed', undefined, 'Installed')}</span>
    </Link>
    <Link className={styles.link} to={listPath('discover')} aria-current={onList && tab === 'discover' ? 'page' : undefined} onClick={onAfterNavigate}>
      <Compass aria-hidden size={15} strokeWidth={1.6} /><span>{t('plugins.marketplace.discover', undefined, 'Discover')}</span>
    </Link>
    {recent.length > 0 && <section className={styles.group}>
      <UIButton variant="text" size="small" aria-expanded={recentOpen} onClick={() => setRecentOpen(!recentOpen)}
        icon={recentOpen ? <ChevronDown aria-hidden size={13} /> : <ChevronRight aria-hidden size={13} />}>
        {t('plugins.marketplace.recent', undefined, 'Recent')}
      </UIButton>
      {recentOpen && <div>{recent.map(item => {
        const path = item.path.split('?')[0];
        const Icon = item.icon && Object.prototype.hasOwnProperty.call(packageIcons, item.icon)
          ? packageIcons[item.icon as keyof typeof packageIcons] : Package;
        return <Link key={item.identity} className={styles.link} to={item.path} title={item.name}
          onClick={onAfterNavigate}
          aria-current={pathname === path || pathname.startsWith(path + '/') ? 'page' : undefined}>
          <Icon aria-hidden size={15} strokeWidth={1.6} /><span>{item.name}</span>
        </Link>;
      })}</div>}
    </section>}
  </nav>;
}
