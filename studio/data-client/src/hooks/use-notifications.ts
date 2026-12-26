/**
 * @module @kb-labs/studio-data-client/hooks/use-notifications
 * React hook for tracking critical log notifications
 */

import { useState, useEffect, useCallback } from 'react';
import type { ObservabilityDataSource } from '../sources/observability-source';
import type { LogRecord } from '../contracts/observability';

export interface LogNotification {
  id: string;
  /** Real persisted log ID from backend (only present when log.id exists; never synthetic) */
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

export interface UseNotificationsResult {
  notifications: LogNotification[];
  unreadCount: number;
  markAsRead: (id: string) => void;
  markAllAsRead: () => void;
  clearAll: () => void;
  clearNotification: (id: string) => void;
}

const MAX_NOTIFICATIONS = 50;

function extractNotificationError(raw: LogRecord['err'] | LogRecord['error']): { name: string; message: string } | undefined {
  if (!raw) {
    return undefined;
  }
  if (typeof raw === 'string') {
    return { name: 'Error', message: raw };
  }
  if (typeof raw === 'object') {
    const name = typeof raw.name === 'string' && raw.name ? raw.name : 'Error';
    const message = typeof raw.message === 'string' && raw.message ? raw.message : '';
    if (!message && !raw.name) {
      return undefined;
    }
    return { name, message: message || name };
  }
  return undefined;
}

/**
 * Hook to track critical log notifications (warn/error/fatal) from SSE stream
 *
 * Automatically subscribes to log stream and filters warn/error/fatal logs.
 * Maintains a deduplicated list of recent critical logs with read/unread status.
 *
 * @param source - Observability data source
 * @param maxNotifications - Maximum number of notifications to keep (default: 50)
 * @param enabled - Whether the SSE subscription should stay active (default: true)
 */
export function useNotifications(
  source: ObservabilityDataSource,
  maxNotifications: number = MAX_NOTIFICATIONS,
  enabled: boolean = true,
): UseNotificationsResult {
  const [notifications, setNotifications] = useState<LogNotification[]>([]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    return source.subscribeToLogs(
      (log: LogRecord) => {
        // Track warn, error, and fatal logs
        if (log.level !== 'warn' && log.level !== 'error' && log.level !== 'fatal') {
          return;
        }

        // Safely extract message (handle objects being passed as message)
        let messageText = 'No message';
        if (log.msg) {
          messageText = typeof log.msg === 'string' ? log.msg : JSON.stringify(log.msg);
        }

        const persistedId = typeof log.id === 'string' && log.id.trim().length > 0 ? log.id.trim() : undefined;
        const traceId = typeof log.traceId === 'string' && log.traceId.length > 0
          ? log.traceId
          : typeof log.trace === 'string' && log.trace.length > 0
            ? log.trace
            : undefined;
        const dedupeKey = persistedId ?? `${log.time}|${log.level}|${messageText}`;

        const notification: LogNotification = {
          id: dedupeKey,
          logId: persistedId,
          timestamp: log.time,
          level: log.level,
          message: messageText,
          plugin: log.plugin,
          executionId: log.executionId,
          traceId,
          error: extractNotificationError(log.err ?? log.error),
          read: false,
        };

        setNotifications((prev) => {
          if (prev.some((item) => item.id === notification.id)) {
            return prev;
          }
          return [notification, ...prev].slice(0, maxNotifications);
        });
      },
      (err) => {
        console.error('Notifications SSE error:', err);
      }
    );
  }, [source, maxNotifications, enabled]);

  const unreadCount = notifications.filter((n) => !n.read).length;

  const markAsRead = useCallback((id: string) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, read: true } : n))
    );
  }, []);

  const markAllAsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
  }, []);

  const clearAll = useCallback(() => {
    setNotifications([]);
  }, []);

  const clearNotification = useCallback((id: string) => {
    setNotifications((prev) => prev.filter((n) => n.id !== id));
  }, []);

  return {
    notifications,
    unreadCount,
    markAsRead,
    markAllAsRead,
    clearAll,
    clearNotification,
  };
}
