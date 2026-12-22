import { UIEmptyState, UIErrorState, UISkeleton, UITable, UITag, UIText, type UITableColumn } from '@kb-labs/studio-ui-kit';
import { usePlatformAdapters, type MarketplaceInstalledPackage } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';

export function InstalledPlatformAdapters() {
  const { marketplaceInventory } = useDataSources();
  const { data: adapters, isLoading, isError, refetch } = usePlatformAdapters(marketplaceInventory);

  const columns: UITableColumn<MarketplaceInstalledPackage>[] = [
    {
      key: 'id',
      title: 'Adapter',
      dataIndex: 'id',
      render: (_value, adapter) => (
        <div>
          <div>{adapter.id}</div>
          <div style={{ opacity: 0.6, fontSize: 12 }}>{adapter.version}</div>
        </div>
      ),
    },
    { key: 'source', title: 'Source', dataIndex: 'source', render: (_value, adapter) => <UITag>{adapter.source}</UITag> },
  ];

  return (
    <section aria-labelledby="installed-adapters-heading" style={{ marginTop: 32 }}>
      <div style={{ marginBottom: 16 }}>
        <UIText as="h2" id="installed-adapters-heading" variant="section-title">Adapters</UIText>
        <UIText as="p" variant="body-sm" color="secondary" style={{ margin: '2px 0 0' }}>Installed at platform scope.</UIText>
      </div>
      {isLoading ? (
        <UISkeleton active lines={3} />
      ) : isError ? (
        <UIErrorState
          layout="panel"
          title="Adapters unavailable"
          description="Installed platform adapters could not be loaded. Try again when the Gateway is available."
          onRetry={() => { void refetch(); }}
          showRetry
          retryText="Retry"
        />
      ) : !adapters || adapters.length === 0 ? (
        <UIEmptyState title="No adapters installed" description="Platform adapters installed from the marketplace will appear here." />
      ) : (
        <UITable<MarketplaceInstalledPackage>
          columns={columns}
          dataSource={adapters}
          rowKey="id"
          pagination={false}
          scroll={{ x: 'max-content' }}
          mobileCardRender={(adapter) => (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 500, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>{adapter.id}</div>
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{adapter.version}</div>
              </div>
              <UITag>{adapter.source}</UITag>
            </div>
          )}
        />
      )}
    </section>
  );
}
