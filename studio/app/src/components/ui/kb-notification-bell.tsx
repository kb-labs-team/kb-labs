import * as React from 'react';
import { Bell, AlertTriangle, XCircle, X, CheckCheck } from 'lucide-react';
import { useLocale, useViewport } from '@kb-labs/studio-hooks';
import { UIBadge, UIButton, UIDrawer, UIDropdown, UIEmptyState, UISpace, UITag, UITooltip, UITypographyText, UITypographyParagraph, formatRelativeTime } from '@kb-labs/studio-ui-kit';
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
  const { isMobile } = useViewport();
  const { locale, t } = useLocale();

  const formatTimestamp = (timestamp: string) => formatRelativeTime(timestamp, Date.now(), locale);

  const getLevelIcon = (level: 'warn' | 'error') => {
    if (level === 'error') {
      return <XCircle size={16} style={{ color: 'var(--error)' }} />;
    }
    return <AlertTriangle size={16} style={{ color: 'var(--warning)' }} />;
  };

  const notificationContent = (
    <div className={styles.panel}>
      {isMobile ? (
        notifications.length > 0 && (
          <div className={styles.sheetActionsBar}>
            <UIButton
              variant="text"
              size="small"
              aria-label={t('shell.markAllLogsRead', undefined, 'Mark all logs as read')}
              icon={<CheckCheck size={14} />}
              onClick={(e) => { e.stopPropagation(); onMarkAllAsRead(); }}
            >
              {t('shell.markAllRead', undefined, 'Mark all read')}
            </UIButton>
            <UIButton
              variant="text"
              size="small"
              danger
              aria-label={t('shell.clearAllLogs', undefined, 'Clear all logs')}
              icon={<X size={14} />}
              onClick={(e) => { e.stopPropagation(); onClearAll(); }}
            >
              {t('shell.clearAll', undefined, 'Clear all')}
            </UIButton>
          </div>
        )
      ) : (
        <div className={styles.panelHeader}>
          <UISpace>
            <UITypographyText strong>{t('shell.notifications', undefined, 'Notifications')}</UITypographyText>
            {unreadCount > 0 && (
              <UIBadge count={unreadCount} variant="error" />
            )}
          </UISpace>
          <UISpace size="small">
            {notifications.length > 0 && (
              <>
                <UITooltip title={t('shell.markAllLogsRead', undefined, 'Mark all logs as read')}>
                  <UIButton
                    variant="text"
                    size="small"
                    aria-label={t('shell.markAllLogsRead', undefined, 'Mark all logs as read')}
                    icon={<CheckCheck size={14} />}
                    onClick={(e) => { e.stopPropagation(); onMarkAllAsRead(); }}
                  />
                </UITooltip>
                <UITooltip title={t('shell.clearAllLogs', undefined, 'Clear all logs')}>
                  <UIButton
                    variant="text"
                    size="small"
                    danger
                    aria-label={t('shell.clearAllLogs', undefined, 'Clear all logs')}
                    icon={<X size={14} />}
                    onClick={(e) => { e.stopPropagation(); onClearAll(); }}
                  />
                </UITooltip>
              </>
            )}
          </UISpace>
        </div>
      )}

      <div className={styles.panelList}>
        {open && pendingRequests?.(() => setOpen(false))}
        {notifications.length === 0 ? (
          <div className={styles.emptyState}>
            <UIEmptyState description={t('shell.noCriticalLogs', undefined, 'No critical logs')} style={{ padding: 0 }} />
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
                        ? `${notification.error.name || 'Error'}: ${notification.error.message || t('shell.unknownError', undefined, 'Unknown error')}`
                        : notification.message || t('shell.noMessage', undefined, 'No message')}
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
                      aria-label={t('shell.clearNotification', { id: notification.id }, 'Clear notification {id}')}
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
            {t('shell.viewAllLogs', undefined, 'View all logs →')}
          </UIButton>
        </div>
      )}
    </div>
  );

  const unreadLabel = t(
    'shell.unreadLogsLabel',
    { count: unreadCount },
    unreadCount === 0
      ? 'Notifications, no unread notifications'
      : unreadCount === 1
        ? 'Notifications, 1 unread notification'
        : `Notifications, ${unreadCount} unread notifications`,
  );

  const triggerButton = (
    <button
      type="button"
      className={styles.railTrigger}
      aria-label={unreadLabel}
      title={t('shell.notifications', undefined, 'Notifications')}
      onClick={isMobile ? () => setOpen(true) : undefined}
    >
      <Bell size={17} strokeWidth={1.7} aria-hidden="true" />
      {unreadCount > 0 && (
        <span className={styles.railBadge} aria-hidden="true">
          {unreadCount > 99 ? '99+' : unreadCount}
        </span>
      )}
    </button>
  );

  if (isMobile) {
    return (
      <>
        <button
          type="button"
          className={styles.mobileTrigger}
          aria-label={unreadLabel}
          title={t('shell.notifications', undefined, 'Notifications')}
          onClick={() => setOpen(true)}
        >
          <Bell size={17} strokeWidth={1.75} aria-hidden="true" />
          {unreadCount > 0 && (
            <span className={styles.mobileBadge} aria-hidden="true">
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </button>
        <UIDrawer
          title={
            <UISpace size={8}>
              <span>{t('shell.notifications', undefined, 'Notifications')}</span>
              {unreadCount > 0 && <UIBadge count={unreadCount} variant="error" />}
            </UISpace>
          }
          placement="bottom"
          height="78dvh"
          open={open}
          onClose={() => setOpen(false)}
          mobileBottomSheet
          styles={{ body: { padding: 0 } }}
        >
          <div className={styles.sheetPanel}>{notificationContent}</div>
        </UIDrawer>
      </>
    );
  }

  return (
    <UIDropdown
      open={open}
      onOpenChange={setOpen}
      popupRender={() => notificationContent}
      trigger={['click']}
      placement="bottomRight"
    >
      {triggerButton}
    </UIDropdown>
  );
}
