import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIBadge, UIIcon, UISpace, UITooltip, type UIBadgeVariant } from '@kb-labs/studio-ui-kit';
import styles from './kb-status-bar.module.css';

const STATUS_TO_VARIANT: Record<NonNullable<StatusBarItemProps['status']>, UIBadgeVariant> = {
  success: 'success',
  error: 'error',
  warning: 'warning',
  processing: 'info',
  default: 'default',
};

export interface StatusBarItemProps {
  icon?: React.ReactNode;
  label: string;
  tooltip?: string;
  status?: 'success' | 'error' | 'warning' | 'processing' | 'default';
  onClick?: () => void;
  clickable?: boolean;
}

export function StatusBarItem({
  icon,
  label,
  tooltip,
  status,
  onClick,
  clickable = !!onClick,
}: StatusBarItemProps) {
  const content = (
    <div
      onClick={onClick}
      className={`${styles.item} ${clickable ? styles.clickable : ''}`}
    >
      {status && <UIBadge variant={STATUS_TO_VARIANT[status]} />}
      {icon && <span className={styles.itemIcon}>{icon}</span>}
      <span>{label}</span>
    </div>
  );

  if (tooltip) {
    return <UITooltip title={tooltip}>{content}</UITooltip>;
  }

  return content;
}

export interface KBStatusBarProps {
  leftItems?: React.ReactNode;
  rightItems?: React.ReactNode;
  children?: React.ReactNode;
}

export function KBStatusBar({ leftItems, rightItems, children }: KBStatusBarProps) {
  return (
    <div className={styles.bar}>
      {children ? (
        children
      ) : (
        <>
          <div className={styles.side}>
            <UISpace size={0}>{leftItems}</UISpace>
          </div>
          <div className={styles.side}>
            <UISpace size={0}>{rightItems}</UISpace>
          </div>
        </>
      )}
    </div>
  );
}

export const StatusBarPresets = {
  ApiConnection: function ApiConnectionPreset({ connected, onClick }: { connected: boolean; onClick?: () => void }) {
    const { t } = useLocale();
    return (
      <StatusBarItem
        icon={<UIIcon name="plug" size="xs" />}
        label={connected
          ? t('shell.statusBar.connected', undefined, 'Connected')
          : t('shell.statusBar.disconnected', undefined, 'Disconnected')}
        status={connected ? 'success' : 'error'}
        tooltip={connected
          ? t('shell.statusBar.apiActive', undefined, 'API connection active')
          : t('shell.statusBar.apiLost', undefined, 'API connection lost')}
        onClick={onClick}
        clickable={!!onClick}
      />
    );
  },

  CloudStatus: function CloudStatusPreset({ synced, onClick }: { synced: boolean; onClick?: () => void }) {
    const { t } = useLocale();
    return (
      <StatusBarItem
        icon={<UIIcon name="cloud" size="xs" />}
        label={synced
          ? t('shell.statusBar.synced', undefined, 'Synced')
          : t('shell.statusBar.syncing', undefined, 'Syncing...')}
        status={synced ? 'success' : 'processing'}
        tooltip={synced
          ? t('shell.statusBar.allSynced', undefined, 'All changes synced')
          : t('shell.statusBar.syncingChanges', undefined, 'Syncing changes...')}
        onClick={onClick}
        clickable={!!onClick}
      />
    );
  },

  User: function UserPreset({ email, onClick }: { email: string; onClick?: () => void }) {
    const { t } = useLocale();
    return (
      <StatusBarItem
        icon={<UIIcon name="user" size="xs" />}
        label={email}
        tooltip={t('shell.statusBar.currentUser', undefined, 'Current user')}
        onClick={onClick}
        clickable={!!onClick}
      />
    );
  },

  Version: function VersionPreset({ version, onClick }: { version: string; onClick?: () => void }) {
    const { t } = useLocale();
    return (
      <StatusBarItem
        label={`v${version}`}
        tooltip={t('shell.statusBar.platformVersion', { version }, 'Platform version {version}')}
        onClick={onClick}
        clickable={!!onClick}
      />
    );
  },

  Settings: function SettingsPreset({ onClick }: { onClick: () => void }) {
    const { t } = useLocale();
    return (
      <StatusBarItem
        icon={<UIIcon name="settings" size="xs" />}
        label={t('nav.settings', undefined, 'Settings')}
        tooltip={t('shell.statusBar.openSettings', undefined, 'Open settings')}
        onClick={onClick}
        clickable
      />
    );
  },

  Help: function HelpPreset({ onClick }: { onClick: () => void }) {
    const { t } = useLocale();
    return (
      <StatusBarItem
        icon={<UIIcon name="help-circle" size="xs" />}
        label={t('shell.help', undefined, 'Help')}
        tooltip={t('shell.statusBar.getHelp', undefined, 'Get help')}
        onClick={onClick}
        clickable
      />
    );
  },

  BackgroundJobs: function BackgroundJobsPreset({ count, onClick }: { count: number; onClick?: () => void }) {
    const { t } = useLocale();
    return (
      <StatusBarItem
        icon={<UIIcon name="zap" size="xs" />}
        label={t('shell.statusBar.jobsRunning', { count }, '{count, plural, one {# job running} other {# jobs running}}')}
        status="processing"
        tooltip={t('shell.statusBar.viewJobs', undefined, 'View background jobs')}
        onClick={onClick}
        clickable={!!onClick}
      />
    );
  },
};
