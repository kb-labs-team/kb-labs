/**
 * UIInspectorSection — Clean hairline-separated section block for inspector panels.
 * Supports optional collapsing with chevron rotation and single-line header actions.
 */

import * as React from 'react';
import clsx from 'clsx';
import styles from './UIInspectorPanel.module.css';

export interface UIInspectorSectionProps {
  title: React.ReactNode;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Remove inner horizontal/vertical padding for edge-to-edge list items */
  flush?: boolean;
  testId?: string;
  children: React.ReactNode;
}

function ChevronGlyph({ open }: { open: boolean }) {
  return (
    <span
      className={clsx(styles.sectionChevron, open && styles.sectionChevronOpen)}
      aria-hidden="true"
    >
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
        <path
          d="M6 3.5L10.5 8L6 12.5"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

export function UIInspectorSection({
  title,
  badge,
  action,
  collapsible = false,
  defaultOpen = true,
  open: controlledOpen,
  onOpenChange,
  flush = false,
  testId,
  children,
}: UIInspectorSectionProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;

  const toggle = () => {
    const next = !isOpen;
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next);
    }
    onOpenChange?.(next);
  };

  return (
    <section
      className={styles.section}
      data-testid={testId}
      data-open={collapsible ? (isOpen ? 'true' : 'false') : 'true'}
    >
      <div
        className={clsx(
          styles.sectionHeader,
          collapsible && !isOpen && styles.sectionHeaderCollapsible,
        )}
      >
        {collapsible ? (
          <button
            type="button"
            className={styles.sectionTitleBtn}
            aria-expanded={isOpen}
            onClick={toggle}
          >
            <ChevronGlyph open={isOpen} />
            <span className={styles.sectionTitleText}>{title}</span>
            {badge !== undefined && badge !== null && (
              <span className={styles.sectionBadge}>{badge}</span>
            )}
          </button>
        ) : (
          <div className={styles.sectionTitleStatic}>
            <span className={styles.sectionTitleText}>{title}</span>
            {badge !== undefined && badge !== null && (
              <span className={styles.sectionBadge}>{badge}</span>
            )}
          </div>
        )}
        {action && <div className={styles.sectionAction}>{action}</div>}
      </div>

      {(!collapsible || isOpen) && (
        <div className={clsx(styles.sectionBody, flush && styles.sectionBodyFlush)}>
          {children}
        </div>
      )}
    </section>
  );
}
