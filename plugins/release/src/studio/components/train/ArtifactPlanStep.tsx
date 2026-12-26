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
  usePluginI18n,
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
  const { t } = usePluginI18n('@kb-labs/release');

  if (!plan || !liveCompat) {
    return (
      <UICard>
        <UIEmptyState
          title={t('train.empty.noPlanTitle', undefined, 'No release plan loaded')}
          description={t('train.empty.noPlanDesc', undefined, 'Choose a channel and target version in Step 1 to generate a release plan.')}
          action={
            <UIButton variant="primary" onClick={onGoToScope}>
              {t('train.empty.goToScope', undefined, 'Go to Scope & channel')}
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
      title: t('train.plan.colPackage', undefined, 'Package'),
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
      title: t('train.plan.colDisposition', undefined, 'Disposition'),
      dataIndex: 'action',
      width: 150,
      render: (action: MarketplacePackageSelection['action']) => (
        action === 'publish'
          ? <UITag variant="warning">{t('train.plan.badgePublish', undefined, 'Changed · Publish')}</UITag>
          : <UITag variant="success">{t('train.plan.badgeReuse', undefined, 'Reused pin')}</UITag>
      ),
    },
    {
      key: 'version',
      title: t('train.plan.colVersion', undefined, 'Version'),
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
      title: t('train.plan.colDigest', undefined, 'Digest'),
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
      title: t('train.plan.colRanges', undefined, 'Compatibility ranges'),
      dataIndex: 'platformRange',
      render: (_value: unknown, record) => (
        <UITypographyText type="secondary" style={{ fontSize: 12 }}>
          {t('train.compat.colPlatformRange', undefined, 'Host range')}: {record.platformRange ?? 'default'}
          {record.sdkRange ? ` · SDK ${record.sdkRange}` : ''}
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
            label: t('train.plan.metricChannel', undefined, 'Channel'),
            value: plan.channel,
            tone: plan.channel === 'canary' ? 'warning' : 'success',
          },
          {
            key: 'upgradeClass',
            label: t('train.plan.metricCompat', undefined, 'Compatibility'),
            value: liveCompat.compatibilityMatrix.upgradeClass,
            tone: liveCompat.compatibilityMatrix.upgradeClass === 'breaking-migration' ? 'error' : 'success',
          },
          {
            key: 'breaking',
            label: t('train.plan.metricBreaking', undefined, 'Breaking targets'),
            value: breakingCount,
            tone: breakingCount > 0 ? 'error' : 'success',
          },
          {
            key: 'marketplace',
            label: t('train.plan.metricExtensions', undefined, 'Extensions (publish / reused)'),
            value: `${publishedCount} / ${reusedCount}`,
            tone: publishedCount > 0 ? 'warning' : 'muted',
          },
        ]}
      />

      {liveCompat.hasPendingOverrides && (
        <UIAlert
          variant="warning"
          showIcon
          message={t('train.plan.pendingTitle', undefined, 'Compatibility changes need re-seal')}
          description={t(
            'train.plan.pendingDesc',
            undefined,
            'The preview matrix reflects your toggles immediately. Re-seal the plan before approving so the digest matches.',
          )}
          action={
            <UISpace>
              <UIButton size="small" onClick={onResetOverrides} disabled={resealing}>
                {t('train.plan.reset', undefined, 'Reset')}
              </UIButton>
              <UIButton size="small" variant="primary" loading={resealing} onClick={onResealPlan}>
                {t('train.plan.reseal', undefined, 'Re-seal plan')}
              </UIButton>
            </UISpace>
          }
        />
      )}

      {resealError && (
        <UIAlert variant="error" showIcon message={t('train.plan.resealError', { error: resealError }, `Failed to re-seal plan: ${resealError}`)} />
      )}

      <UIRow gutter={[12, 12]}>
        <UICol xs={24} md={12}>
          <UICard
            size="small"
            title={`1. ${t('train.track.platform', undefined, 'Core & Packages')}`}
            extra={<UITag variant="info">{plan.platform.distTag}</UITag>}
          >
            <UIKeyValueList
              columns={2}
              items={[
                { key: 'version', label: t('train.plan.colVersion', undefined, 'Version'), value: plan.platform.version, mono: true },
                { key: 'candidate', label: t('versions.promote.candidateId', undefined, 'Candidate ID'), value: plan.platform.candidateId, mono: true },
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
            title={`2. ${t('train.plan.containersTitle', { count: plan.images.count }, `Containers (${plan.images.count})`)}`}
            extra={
              <UITag variant={plan.images.includeLatest ? 'success' : 'warning'}>
                {plan.images.includeLatest
                  ? t('train.plan.containersLatest', undefined, 'Includes :latest')
                  : t('train.plan.containersNoLatest', undefined, 'No :latest')}
              </UITag>
            }
          >
            <UIKeyValueList
              columns={2}
              items={[
                { key: 'manifest', label: 'Manifest', value: plan.images.manifest, mono: true },
                { key: 'count', label: t('train.track.images', undefined, 'Containers'), value: t('train.plan.containersCountValue', { count: plan.images.count }, `${plan.images.count} images`) },
                { key: 'tags', label: 'Tags', value: plan.images.tags.join(', '), mono: true, span: 2 },
              ]}
            />
          </UICard>
        </UICol>

        <UICol xs={24} md={12}>
          <UICard
            size="small"
            title={`3. ${t('train.plan.nativeTitle', { count: plan.native.assets.length }, `Desktop / Native (${plan.native.assets.length})`)}`}
            extra={
              <UITag variant={plan.native.prerelease ? 'warning' : 'success'}>
                {plan.native.prerelease
                  ? t('train.plan.nativePrerelease', undefined, 'Prerelease')
                  : t('train.plan.nativeRelease', undefined, 'Release')}
              </UITag>
            }
          >
            <UIKeyValueList
              columns={2}
              items={[
                { key: 'manifest', label: 'Manifest', value: plan.native.manifest, mono: true },
                { key: 'version', label: t('train.plan.colVersion', undefined, 'Version'), value: plan.native.version, mono: true },
                { key: 'assets', label: 'Assets', value: plan.native.assets.join(', '), mono: true, span: 2 },
              ]}
            />
          </UICard>
        </UICol>

        <UICol xs={24} md={12}>
          <UICard
            size="small"
            title={`4. ${t('train.track.marketplace', undefined, 'Extensions')}`}
            extra={
              <UIStatusBadge
                status={publishedCount > 0 ? 'pending' : 'completed'}
                label={publishedCount > 0
                  ? t('train.plan.extChanged', { count: publishedCount }, `${publishedCount} changed`)
                  : t('train.plan.extReused', undefined, 'All pins reused')}
              />
            }
          >
            <UIKeyValueList
              columns={3}
              items={[
                { key: 'published', label: t('train.plan.badgePublish', undefined, 'Publish'), value: publishedCount },
                { key: 'reused', label: t('train.plan.badgeReuse', undefined, 'Reused'), value: reusedCount },
                { key: 'pins', label: 'Pins', value: plan.marketplace.defaultPins.length },
              ]}
            />
          </UICard>
        </UICol>
      </UIRow>

      <UICard
        size="small"
        title={t('train.plan.extTableTitle', undefined, 'Extensions disposition')}
        extra={
          <UITypographyText type="secondary" style={{ fontSize: 12 }}>
            {t('train.plan.extSummary', { published: publishedCount, reused: reusedCount }, `${publishedCount} changed · ${reusedCount} reused`)}
          </UITypographyText>
        }
      >
        {marketplaceRows.length === 0 ? (
          <UIEmptyState
            title={t('train.plan.extEmptyTitle', undefined, 'No extension changes in this plan')}
            description={t('train.plan.extEmptyDesc', undefined, 'Existing extension version pins stay unchanged for this release.')}
          />
        ) : (
          <UITable<MarketplacePackageSelection>
            ariaLabel={t('train.plan.extTableTitle', undefined, 'Extensions disposition')}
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
                    ? <UITag variant="warning">{t('train.plan.badgePublish', undefined, 'Changed · Publish')}</UITag>
                    : <UITag variant="success">{t('train.plan.badgeReuse', undefined, 'Reused pin')}</UITag>}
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
        title={t('train.compat.titleWithToggles', undefined, 'Compatibility matrix & breaking toggles')}
        matrix={liveCompat.compatibilityMatrix}
        breakingChanges={liveCompat.breakingChanges}
        onToggleBreaking={onToggleBreaking}
      />

      {overrides.length > 0 && (
        <UITypographyText type="secondary" style={{ fontSize: 12 }}>
          {t(
            'train.plan.overridesNote',
            { count: overrides.length },
            `${overrides.length} explicit breaking-change override(s) active. Toggling any target resets approval confirmation.`,
          )}
        </UITypographyText>
      )}
    </UISpace>
  );
}
