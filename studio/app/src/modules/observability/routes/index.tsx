/**
 * @module @kb-labs/studio-app/modules/observability/routes
 * Observability module routing configuration
 */

import type { RouteObject } from 'react-router-dom';
import { StateBrokerPage } from '../pages/state-broker-page';
import { PrometheusMetricsPage } from '../pages/prometheus-metrics-page';
import { SystemEventsPage } from '../pages/system-events-page';
import { LogsPage } from '../pages/logs-page';
import { LogDetailPage } from '../pages/log-detail-page';
import { ErrorBoundary } from '../../../components/error-boundary';
import { renderIcon } from '../../../routes/helpers';
import type { NavigationItem } from '@/components/ui';
import { RequirePermission } from '../../../auth/guards';

import { OBSERVABILITY_PATHS as PATHS } from '../paths';

// Route keys
const KEYS = {
  MODULE: 'observability',
  STATE_BROKER: 'observability-state-broker',
  PROMETHEUS: 'observability-prometheus',
  EVENTS: 'observability-events',
  LOGS: 'observability-logs',
} as const;

/**
 * Observability routes
 */
export const observabilityRoutes: RouteObject[] = [
  {
    path: PATHS.STATE_BROKER,
    element: <RequirePermission permission="platform-settings:read"><StateBrokerPage /></RequirePermission>,
    errorElement: <ErrorBoundary />,
  },
  {
    path: PATHS.PROMETHEUS,
    element: <PrometheusMetricsPage />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: PATHS.EVENTS,
    element: <RequirePermission permission="platform-settings:read"><SystemEventsPage /></RequirePermission>,
    errorElement: <ErrorBoundary />,
  },
  {
    path: PATHS.LOGS,
    element: <LogsPage />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: PATHS.LOG_DETAIL,
    element: <LogDetailPage />,
    errorElement: <ErrorBoundary />,
  },
];

/**
 * Observability navigation item for sidebar
 */
export const observabilityNavigation: NavigationItem = {
  key: KEYS.MODULE,
  label: 'Observability',
  icon: renderIcon('EyeOutlined'),
  children: [
    {
      key: KEYS.PROMETHEUS,
      label: 'Metrics',
      path: PATHS.PROMETHEUS,
      icon: renderIcon('LineChartOutlined'),
    },
    {
      key: KEYS.LOGS,
      label: 'Logs',
      path: PATHS.LOGS,
      icon: renderIcon('FileTextOutlined'),
    },
  ],
};
