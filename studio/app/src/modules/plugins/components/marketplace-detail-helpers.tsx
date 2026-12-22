import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useShellBack } from '@kb-labs/studio-hooks';
import styles from './marketplace-detail.module.css';

export function MarketplaceBackLink() {
  const [params] = useSearchParams();
  const candidate = params.get('returnTo');
  const to = candidate && (candidate === '/marketplace' || candidate.startsWith('/marketplace?'))
    ? candidate : '/marketplace';
  useShellBack({ to, label: 'Back to Marketplace' });
  return null;
}

export function MarketplacePackageOverview({ facts, footer, children }: {
  facts: { label: string; value: ReactNode }[];
  footer?: ReactNode;
  children?: ReactNode;
}) {
  return <div className={children ? styles.overview : styles.factsOnly}>
    {children && <section className={styles.readme} aria-label="README">{children}</section>}
    <aside className={styles.facts} aria-label="Package details">
      <h3 className={styles.factsHeading}>Details</h3>
      <dl>{facts.map(({ label, value }) => <div key={label} className={styles.fact}>
        <dt>{label}</dt><dd>{value}</dd>
      </div>)}</dl>
      {footer && <div className={styles.factFooter}>{footer}</div>}
    </aside>
  </div>;
}

export { permissionLabels } from '../model/marketplace-permissions';
