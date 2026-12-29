import { UIEmptyState, UIErrorState, UISkeletonTable, UITable, UITag, UIText, type UITableColumn } from '@kb-labs/studio-ui-kit';
import { usePlatformAdapters, type MarketplaceInstalledPackage } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';
import styles from './installed-platform-adapters.module.css';

export function InstalledPlatformAdapters() {
  const { t } = useLocale();
  const { marketplaceInventory } = useDataSources();
  const { data: adapters, isLoading, isError, refetch } = usePlatformAdapters(marketplaceInventory);

  const columns: UITableColumn<MarketplaceInstalledPackage>[] = [
    {
      key: 'id',
      title: t('plugins.common.adapter', undefined, 'Adapter'),
      dataIndex: 'id',
      render: (_value, adapter) => (
        <div>
          <div>{adapter.id}</div>
          <div className={styles.version}>{adapter.version}</div>
        </div>
      ),
    },
    { key: 'source', title: t('plugins.common.source', undefined, 'Source'), dataIndex: 'source', render: (_value, adapter) => <UITag>{adapter.source}</UITag> },
  ];

  return (
    <section aria-labelledby="installed-adapters-heading" className={styles.section}>
      <div className={styles.header}>
        <UIText as="h2" id="installed-adapters-heading" variant="section-title">{t('plugins.installed.adaptersTitle', undefined, 'Adapters')}</UIText>
        <UIText as="p" variant="body-sm" color="secondary" className={styles.subtitle}>{t('plugins.installed.adaptersSubtitle', undefined, 'Installed at platform scope.')}</UIText>
      </div>
      {isLoading ? (
        <UISkeletonTable columns={['2fr', '140px', '120px']} rows={4} />
      ) : isError ? (
        <UIErrorState
          layout="panel"
          title={t('plugins.installed.adaptersUnavailable', undefined, 'Adapters unavailable')}
          description={t('plugins.installed.adaptersPlatformUnavailableDesc', undefined, 'Installed platform adapters could not be loaded. Try again when the Gateway is available.')}
          onRetry={() => { void refetch(); }}
          showRetry
          retryText={t('plugins.common.retry', undefined, 'Retry')}
        />
      ) : !adapters || adapters.length === 0 ? (
        <UIEmptyState
          title={t('plugins.installed.adaptersEmpty', undefined, 'No adapters installed')}
          description={t('plugins.installed.adaptersEmptyDesc', undefined, 'Platform adapters installed from the marketplace will appear here.')}
        />
      ) : (
        <UITable<MarketplaceInstalledPackage>
          columns={columns}
          dataSource={adapters}
          rowKey="id"
          pagination={false}
          scroll={{ x: 'max-content' }}
          mobileCardRender={(adapter) => (
            <div className={styles.mobileRow}>
              <div className={styles.mobileBody}>
                <div className={styles.mobileTitle}>{adapter.id}</div>
                <div className={styles.mobileVersion}>{adapter.version}</div>
              </div>
              <UITag>{adapter.source}</UITag>
            </div>
          )}
        />
      )}
    </section>
  );
}
