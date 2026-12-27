import { UIIcon } from '@kb-labs/studio-ui-kit';
import type { ThemeMode } from './kb-config-provider';
import styles from './theme-transition-overlay.module.css';

export interface ThemeTransitionOverlayProps {
  show: boolean;
  theme: ThemeMode;
}

const themeConfig: Record<ThemeMode, { icon: string; label: string }> = {
  light: { icon: 'sun', label: 'Light Mode' },
  dark: { icon: 'moon', label: 'Dark Mode' },
  auto: { icon: 'monitor', label: 'Auto Mode' },
};

export function ThemeTransitionOverlay({ show, theme }: ThemeTransitionOverlayProps) {
  const { icon, label } = themeConfig[theme];

  return (
    <div
      className={`theme-transition-overlay ${styles.overlay}`}
      style={{
        transform: show ? 'translateY(0)' : 'translateY(-100%)',
        pointerEvents: show ? 'auto' : 'none',
      }}
    >
      <div
        className={styles.content}
        style={{
          opacity: show ? 1 : 0,
          transitionDelay: show ? '100ms' : '0ms',
        }}
      >
        <UIIcon name={icon} className={styles.icon} />
        <div className={styles.label}>
          Switching to {label}...
        </div>
      </div>
    </div>
  );
}
