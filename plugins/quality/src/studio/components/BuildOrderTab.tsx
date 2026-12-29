/**
 * Build Order tab - shows parallel build layers and sequential order
 */

import * as React from 'react';
import { useData, UICard, UITable, UITag, UISkeletonTable, UIAlert, UISelect, UISpace, usePluginI18n } from '@kb-labs/sdk/studio';
import type { UITableColumn } from '@kb-labs/sdk/studio';
import type { BuildOrderResponse, CyclesResponse } from '../../contracts/index.js';
import styles from './BuildOrderTab.module.css';

export function BuildOrderTab() {
  const { t } = usePluginI18n('@kb-labs/quality');
  const [selectedPackage, setSelectedPackage] = React.useState<string | undefined>();

  const buildOrderUrl = selectedPackage
    ? `/v1/plugins/quality/build-order?package=${encodeURIComponent(selectedPackage)}`
    : '/v1/plugins/quality/build-order';

  const { data, isLoading, isError } = useData<BuildOrderResponse>(buildOrderUrl);
  const { data: cyclesData } = useData<CyclesResponse>('/v1/plugins/quality/cycles');

  if (isLoading) {
    return <UISkeletonTable columns={['2fr', '120px', '120px', '100px']} rows={6} className={styles.loadingSkeleton} />;
  }

  if (isError) {
    return <UIAlert message={t('buildOrder.loadError', undefined, 'Failed to load build order')} variant="error" showIcon />;
  }

  const layersColumns: UITableColumn<{ layer: number; packages: string[]; key: number }>[] = [
    {
      title: t('buildOrder.col.layer', undefined, 'Layer'),
      dataIndex: 'layer',
      key: 'layer',
      width: 100,
      render: (layer: number) => <UITag variant="info">{t('buildOrder.layerTag', { layer }, `Layer ${layer}`)}</UITag>,
    },
    {
      title: t('buildOrder.col.packagesParallel', undefined, 'Packages (can build in parallel)'),
      dataIndex: 'packages',
      key: 'packages',
      render: (packages: string[]) => (
        <UISpace wrap>
          {packages.map((pkg) => (
            <UITag key={pkg}>{pkg}</UITag>
          ))}
        </UISpace>
      ),
    },
  ];

  const layersData = data?.layers.map((layer, idx) => ({
    layer: idx + 1,
    packages: layer,
    key: idx,
  }));

  const layerCount = data?.layerCount ?? 0;
  const packageCount = data?.packageCount ?? 0;

  return (
    <div>
      {/* Circular Dependencies Warning */}
      {data?.hasCircular && (
        <UIAlert
          message={t('buildOrder.circularDetectedTitle', undefined, 'Circular Dependencies Detected!')}
          description={t(
            'buildOrder.circularDetectedDesc',
            { count: data.circular.length },
            `Found ${data.circular.length} circular dependency cycles. Build order may not be correct.`,
          )}
          variant="error"
          showIcon
          className={styles.sectionSpacing}
        />
      )}

      {/* Package Filter */}
      <UICard title={t('buildOrder.filter', undefined, 'Filter')} className={styles.sectionSpacing}>
        <UISelect
          className={styles.packageSelect}
          placeholder={t('buildOrder.selectPackagePlaceholder', undefined, 'Select package to see its build dependencies')}
          value={selectedPackage}
          onChange={(val) => setSelectedPackage(val as string | undefined)}
          allowClear
          showSearch
          options={data?.sorted.map((pkg) => ({
            label: pkg,
            value: pkg,
          })) ?? []}
        />
      </UICard>

      {/* Build Layers */}
      <UICard
        title={t(
          'buildOrder.layersTitle',
          { layerCount, packageCount },
          `Build Layers (${layerCount} layers, ${packageCount} packages)`,
        )}
        className={styles.sectionSpacing}
      >
        <UITable
          dataSource={layersData ?? []}
          columns={layersColumns}
          pagination={false}
          expandable={{
            expandedRowRender: (record) => (
              <div className={styles.expandedRow}>
                <strong>{t('buildOrder.packagesInLayer', undefined, 'Packages in this layer:')}</strong>
                <div className={styles.tagList}>
                  {record.packages.map((pkg) => (
                    <UITag key={pkg} className={styles.tagItem}>
                      {pkg}
                    </UITag>
                  ))}
                </div>
              </div>
            ),
          }}
        />
      </UICard>

      {/* Circular Dependencies */}
      {data?.hasCircular && (
        <UICard
          title={t(
            'buildOrder.circularTitle',
            { count: data.circular.length },
            `Circular Dependencies (${data.circular.length})`,
          )}
        >
          {data.circular.map((cycle, idx) => (
            <UIAlert
              key={idx}
              message={t('buildOrder.cycleLabel', { index: idx + 1 }, `Cycle ${idx + 1}`)}
              description={cycle.join(' → ')}
              variant="warning"
              showIcon
              className={styles.cycleAlert}
            />
          ))}
        </UICard>
      )}
    </div>
  );
}
