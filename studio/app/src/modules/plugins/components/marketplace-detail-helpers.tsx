import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { UIIcon } from '@kb-labs/studio-ui-kit';
import styles from './marketplace-detail.module.css';

export function MarketplaceBackLink() {
  const [params] = useSearchParams();
  const candidate = params.get('returnTo');
  const to = candidate && (candidate === '/marketplace' || candidate.startsWith('/marketplace?'))
    ? candidate : '/marketplace';
  return <Link className={styles.back} to={to}><UIIcon name="ArrowLeftOutlined" /> Back to Marketplace</Link>;
}

export function MarketplacePackageOverview({ facts, children }: {
  facts: { label: string; value: ReactNode }[];
  children?: ReactNode;
}) {
  return <div className={children ? styles.overview : styles.factsOnly}>
    {children && <section className={styles.readme} aria-label="README">{children}</section>}
    <aside className={styles.facts} aria-label="Package details">
      <h3>Package details</h3>
      <dl>{facts.map(({ label, value }) => <div key={label} className={styles.fact}>
        <dt>{label}</dt><dd>{value}</dd>
      </div>)}</dl>
    </aside>
  </div>;
}

export { permissionLabels } from '../model/marketplace-permissions';
