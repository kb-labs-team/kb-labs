import * as React from 'react';
import { Bell, AlertTriangle, XCircle, X, CheckCheck } from 'lucide-react';
import { UIBadge, UIButton, UIDropdown, UIEmptyState, UISpace, UITag, UITooltip, UITypographyText, UITypographyParagraph } from '@kb-labs/studio-ui-kit';
import styles from './kb-notification-bell.module.css';

export interface LogNotification {
  id: string;
  timestamp: string;
  level: 'warn' | 'error';
  message: string;
  plugin?: string;
  executionId?: string;
  error?: {
    name: string;
    message: string;
  };
  read: boolean;
}

export interface KBNotificationBellProps {
  notifications: LogNotification[];
  pendingRequests?: (close: () => void) => React.ReactNode;
  unreadCount: number;
  onMarkAsRead: (id: string) => void;
  onMarkAllAsRead: () => void;
  onClearAll: () => void;
  onClearNotification: (id: string) => void;
  onNotificationClick?: (notification: LogNotification) => void;
}

export function KBNotificationBell({
  notifications,
  pendingRequests,
  unreadCount,
  onMarkAsRead,
  onMarkAllAsRead,
  onClearAll,
  onClearNotification,
  onNotificationClick,
}: KBNotificationBellProps) {
  const [open, setOpen] = React.useState(false);

  const formatTimestamp = (timestamp: string) => {
    const date = new Date(timestamp);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) { return 'Just now'; }
    if (diffMins < 60) { return `${diffMins}m ago`; }
    if (diffHours < 24) { return `${diffHours}h ago`; }
    return `${diffDays}d ago`;
  };

  const getLevelIcon = (level: 'warn' | 'error') => {
    if (level === 'error') {
      return <XCircle size={16} style={{ color: 'var(--error)' }} />;
    }
    return <AlertTriangle size={16} style={{ color: 'var(--warning)' }} />;
  };

  const notificationContent = (
    <div className={styles.panel}>
      <div className={styles.panelHeader}>
        <UISpace>
          <UITypographyText strong>Notifications</UITypographyText>
          {unreadCount > 0 && (
            <UIBadge count={unreadCount} variant="error" />
          )}
        </UISpace>
        <UISpace size="small">
          {notifications.length > 0 && (
            <>
              <UITooltip title="Mark all logs as read">
                <UIButton
                  variant="text"
                  size="small"
                  aria-label="Mark all logs as read"
                  icon={<CheckCheck size={14} />}
                  onClick={(e) => { e.stopPropagation(); onMarkAllAsRead(); }}
                />
              </UITooltip>
              <UITooltip title="Clear all logs">
                <UIButton
                  variant="text"
                  size="small"
                  danger
                  aria-label="Clear all logs"
                  icon={<X size={14} />}
                  onClick={(e) => { e.stopPropagation(); onClearAll(); }}
                />
              </UITooltip>
            </>
          )}
        </UISpace>
      </div>

      <div className={styles.panelList}>
        {open && pendingRequests?.(() => setOpen(false))}
        {notifications.length === 0 ? (
          <div className={styles.emptyState}>
            <UIEmptyState description="No critical logs" style={{ padding: 0 }} />
          </div>
        ) : (
          <div>
            {notifications.map(notification => (
              <div key={notification.id}
                className={`${styles.notifItem} ${!notification.read ? styles.unread : ''}`}
                onClick={() => {
                  if (!notification.read) { onMarkAsRead(notification.id); }
                  if (onNotificationClick) {
                    setOpen(false);
                    onNotificationClick(notification);
                  }
                }}
              >
                <div className={styles.notifRow}>
                  <div className={styles.notifIcon}>{getLevelIcon(notification.level)}</div>
                  <div className={styles.notifBody}>
                    <div className={styles.notifMeta}>
                      <UITag variant={notification.level === 'error' ? 'error' : 'warning'}>
                        {notification.level.toUpperCase()}
                      </UITag>
                      {notification.plugin && (
                        <UITag>{notification.plugin}</UITag>
                      )}
                      <span className={styles.notifTime}>
                        {formatTimestamp(notification.timestamp)}
                      </span>
                    </div>
                    <UITypographyParagraph className={styles.notifMessage} ellipsis={{ rows: 2 }}>
                      {notification.error && typeof notification.error === 'object'
                        ? `${notification.error.name || 'Error'}: ${notification.error.message || 'Unknown error'}`
                        : notification.message || 'No message'}
                    </UITypographyParagraph>
                    {notification.executionId && (
                      <span className={styles.notifExecId}>
                        exec: {notification.executionId.slice(0, 8)}
                      </span>
                    )}
                  </div>
                  <div className={styles.notifClear}>
                    <UIButton
                      variant="text"
                      size="small"
                      aria-label={`Clear notification ${notification.id}`}
                      icon={<X size={12} />}
                      onClick={(e) => { e.stopPropagation(); onClearNotification(notification.id); }}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {notifications.length > 0 && (
        <div className={styles.panelFooter}>
          <UIButton
            variant="link"
            size="small"
            onClick={() => {
              setOpen(false);
              window.location.href = '/observability/logs';
            }}
          >
            View all logs →
          </UIButton>
        </div>
      )}
    </div>
  );

  return (
    <UIDropdown
      open={open}
      onOpenChange={setOpen}
      popupRender={() => notificationContent}
      trigger={['click']}
      placement="bottomRight"
    >
      <UIButton
        variant="text"
        aria-label={`Notifications, ${unreadCount} unread logs`}
        title="Notifications"
        icon={
          <UIBadge count={unreadCount} variant="error" offset={[-2, 2]} size="small">
            <Bell size={18} aria-hidden="true" />
          </UIBadge>
        }
      />
    </UIDropdown>
  );
}
