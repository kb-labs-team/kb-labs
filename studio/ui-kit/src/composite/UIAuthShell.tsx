/**
 * UIAuthShell component - Standalone centered surface for auth, onboarding, and status screens.
 *
 * Uses Studio design tokens exclusively. No saturated gradients or glow effects.
 * @demoArgs {"title":"Welcome back","description":"Sign in to continue to KB Labs Studio."}
 */

import * as React from 'react';
import styles from './UIAuthShell.module.css';

export interface UIAuthShellProps {
  /** Page heading (rendered as h1) */
  title?: string;
  /** Short secondary description below the title */
  description?: React.ReactNode;
  /** Custom brand element; defaults to the quiet KB Labs Studio mark */
  brand?: React.ReactNode;
  /** Toggle brand header visibility */
  showBrand?: boolean;
  /** Maximum card width in pixels */
  maxWidth?: number;
  /** Show faint dot grid background */
  grid?: boolean;
  /** Optional footer below the main content */
  footer?: React.ReactNode;
  /** Optional test ID applied to the outer landmark */
  testId?: string;
  /** Optional accessible role applied to the outer landmark */
  role?: React.AriaRole;
  /** Additional CSS class on the surface */
  className?: string;
  children: React.ReactNode;
}

export function UIAuthShell({
  title,
  description,
  brand,
  showBrand = true,
  maxWidth = 400,
  grid = true,
  footer,
  testId,
  role,
  className,
  children,
}: UIAuthShellProps) {
  const screenClassName = [styles.screen, grid && styles.screenGrid].filter(Boolean).join(' ');
  const surfaceClassName = [styles.surface, className].filter(Boolean).join(' ');

  return (
    <main className={screenClassName} data-testid={testId} role={role}>
      <section className={surfaceClassName} style={{ maxWidth }}>
        {showBrand && (
          <div className={styles.brand}>
            {brand ?? (
              <>
                <span className={styles.mark} aria-hidden="true">KB</span>
                <div className={styles.brandText}>
                  <span className={styles.brandTitle}>KB Labs Studio</span>
                  <span className={styles.brandSubtitle}>AI/infra control plane</span>
                </div>
              </>
            )}
          </div>
        )}
        {title && <h1 className={styles.heading}>{title}</h1>}
        {description && <p className={styles.description}>{description}</p>}
        {children}
        {footer && <div className={styles.footer}>{footer}</div>}
      </section>
    </main>
  );
}
