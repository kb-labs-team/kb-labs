import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import { useLocale, useViewport } from '@kb-labs/studio-hooks';
import { UIBadge, UIButton, UIDrawer, UIDropdown, UIEmptyState, UIIcon, UISpace, UITag, UITooltip, UITypographyText, UITypographyParagraph, formatRelativeTime } from '@kb-labs/studio-ui-kit';
import styles from './kb-notification-bell.module.css';

export interface LogNotification {
  id: string;
  /** Real persisted backend log ID (absent for synthetic/live-only entries) */
  logId?: string;
  timestamp: string;
  level: 'warn' | 'error' | 'fatal';
  message: string;
  plugin?: string;
  executionId?: string;
  traceId?: string;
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
  onViewAllLogs?: () => void;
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
  onViewAllLogs,
}: KBNotificationBellProps) {
  const [open, setOpen] = React.useState(false);
  const { isMobile } = useViewport();
  const { locale, t } = useLocale();
  const navigate = useNavigate();
  const panelRef = React.useRef<HTMLDivElement>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);

  React.useEffect(() => {
    if (!open || isMobile) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      panelRef.current?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, isMobile]);

  const handleViewAllLogs = () => {
    setOpen(false);
    if (onViewAllLogs) {
      onViewAllLogs();
    } else {
      navigate('/observability/logs');
    }
  };

  const formatTimestamp = (timestamp: string) => formatRelativeTime(timestamp, Date.now(), locale);

  const getLevelIcon = (level: LogNotification['level']) => {
    if (level === 'error' || level === 'fatal') {
      return <UIIcon name="x-circle" size="base" color="error" />;
    }
    return <UIIcon name="alert-triangle" size="base" color="warning" />;
  };

  const notificationContent = (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="region"
      aria-label={t('shell.notifications', undefined, 'Notifications')}
      className={styles.panel}
    >
      {isMobile ? (
        notifications.length > 0 && (
          <div className={styles.sheetActionsBar}>
            <UIButton
              variant="text"
              size="small"
              aria-label={t('shell.markAllLogsRead', undefined, 'Mark all logs as read')}
              icon={<UIIcon name="check-check" size="sm" />}
              onClick={(e) => { e.stopPropagation(); onMarkAllAsRead(); }}
            >
              {t('shell.markAllRead', undefined, 'Mark all read')}
            </UIButton>
            <UIButton
              variant="text"
              size="small"
              danger
              aria-label={t('shell.clearAllLogs', undefined, 'Clear all logs')}
              icon={<UIIcon name="close" size="sm" />}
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
                    icon={<UIIcon name="check-check" size="sm" />}
                    onClick={(e) => { e.stopPropagation(); onMarkAllAsRead(); }}
                  />
                </UITooltip>
                <UITooltip title={t('shell.clearAllLogs', undefined, 'Clear all logs')}>
                  <UIButton
                    variant="text"
                    size="small"
                    danger
                    aria-label={t('shell.clearAllLogs', undefined, 'Clear all logs')}
                    icon={<UIIcon name="close" size="sm" />}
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
            {notifications.map((notification) => (
              <div
                key={notification.id}
                className={`${styles.notifItem} ${!notification.read ? styles.unread : ''}`}
              >
                <div className={styles.notifRow}>
                  <button
                    type="button"
                    className={styles.notifMainButton}
                    onClick={() => {
                      if (!notification.read) { onMarkAsRead(notification.id); }
                      if (onNotificationClick) {
                        setOpen(false);
                        onNotificationClick(notification);
                      }
                    }}
                  >
                    <div className={styles.notifIcon}>{getLevelIcon(notification.level)}</div>
                    <div className={styles.notifBody}>
                      <div className={styles.notifMeta}>
                        <UITag variant={notification.level === 'error' || notification.level === 'fatal' ? 'error' : 'warning'}>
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
                          {t('shell.notificationExecPrefix', { id: notification.executionId.slice(0, 8) }, 'execution: {id}')}
                        </span>
                      )}
                    </div>
                  </button>
                  <div className={styles.notifClear}>
                    <UIButton
                      variant="text"
                      size="small"
                      aria-label={t('shell.clearNotification', { id: notification.id }, 'Clear notification {id}')}
                      icon={<UIIcon name="close" size="xs" />}
                      onClick={(e) => { e.stopPropagation(); onClearNotification(notification.id); }}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className={styles.panelFooter}>
        <UIButton
          variant="link"
          size="sm"
          icon={<UIIcon name="scroll-text" size="xs" />}
          onClick={handleViewAllLogs}
        >
          {t('shell.viewAllLogs', undefined, 'View all logs')}
        </UIButton>
      </div>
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
    <UITooltip
      title={t('shell.notifications', undefined, 'Notifications')}
      placement="right"
      open={open ? false : undefined}
    >
      <button
        ref={triggerRef}
        type="button"
        className={styles.railTrigger}
        aria-label={unreadLabel}
        aria-expanded={open}
        onClick={isMobile ? () => setOpen(true) : undefined}
      >
        <UIIcon name="bell" size="base" />
        {unreadCount > 0 && (
          <span className={styles.railBadge} aria-hidden="true">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>
    </UITooltip>
  );

  if (isMobile) {
    return (
      <>
        <UITooltip
          title={t('shell.notifications', undefined, 'Notifications')}
          open={open ? false : undefined}
        >
          <button
            ref={triggerRef}
            type="button"
            className={styles.mobileTrigger}
            aria-label={unreadLabel}
            aria-expanded={open}
            onClick={() => setOpen(true)}
          >
            <UIIcon name="bell" size="base" />
            {unreadCount > 0 && (
              <span className={styles.mobileBadge} aria-hidden="true">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </button>
        </UITooltip>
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
