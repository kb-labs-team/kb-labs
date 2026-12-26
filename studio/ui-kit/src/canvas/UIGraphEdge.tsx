/**
 * UIGraphEdge — Rounded orthogonal edge with ELK bend-points, hover focus,
 * wide hit target, and inline midpoint insert/disconnect pills.
 */

import * as React from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  type EdgeProps,
} from '@xyflow/react';
import {
  alignOrthogonalEndpoints,
  buildRoundedOrthogonalPath,
  getLongestSegmentMidpoint,
} from './layout-elk';
import type { UIGraphEdgeVariant, UIGraphLayoutPoint } from './types';
import styles from './UIGraphCanvas.module.css';

export interface UIGraphEdgeInternalData extends Record<string, unknown> {
  variant?: UIGraphEdgeVariant;
  label?: string;
  animated?: boolean;
  dimmed?: boolean;
  highlighted?: boolean;
  elkPoints?: readonly UIGraphLayoutPoint[];
  useElkRoute?: boolean;
  onRemove?: () => void;
  onInsert?: () => void;
  removeLabel?: string;
  insertLabel?: string;
  onHoverChange?: (edgeId: string | null) => void;
}

const VARIANT_STROKE: Record<UIGraphEdgeVariant, string> = {
  default: 'var(--border-secondary, #52525b)',
  primary: 'var(--link, #3b82f6)',
  trigger: 'var(--text-secondary, #a1a1aa)',
  data: 'var(--info, #06b6d4)',
  artifact: 'var(--text-tertiary, #71717a)',
  loop: 'var(--warning, #f59e0b)',
  skip: 'var(--text-tertiary, #71717a)',
};

const VARIANT_DASH: Partial<Record<UIGraphEdgeVariant, string>> = {
  data: '5 4',
  artifact: '3 4',
  loop: '7 5',
  skip: '2 5',
};

export function UIGraphEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  markerEnd,
}: EdgeProps) {
  const edgeData = (data ?? {}) as UIGraphEdgeInternalData;
  const [selfHovered, setSelfHovered] = React.useState(false);

  const variant: UIGraphEdgeVariant = edgeData.variant ?? 'default';
  const stroke = VARIANT_STROKE[variant] ?? VARIANT_STROKE.default;
  const dashArray = VARIANT_DASH[variant];
  const isHovered = selfHovered || Boolean(edgeData.highlighted);
  const opacity = edgeData.dimmed && !isHovered ? 0.18 : 1;

  let path: string | null = null;
  let labelX = 0;
  let labelY = 0;

  if (edgeData.useElkRoute && edgeData.elkPoints && edgeData.elkPoints.length >= 2) {
    const pts = alignOrthogonalEndpoints(
      edgeData.elkPoints,
      { x: sourceX, y: sourceY },
      { x: targetX, y: targetY },
      sourcePosition,
      targetPosition,
    );
    if (pts.length >= 2) {
      path = buildRoundedOrthogonalPath(pts, 12);
      const mid = getLongestSegmentMidpoint(pts);
      labelX = mid.x;
      labelY = mid.y;
    }
  }

  if (path === null) {
    const [smoothPath, lx, ly] = getSmoothStepPath({
      sourceX,
      sourceY,
      targetX,
      targetY,
      sourcePosition,
      targetPosition,
      borderRadius: 12,
      offset: 24,
    });
    path = smoothPath;
    labelX = lx;
    labelY = ly;
  }

  const hasActions = Boolean(edgeData.onInsert) || Boolean(edgeData.onRemove);
  const showActions = isHovered && hasActions;
  const showPill = Boolean(edgeData.label) || showActions;
  const isInteractive = hasActions;

  const handleEnter = () => {
    if (!isInteractive) {
      return;
    }
    setSelfHovered(true);
    edgeData.onHoverChange?.(id);
  };

  const handleLeave = () => {
    if (!isInteractive) {
      return;
    }
    setSelfHovered(false);
    edgeData.onHoverChange?.(null);
  };

  const markerId = `kb-edge-arrow-${variant}-${isHovered ? 'hi' : 'base'}`;

  return (
    <g
      onMouseEnter={isInteractive ? handleEnter : undefined}
      onMouseLeave={isInteractive ? handleLeave : undefined}
      style={{
        opacity,
        transition: 'opacity 140ms ease-out',
        pointerEvents: isInteractive ? undefined : 'none',
      }}
      data-testid={`edge-${id}`}
      data-edge-variant={variant}
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth={isHovered ? '6.5' : '5.5'}
          markerHeight={isHovered ? '6.5' : '5.5'}
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9.5 5 L 0 8.5 z" fill={stroke} />
        </marker>
      </defs>

      {/* Wide transparent hit area only on interactive edges so read-only overlays never occlude node clicks */}
      {isInteractive && (
        <path
          d={path}
          fill="none"
          stroke="transparent"
          strokeWidth={18}
          className={styles.edgeHitPath}
        />
      )}

      <BaseEdge
        id={id}
        path={path}
        interactionWidth={0}
        markerEnd={markerEnd ?? `url(#${markerId})`}
        className={edgeData.animated ? styles.edgeAnimated : undefined}
        style={{
          stroke,
          strokeWidth: isHovered ? 2.25 : variant === 'primary' || variant === 'loop' ? 1.75 : 1.4,
          strokeDasharray: dashArray,
          transition: 'stroke-width 140ms ease-out, stroke 140ms ease-out',
        }}
      />

      {showPill && (
        <EdgeLabelRenderer>
          <div
            className={`${styles.edgeLabelPill} ${isHovered ? styles.edgeLabelPillActive : ''}`}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
            onMouseEnter={handleEnter}
            onMouseLeave={handleLeave}
          >
            {edgeData.label && <span className={styles.edgeLabelText}>{edgeData.label}</span>}
            {showActions && edgeData.onInsert && (
              <button
                type="button"
                className={styles.edgeActionBtn}
                aria-label={edgeData.insertLabel ?? 'Insert'}
                title={edgeData.insertLabel ?? 'Insert'}
                onClick={(e) => {
                  e.stopPropagation();
                  edgeData.onInsert?.();
                }}
              >
                +
              </button>
            )}
            {showActions && edgeData.onRemove && (
              <button
                type="button"
                className={`${styles.edgeActionBtn} ${styles.edgeActionDanger}`}
                aria-label={edgeData.removeLabel ?? 'Disconnect'}
                title={edgeData.removeLabel ?? 'Disconnect'}
                data-testid={`disconnect-edge-${id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  edgeData.onRemove?.();
                }}
              >
                ×
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </g>
  );
}
