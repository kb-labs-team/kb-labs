/**
 * UIStatusBadge — unified runtime/lifecycle status badge wrapping UIBadge.
 * Never renders a blank label for unrecognized states (falls back to Title Case).
 * @demoArgs {"status":"ready"}
 */

import * as React from 'react';
import { UIBadge, type UIBadgeProps, type UIBadgeVariant } from '../core/UIBadge';
import { useUIKitLocale } from '../i18n/locale-context';

export interface StatusPresentation {
  variant: UIBadgeVariant;
  label: string;
}

const STATUS_MAP: Record<string, StatusPresentation> = {
  // success
  ready: { variant: 'success', label: 'Running' },
  running: { variant: 'success', label: 'Running' },
  active: { variant: 'success', label: 'Active' },
  healthy: { variant: 'success', label: 'Healthy' },
  ok: { variant: 'success', label: 'Healthy' },
  passed: { variant: 'success', label: 'Passed' },
  succeeded: { variant: 'success', label: 'Succeeded' },
  completed: { variant: 'success', label: 'Completed' },

  // warning / transitioning
  starting: { variant: 'warning', label: 'Starting' },
  restarting: { variant: 'warning', label: 'Restarting' },
  reloading: { variant: 'warning', label: 'Reloading' },
  stopping: { variant: 'warning', label: 'Stopping' },
  pending: { variant: 'warning', label: 'Pending' },
  queued: { variant: 'warning', label: 'Queued' },
  warming: { variant: 'warning', label: 'Warming up' },
  degraded: { variant: 'warning', label: 'Degraded' },
  insufficient_data: { variant: 'warning', label: 'Warming up' },

  // error
  failed: { variant: 'error', label: 'Failed' },
  error: { variant: 'error', label: 'Error' },
  unhealthy: { variant: 'error', label: 'Unhealthy' },
  crashed: { variant: 'error', label: 'Crashed' },
  offline: { variant: 'error', label: 'Offline' },

  // default / neutral
  stopped: { variant: 'default', label: 'Stopped' },
  idle: { variant: 'default', label: 'Idle' },
  inactive: { variant: 'default', label: 'Inactive' },
  disabled: { variant: 'default', label: 'Disabled' },
  cancelled: { variant: 'default', label: 'Cancelled' },
  skipped: { variant: 'default', label: 'Skipped' },
};

function humanizeStatus(raw: string): string {
  const words = raw.trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!words) {
    return 'Unknown';
  }
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}

export function resolveStatusPresentation(
  status: string | null | undefined,
  customLabels?: Record<string, string>,
): StatusPresentation {
  if (!status || !status.trim()) {
    return { variant: 'default', label: 'Unknown' };
  }
  const key = status.trim().toLowerCase();
  const known = STATUS_MAP[key];
  const custom = customLabels?.[status] ?? customLabels?.[key];
  if (known) {
    return {
      variant: known.variant,
      label: custom || known.label,
    };
  }
  return {
    variant: 'default',
    label: custom || humanizeStatus(status),
  };
}

export interface UIStatusBadgeProps extends Omit<UIBadgeProps, 'variant' | 'children'> {
  status: string | null | undefined;
  /** Explicit text override for this instance. */
  label?: string;
  /** Optional map of status → custom display label. */
  labels?: Record<string, string>;
  /** Optional explicit semantic variant override. */
  variant?: UIBadgeVariant;
}

export function UIStatusBadge({
  status,
  label,
  labels,
  variant,
  className,
  ...rest
}: UIStatusBadgeProps) {
  const { messages } = useUIKitLocale();
  const resolved = resolveStatusPresentation(status, labels);
  const key = status?.trim().toLowerCase() ?? 'unknown';
  const hasCustom = Boolean(labels && status && (labels[status] || labels[key]));
  const localizedLabel = label ?? (hasCustom ? resolved.label : (messages.status[key] ?? resolved.label));
  return (
    <UIBadge variant={variant ?? resolved.variant} className={className} {...rest}>
      {localizedLabel}
    </UIBadge>
  );
}
