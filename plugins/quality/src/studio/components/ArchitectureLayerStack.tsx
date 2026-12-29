import * as React from 'react';
import {
  UIButton,
  UIEmptyState,
  UITag,
  formatNumber,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { ArchitectureZoneNode } from '../../contracts/index.js';
import type { TranslateFn } from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface ArchitectureLayerStackProps {
  orderedZones: ArchitectureZoneNode[];
  zoneById: Map<string, ArchitectureZoneNode>;
  focusedZone: ArchitectureZoneNode | null;
  onFocusZone: (zoneId: string | null) => void;
}

function resolveZoneFocusBadge(
  focusedZone: ArchitectureZoneNode | null,
  other: ArchitectureZoneNode,
  t: TranslateFn,
): React.ReactNode {
  if (!focusedZone) {
    return null;
  }
  if (other.id === focusedZone.id) {
    return (
      <UITag variant="info">
        {t('architecture.focus.current', undefined, 'Focused zone')}
      </UITag>
    );
  }

  const edge = focusedZone.outboundEdges.find((e) => e.targetZoneId === other.id);
  if (edge?.legality === 'breached' || (edge?.violationCount ?? 0) > 0) {
    return (
      <UITag variant="error">
        {t('architecture.focus.breached', undefined, 'Breached')}
      </UITag>
    );
  }
  if (edge?.legality === 'under-ceiling' || (edge?.ceilingCount ?? 0) > 0) {
    return (
      <UITag variant="warning">
        {t('architecture.focus.underCeiling', undefined, 'Under ceiling')}
      </UITag>
    );
  }
  if (
    focusedZone.allowedTargets.includes(other.id) ||
    edge?.legality === 'allowed'
  ) {
    return (
      <UITag variant="success">
        {t('architecture.focus.allowed', undefined, 'Allowed target')}
      </UITag>
    );
  }
  if (
    focusedZone.forbiddenTargets.includes(other.id) ||
    (focusedZone.allowedTargets.length > 0 &&
      !focusedZone.allowedTargets.includes(other.id))
  ) {
    return (
      <UITag variant="neutral">
        {t('architecture.focus.forbidden', undefined, 'Forbidden')}
      </UITag>
    );
  }
  return null;
}

function ArchitectureZoneRow({
  zone,
  zoneById,
  focusedZone,
  onFocusZone,
}: {
  zone: ArchitectureZoneNode;
  zoneById: Map<string, ArchitectureZoneNode>;
  focusedZone: ArchitectureZoneNode | null;
  onFocusZone: (zoneId: string | null) => void;
}): React.ReactElement {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const isSelected = focusedZone?.id === zone.id;
  const toggleFocus = () => onFocusZone(isSelected ? null : zone.id);

  const allowedLabels = Array.from(
    new Set([
      ...zone.allowedTargets.map((id) => zoneById.get(id)?.label ?? id),
      ...zone.outboundEdges
        .filter((e) => e.legality === 'allowed')
        .map((e) => e.targetLabel),
    ]),
  );

  const breachedEdges = zone.outboundEdges.filter(
    (e) => e.legality === 'breached' || e.violationCount > 0,
  );
  const ceilingEdges = zone.outboundEdges.filter(
    (e) =>
      (e.legality === 'under-ceiling' || e.ceilingCount > 0) &&
      e.violationCount === 0,
  );
  const hasNoOutbound =
    allowedLabels.length === 0 &&
    breachedEdges.length === 0 &&
    ceilingEdges.length === 0;

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={isSelected}
      className={[
        styles.zoneRow,
        isSelected && styles.zoneRowFocused,
        focusedZone && !isSelected && styles.zoneRowDimmed,
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={toggleFocus}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleFocus();
        } else if (e.key === 'Escape' && focusedZone) {
          e.preventDefault();
          onFocusZone(null);
        }
      }}
    >
      <div className={styles.zoneIdentity}>
        <div className={styles.zoneTitleLine}>
          <span className={styles.zoneName}>{zone.label}</span>
          {resolveZoneFocusBadge(focusedZone, zone, t)}
        </div>
        <span className={styles.zoneLayerCaption}>
          {t('architecture.stack.layerLabel', { layer: zone.layer })}
        </span>
      </div>

      <div className={styles.zoneStats}>
        {zone.packageCount > 0 && (
          <span>
            {t('architecture.stack.packagesMeta', { count: zone.packageCount })}
          </span>
        )}
        <span>
          {t('architecture.stack.linesMeta', {
            lines: formatNumber(zone.prodLines, undefined, locale),
          })}
        </span>
      </div>

      <div className={styles.zonePills}>
        {zone.isolateSiblings && (
          <UITag variant="neutral">
            {t('architecture.stack.isolatedSiblings', undefined, 'Isolated siblings')}
          </UITag>
        )}
        {zone.forbidNodeBuiltins && (
          <UITag variant="neutral">
            {t('architecture.stack.noNodeBuiltins', undefined, 'No Node built-ins')}
          </UITag>
        )}

        {allowedLabels.map((target) => (
          <span key={`allow-${target}`} className={styles.targetPill}>
            {t('architecture.stack.allowedTargetPill', { target })}
          </span>
        ))}

        {hasNoOutbound && (
          <span className={styles.zoneLayerCaption}>
            {zone.layer === 0
              ? t(
                  'architecture.stack.noOutboundTargets',
                  undefined,
                  'Foundation leaf (no internal dependencies)',
                )
              : t(
                  'architecture.stack.noInternalImports',
                  undefined,
                  'No internal zone imports',
                )}
          </span>
        )}

        {breachedEdges.map((edge) => (
          <UITag key={`breach-${edge.targetZoneId}`} variant="error">
            {t('architecture.stack.breachPill', {
              target: edge.targetLabel,
              count: Math.max(1, edge.violationCount),
            })}
          </UITag>
        ))}

        {zone.siblingBreachCount > 0 && (
          <UITag variant="error">
            {t('architecture.stack.siblingBreachPill', {
              count: zone.siblingBreachCount,
            })}
          </UITag>
        )}

        {ceilingEdges.map((edge) => (
          <UITag key={`ceiling-${edge.targetZoneId}`} variant="warning">
            {t('architecture.stack.ceilingPill', {
              target: edge.targetLabel,
              count: Math.max(1, edge.ceilingCount),
            })}
          </UITag>
        ))}

        {zone.siblingCeilingCount > 0 && (
          <UITag variant="warning">
            {t('architecture.stack.siblingCeilingPill', {
              count: zone.siblingCeilingCount,
            })}
          </UITag>
        )}
      </div>
    </div>
  );
}

export function ArchitectureLayerStack({
  orderedZones,
  zoneById,
  focusedZone,
  onFocusZone,
}: ArchitectureLayerStackProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/quality');

  return (
    <section className={styles.panelSurface}>
      <div className={styles.panelHeader}>
        <div className={styles.panelTitleGroup}>
          <h2 className={styles.panelTitle}>
            {t('architecture.stack.title', undefined, 'Topological layer stack')}
          </h2>
          <p className={styles.panelSubtitle}>
            {t(
              'architecture.stack.focusHint',
              undefined,
              'Select any zone to inspect allowed targets, forbidden directions, and boundary breaches.',
            )}
          </p>
        </div>
        <UITag variant="neutral">
          {t('architecture.stack.direction', undefined, 'Foundation → Consumers')}
        </UITag>
      </div>

      {focusedZone && (
        <div className={styles.focusStatusStrip}>
          <span>
            {t('architecture.stack.focusedBanner', { zone: focusedZone.label })}
          </span>
          <UIButton
            variant="text"
            size="small"
            onClick={() => onFocusZone(null)}
          >
            {t('architecture.stack.clearFocus', undefined, 'Clear focus')}
          </UIButton>
        </div>
      )}

      {orderedZones.length === 0 ? (
        <UIEmptyState
          compact
          title={t('architecture.empty.title', undefined, 'No architectural zones detected')}
          description={t(
            'architecture.empty.desc',
            undefined,
            'Add packages or configure zones in quality settings to inspect dependency layers.',
          )}
        />
      ) : (
        <div className={styles.layerStack}>
          {orderedZones.map((zone) => (
            <ArchitectureZoneRow
              key={zone.id}
              zone={zone}
              zoneById={zoneById}
              focusedZone={focusedZone}
              onFocusZone={onFocusZone}
            />
          ))}
        </div>
      )}
    </section>
  );
}
