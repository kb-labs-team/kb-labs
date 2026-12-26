/**
 * UIGraphHandle — Pain-free magnetic connection handle for ReactFlow nodes.
 *
 * Wraps `@xyflow/react`'s `<Handle>` with a large 28x28px hit target around a
 * crisp 10px monochrome ring so users never struggle to grab tiny ports.
 */

import * as React from 'react';
import { Handle, Position } from '@xyflow/react';
import clsx from 'clsx';
import type { UIGraphDirection } from './types';
import styles from './UIGraphCanvas.module.css';

export interface UIGraphHandleProps {
  type: 'source' | 'target';
  direction?: UIGraphDirection;
  position?: Position;
  id?: string;
  /** Highlight ring when ready to accept a connection or actively connecting */
  active?: boolean;
  /** Show subtle "+" glyph on hover for quick source creation */
  showPlus?: boolean;
  disabled?: boolean;
  testId?: string;
  ariaLabel?: string;
  title?: string;
  className?: string;
  onClick?: (e: React.MouseEvent<HTMLDivElement>) => void;
}

export function UIGraphHandle({
  type,
  direction = 'TB',
  position,
  id,
  active = false,
  showPlus = false,
  disabled = false,
  testId,
  ariaLabel,
  title,
  className,
  onClick,
}: UIGraphHandleProps) {
  const resolvedPosition =
    position ??
    (direction === 'LR'
      ? type === 'target'
        ? Position.Left
        : Position.Right
      : type === 'target'
        ? Position.Top
        : Position.Bottom);

  return (
    <Handle
      key={`${type}-${resolvedPosition}`}
      id={id}
      type={type}
      position={resolvedPosition}
      isConnectable={!disabled}
      data-testid={disabled ? undefined : testId}
      aria-label={disabled ? undefined : ariaLabel}
      aria-hidden={disabled ? true : undefined}
      title={disabled ? undefined : title}
      onClick={onClick}
      className={clsx(
        styles.handleHit,
        type === 'source' ? styles.handleSource : styles.handleTarget,
        active && styles.handleActive,
        disabled && styles.handleDisabled,
        className,
      )}
    >
      <span className={styles.handleRing} aria-hidden="true">
        {showPlus && <span className={styles.handlePlus}>+</span>}
      </span>
    </Handle>
  );
}
