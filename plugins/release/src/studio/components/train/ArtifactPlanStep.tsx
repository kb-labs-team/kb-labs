/**
 * Step 2: Artifact plan — 4-track summary, changed vs reused Marketplace badges,
 * and one-click Breaking / Non-Breaking toggles refreshing the live Compatibility Matrix.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UICol,
  UICopyButton,
  UIEmptyState,
  UIKeyValueList,
  UIMetricStrip,
  UIRow,
  UISpace,
  UITable,
  UITag,
  UITypographyText,
  UIStatusBadge,
  formatShortSha,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import type {
  BreakingChangeOverride,
  MarketplacePackageSelection,
  ReleaseTrainManifest,
} from '../../../contracts/index.js';
import { CompatibilityMatrixTable } from './CompatibilityMatrixTable';
import type { LiveCompatibilityState } from './train-logic';

export interface ArtifactPlanStepProps {
  plan: ReleaseTrainManifest | null;
  liveCompat: LiveCompatibilityState | null;
  overrides: readonly BreakingChangeOverride[];
  resealing: boolean;
  resealError: string | null;
  onToggleBreaking: (target: string, breaking: boolean, reason?: string, migrationHint?: string) => void;
  onResetOverrides: () => void;
  onResealPlan: () => void;
  onGoToScope: () => void;
}

export function ArtifactPlanStep({
  plan,
  liveCompat,
  overrides,
  resealing,
  resealError,
  onToggleBreaking,
  onResetOverrides,
  onResealPlan,
  onGoToScope,
}: ArtifactPlanStepProps) {
  if (!plan || !liveCompat) {
    return (
      <UICard>
        <UIEmptyState
          title="No release train plan loaded"
          description="Configure a scope, channel, and version in Step 1 to generate a sealed 4-track plan."
          action={
            <UIButton variant="primary" onClick={onGoToScope}>
              Go to Scope & channel
            </UIButton>
          }
        />
      </UICard>
    );
  }

  const publishedCount = plan.marketplace.published.length;
  const reusedCount = plan.marketplace.reused.length;
  const breakingCount = liveCompat.breakingChanges.filter((b) => b.breaking).length;
  const marketplaceRows: MarketplacePackageSelection[] = [
    ...plan.marketplace.published,
    ...plan.marketplace.reused,
  ].sort((a, b) => a.package.localeCompare(b.package));

  const marketplaceColumns: UITableColumn<MarketplacePackageSelection>[] = [
    {
      key: 'package',
      title: 'Package',
      dataIndex: 'package',
      width: 240,
      render: (pkg: string, record) => (
        <div>
          <UITypographyText strong>{pkg}</UITypographyText>
          <div>
            <UITypographyText type="secondary" style={{ fontSize: 11 }}>
              {record.kind} · {record.source}
            </UITypographyText>
          </div>
        </div>
      ),
    },
    {
      key: 'action',
      title: 'Disposition',
      dataIndex: 'action',
      width: 140,
      render: (action: MarketplacePackageSelection['action']) => (
        action === 'publish'
          ? <UITag variant="warning">Changed · Publish</UITag>
          : <UITag variant="success">Reused pin</UITag>
      ),
    },
    {
      key: 'version',
      title: 'Version',
      dataIndex: 'version',
      width: 200,
      render: (version: string, record) => (
        <UISpace size={4} wrap>
          {record.previousVersion && record.action === 'publish' && (
            <UITypographyText type="secondary" style={{ fontSize: 12 }}>
              {record.previousVersion} →
            </UITypographyText>
          )}
          <UITypographyText code style={{ fontSize: 12 }}>{version}</UITypographyText>
        </UISpace>
      ),
    },
    {
      key: 'sha256',
      title: 'Digest',
      dataIndex: 'sha256',
      width: 150,
      render: (sha: string) => (
        <UISpace size={4}>
          <UITypographyText code style={{ fontSize: 12 }} title={sha}>
            {formatShortSha(sha, 10)}
          </UITypographyText>
          <UICopyButton value={sha} aria-label={`Copy digest ${sha}`} />
        </UISpace>
      ),
    },
    {
      key: 'ranges',
      title: 'Ranges',
      dataIndex: 'platformRange',
      render: (_value: unknown, record) => (
        <UITypographyText type="secondary" style={{ fontSize: 12 }}>
          platform {record.platformRange ?? 'default'}
          {record.sdkRange ? ` · sdk ${record.sdkRange}` : ''}
        </UITypographyText>
      ),
    },
  ];

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      <UIMetricStrip
        metrics={[
          {
            key: 'channel',
            label: 'Channel',
            value: plan.channel,
            tone: plan.channel === 'canary' ? 'warning' : 'success',
          },
          {
            key: 'upgradeClass',
            label: 'Upgrade class',
            value: liveCompat.compatibilityMatrix.upgradeClass,
            tone: liveCompat.compatibilityMatrix.upgradeClass === 'breaking-migration' ? 'error' : 'success',
          },
          {
            key: 'breaking',
            label: 'Breaking targets',
            value: breakingCount,
            tone: breakingCount > 0 ? 'error' : 'success',
          },
          {
            key: 'marketplace',
            label: 'Marketplace (publish / reused)',
            value: `${publishedCount} / ${reusedCount}`,
            tone: publishedCount > 0 ? 'warning' : 'muted',
          },
        ]}
      />

      {liveCompat.hasPendingOverrides && (
        <UIAlert
          variant="warning"
          showIcon
          message="Breaking-change overrides pending re-seal"
          description="The live Compatibility Matrix reflects your toggles immediately. Re-seal the plan to compute a new planSha256 before approval."
          action={
            <UISpace>
              <UIButton size="small" onClick={onResetOverrides} disabled={resealing}>
                Reset
              </UIButton>
              <UIButton size="small" variant="primary" loading={resealing} onClick={onResealPlan}>
                Re-seal plan
              </UIButton>
            </UISpace>
          }
        />
      )}

      {resealError && (
        <UIAlert variant="error" showIcon message={`Failed to re-seal plan: ${resealError}`} />
      )}

      <UIRow gutter={[12, 12]}>
        <UICol xs={24} md={12}>
          <UICard size="small" title="1. Platform" extra={<UITag variant="info">{plan.platform.distTag}</UITag>}>
            <UIKeyValueList
              columns={2}
              items={[
                { key: 'version', label: 'Version', value: plan.platform.version, mono: true },
                { key: 'candidate', label: 'Candidate', value: plan.platform.candidateId, mono: true },
                {
                  key: 'planSha',
                  label: 'planSha256',
                  value: formatShortSha(plan.planSha256, 12),
                  mono: true,
                  copyText: plan.planSha256,
                  span: 2,
                },
              ]}
            />
          </UICard>
        </UICol>

        <UICol xs={24} md={12}>
          <UICard
            size="small"
            title="2. 8 GHCR Containers"
            extra={
              <UITag variant={plan.images.includeLatest ? 'success' : 'warning'}>
                {plan.images.includeLatest ? 'Includes :latest' : 'No :latest'}
              </UITag>
            }
          >
            <UIKeyValueList
              columns={2}
              items={[
                { key: 'manifest', label: 'Manifest', value: plan.images.manifest, mono: true },
                { key: 'count', label: 'Images', value: `${plan.images.count} containers` },
                { key: 'tags', label: 'Tags', value: plan.images.tags.join(', '), mono: true, span: 2 },
              ]}
            />
          </UICard>
        </UICol>

        <UICol xs={24} md={12}>
          <UICard
            size="small"
            title="3. macOS Native Studio"
            extra={<UITag variant={plan.native.prerelease ? 'warning' : 'success'}>{plan.native.prerelease ? 'Prerelease' : 'Release'}</UITag>}
          >
            <UIKeyValueList
              columns={2}
              items={[
                { key: 'manifest', label: 'Manifest', value: plan.native.manifest, mono: true },
                { key: 'version', label: 'Version', value: plan.native.version, mono: true },
                { key: 'assets', label: 'Assets', value: plan.native.assets.join(', '), mono: true, span: 2 },
              ]}
            />
          </UICard>
        </UICol>

        <UICol xs={24} md={12}>
          <UICard
            size="small"
            title="4. Marketplace"
            extra={
              <UIStatusBadge
                status={publishedCount > 0 ? 'pending' : 'completed'}
                label={publishedCount > 0 ? `${publishedCount} changed` : 'All pins reused'}
              />
            }
          >
            <UIKeyValueList
              columns={3}
              items={[
                { key: 'published', label: 'Publish', value: publishedCount },
                { key: 'reused', label: 'Reused', value: reusedCount },
                { key: 'pins', label: 'Default pins', value: plan.marketplace.defaultPins.length },
              ]}
            />
          </UICard>
        </UICol>
      </UIRow>

      <UICard
        size="small"
        title="Marketplace package disposition"
        extra={
          <UITypographyText type="secondary" style={{ fontSize: 12 }}>
            {publishedCount} changed · {reusedCount} reused
          </UITypographyText>
        }
      >
        {marketplaceRows.length === 0 ? (
          <UIEmptyState
            title="No Marketplace package changes in this plan"
            description="Existing exact default pins stay unchanged for this train."
          />
        ) : (
          <UITable<MarketplacePackageSelection>
            ariaLabel="Marketplace package disposition"
            columns={marketplaceColumns}
            dataSource={marketplaceRows}
            rowKey="package"
            size="small"
            pagination={false}
            scroll={{ x: 'max-content' }}
            mobileCardRender={(record) => (
              <div
                style={{
                  padding: '12px 14px',
                  borderBottom: '1px solid var(--border-hairline, var(--border-primary))',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <UITypographyText strong>{record.package}</UITypographyText>
                  {record.action === 'publish'
                    ? <UITag variant="warning">Publish</UITag>
                    : <UITag variant="success">Reused</UITag>}
                </div>
                <UISpace wrap size={6}>
                  <UITag>{record.kind}</UITag>
                  <UITypographyText code style={{ fontSize: 12 }}>{record.version}</UITypographyText>
                  <UITypographyText code style={{ fontSize: 11 }}>{formatShortSha(record.sha256, 8)}</UITypographyText>
                </UISpace>
              </div>
            )}
          />
        )}
      </UICard>

      <CompatibilityMatrixTable
        title="Compatibility matrix & Breaking / Non-Breaking toggles"
        matrix={liveCompat.compatibilityMatrix}
        breakingChanges={liveCompat.breakingChanges}
        onToggleBreaking={onToggleBreaking}
      />

      {overrides.length > 0 && (
        <UITypographyText type="secondary" style={{ fontSize: 12 }}>
          {overrides.length} explicit breaking-change override(s) active. Toggling any target immediately resets approval confirmation.
        </UITypographyText>
      )}
    </UISpace>
  );
}
