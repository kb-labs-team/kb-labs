import { test, expect, type Page } from '@playwright/test';

const PROJECT_ID = 'prj_obs_fixture';
const NOW = Date.now();

const PROMETHEUS_SAMPLE = `
# HELP http_request_duration_ms HTTP request duration in milliseconds
# TYPE http_request_duration_ms histogram
http_request_duration_ms_bucket{le="5",method="GET",route="/api/v1/health",status_code="200",tenant="default",plugin=""} 4
http_request_duration_ms_bucket{le="25",method="GET",route="/api/v1/health",status_code="200",tenant="default",plugin=""} 10
http_request_duration_ms_bucket{le="100",method="GET",route="/api/v1/health",status_code="200",tenant="default",plugin=""} 10
http_request_duration_ms_bucket{le="10000",method="GET",route="/api/v1/health",status_code="200",tenant="default",plugin=""} 10
http_request_duration_ms_bucket{le="+Inf",method="GET",route="/api/v1/health",status_code="200",tenant="default",plugin=""} 10
http_request_duration_ms_sum{method="GET",route="/api/v1/health",status_code="200",tenant="default",plugin=""} 90
http_request_duration_ms_count{method="GET",route="/api/v1/health",status_code="200",tenant="default",plugin=""} 10
http_request_duration_ms_bucket{le="5",method="GET",route="/api/v1/plugins/agents/sessions",status_code="200",tenant="default",plugin="agents"} 0
http_request_duration_ms_bucket{le="25",method="GET",route="/api/v1/plugins/agents/sessions",status_code="200",tenant="default",plugin="agents"} 2
http_request_duration_ms_bucket{le="100",method="GET",route="/api/v1/plugins/agents/sessions",status_code="200",tenant="default",plugin="agents"} 5
http_request_duration_ms_bucket{le="10000",method="GET",route="/api/v1/plugins/agents/sessions",status_code="200",tenant="default",plugin="agents"} 5
http_request_duration_ms_bucket{le="+Inf",method="GET",route="/api/v1/plugins/agents/sessions",status_code="200",tenant="default",plugin="agents"} 5
http_request_duration_ms_sum{method="GET",route="/api/v1/plugins/agents/sessions",status_code="200",tenant="default",plugin="agents"} 150
http_request_duration_ms_count{method="GET",route="/api/v1/plugins/agents/sessions",status_code="200",tenant="default",plugin="agents"} 5
http_requests_total{method="GET",route="/api/v1/health",status_code="200",tenant="default",plugin=""} 10
http_requests_total{method="GET",route="/api/v1/plugins/agents/sessions",status_code="200",tenant="default",plugin="agents"} 4
http_requests_total{method="GET",route="/api/v1/plugins/agents/sessions",status_code="500",tenant="default",plugin="agents"} 1
kb_plugin_request_total{plugin="agents",status_code="200"} 4
kb_plugin_request_total{plugin="agents",status_code="500"} 1
kb_plugin_request_duration_ms_sum{plugin="agents"} 150
kb_plugin_request_duration_ms_count{plugin="agents"} 5
service_operation_total{operation="http.GET /api/v1/plugins/agents/sessions",status="ok"} 4
service_operation_total{operation="http.GET /api/v1/plugins/agents/sessions",status="error"} 1
service_operation_duration_ms_sum{operation="http.GET /api/v1/plugins/agents/sessions",status="ok"} 100
service_operation_duration_ms_count{operation="http.GET /api/v1/plugins/agents/sessions",status="ok"} 4
service_operation_duration_ms_sum{operation="http.GET /api/v1/plugins/agents/sessions",status="error"} 50
service_operation_duration_ms_count{operation="http.GET /api/v1/plugins/agents/sessions",status="error"} 1
process_uptime_seconds 900
process_cpu_percent 3.2
process_rss_bytes 240000000
process_heap_used_bytes 96000000
process_event_loop_lag_ms 14.5
service_active_operations 2
`;

const MOCK_LOGS = [
  {
    id: 'log-err-1',
    time: new Date(NOW - 5_000).toISOString(),
    level: 'error',
    msg: 'Plugin route mount failed for agents',
    serviceId: 'rest',
    plugin: 'agents',
    operation: 'plugin.mount',
    reasonCode: 'route_mount_failed',
    traceId: 'trace-abc-123',
    requestId: 'req-001',
    err: { name: 'MountError', message: 'Duplicate route', stack: 'MountError: Duplicate route\n    at mountPlugin (rest.ts:42)' },
  },
  {
    id: 'log-info-2',
    time: new Date(NOW - 4_000).toISOString(),
    level: 'info',
    msg: 'Retrying route mount',
    serviceId: 'rest',
    plugin: 'agents',
    operation: 'plugin.mount',
    traceId: 'trace-abc-123',
    requestId: 'req-001',
  },
  {
    id: 'log-warn-3',
    time: new Date(NOW - 3_000).toISOString(),
    level: 'warn',
    msg: 'Shadowed plugin skipped',
    serviceId: 'kb-project-runtime',
    plugin: 'viewer',
    reasonCode: 'plugin_discovery_failed',
    traceId: 'trace-xyz-999',
    requestId: 'req-002',
  },
];

async function installObservabilityMocks(page: Page) {
  let streamRequested = false;

  await page.addInitScript((projectId) => {
    window.localStorage.setItem('kb-studio-active-project', projectId);
  }, PROJECT_ID);

  await page.route('**/auth/me', (route) =>
    route.fulfill({ json: { ok: true, data: { userId: 'local-admin', namespaceId: 'local', email: 'local-admin', tenantId: 'local' } } }),
  );
  await page.route('**/auth/permissions', (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          permissions: [
            'projects:read',
            'projects:write',
            'plugins:read',
            'platform-settings:read',
            'platform-settings:write',
          ],
        },
      },
    }),
  );
  await page.route('**/api/v1/projects', (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: [{ id: PROJECT_ID, name: 'obs-demo', path: '/tmp/obs-demo', status: 'active', declaration: 'present', pathExists: true }],
      },
    }),
  );
  await page.route('**/api/ready', (route) =>
    route.fulfill({ json: { ok: true, data: { ready: true } } }),
  );
  await page.route('**/api/health', (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          status: 'healthy',
          version: '1.0',
          uptime: 1800,
          timestamp: new Date(NOW).toISOString(),
          adapters: {
            llm: { available: true, latencyMs: 12 },
            cache: { available: true, latencyMs: 1 },
          },
          upstreams: {
            marketplace: { status: 'up', latencyMs: 2 },
            state: { status: 'up', latencyMs: 1 },
          },
          projectRuntimes: {
            limit: 4,
            active: 2,
            runtimes: [
              { projectId: PROJECT_ID, state: 'ready', lastUsedAt: new Date(NOW - 2000).toISOString(), inflight: 1, restarts: 0, keptRunningSchedules: 2 },
            ],
          },
        },
      },
    }),
  );
  await page.route('**/api/observability/health', (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          schema: 'kb.observability/1',
          contractVersion: '1.0',
          serviceId: 'gateway',
          instanceId: 'gw-test:1',
          observedAt: new Date(NOW).toISOString(),
          status: 'healthy',
          uptimeSec: 1800,
          metricsEndpoint: '/metrics',
          logsSource: 'gateway',
          capabilities: ['httpMetrics', 'eventLoopMetrics', 'operationMetrics', 'logCorrelation'],
          checks: [{ id: 'upstream:state', status: 'ok', latencyMs: 1, message: 'Upstream healthy' }],
          snapshot: { cpuPercent: 2.5, rssBytes: 310_000_000, heapUsedBytes: 90_000_000, eventLoopLagMs: 10.2, activeOperations: 3 },
          topOperations: [{ operation: 'gateway.upstream.state.health', count: 10, avgDurationMs: 4.5, maxDurationMs: 9.0, errorCount: 0 }],
          state: 'active',
        },
      },
    }),
  );
  await page.route('**/api/v1/studio/registry', (route) =>
    route.fulfill({ json: { ok: true, data: { schema: 'kb.studio/2', schemaVersion: 2, plugins: [] } } }),
  );
  await page.route('**/api/v1/plugins/registry', (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          manifests: [
            { pluginId: 'agents', displayName: 'Agent', version: '0.1.0', manifest: { id: '@kb-labs/agents' } },
            { pluginId: 'viewer', displayName: 'Viewer', version: '0.1.0', manifest: { id: '@kb-labs/viewer' } },
          ],
        },
      },
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/rest/metrics`, (route) =>
    route.fulfill({ contentType: 'text/plain', body: PROMETHEUS_SAMPLE }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/rest/observability/health`, (route) =>
    route.fulfill({
      json: {
        schema: 'kb.observability/1',
        contractVersion: '1.0',
        serviceId: 'rest',
        instanceId: 'rest-test:2',
        observedAt: new Date(NOW).toISOString(),
        status: 'healthy',
        uptimeSec: 900,
        metricsEndpoint: '/metrics',
        logsSource: 'rest',
        capabilities: ['httpMetrics', 'eventLoopMetrics', 'operationMetrics', 'logCorrelation'],
        checks: [{ id: 'plugin-routes', status: 'ok', message: '12 plugin routes mounted' }],
        snapshot: { cpuPercent: 3.2, rssBytes: 240_000_000, heapUsedBytes: 96_000_000, eventLoopLagMs: 14.5, activeOperations: 2 },
        topOperations: [],
        state: 'active',
      },
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/rest/observability/metrics/history*`, (route) => {
    const url = new URL(route.request().url());
    const metric = url.searchParams.get('metric');
    const points = [0, 1, 2, 3].map((idx) => ({
      timestamp: NOW - (3 - idx) * 5_000,
      value: metric === 'errors' ? (idx >= 2 ? 1 : 0) : metric === 'latency' ? 12 + idx * 3 : 10 + idx * 2,
    }));
    return route.fulfill({ json: { ok: true, data: points } });
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/rest/observability/state-broker`, (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          uptime: 900_000,
          totalEntries: 14,
          totalSize: 374_771,
          hitRate: 0.72,
          missRate: 0.28,
          evictions: 3,
          namespaces: { kb: { entries: 14, size: 374_771, oldestEntry: 36_000 } },
        },
        meta: { source: 'state-broker', daemonUrl: 'http://127.0.0.1:59873' },
      },
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/rest/logs/stream*`, (route) => {
    streamRequested = true;
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' });
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/rest/logs/*`, (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split('/').pop();
    const target = MOCK_LOGS.find((l) => l.id === id) ?? MOCK_LOGS[0]!;
    const related = MOCK_LOGS.filter((l) => l.id !== target.id && l.traceId === target.traceId);
    return route.fulfill({ json: { ok: true, data: { log: target, related } } });
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/rest/logs?*`, (route) => {
    const url = new URL(route.request().url());
    const levels = (url.searchParams.get('level') ?? '').split(',').filter(Boolean);
    const plugin = url.searchParams.get('plugin');
    const traceId = url.searchParams.get('traceId');
    const filtered = MOCK_LOGS.filter((l) => {
      if (levels.length && !levels.includes(l.level)) return false;
      if (plugin && l.plugin !== plugin) return false;
      if (traceId && l.traceId !== traceId) return false;
      return true;
    });
    return route.fulfill({
      json: {
        ok: true,
        data: { logs: filtered, total: filtered.length, hasMore: false, filters: {}, stats: {} },
      },
    });
  });

  return { wasStreamRequested: () => streamRequested };
}

test('shows fleet telemetry, accurate latency bounds, per-plugin drill-down, cache and contract tabs @S-378.1 @S-378.2 @S-378.3', async ({ page }) => {
  await installObservabilityMocks(page);
  await page.goto('/observability/prometheus-metrics');

  await expect(page.getByText('2 / 4', { exact: true })).toBeVisible();
  await expect(page.getByText('100.0')).toBeVisible();
  await expect(page.getByText('10000.0ms')).toHaveCount(0);
  await expect(page.getByText('Gateway', { exact: true })).toBeVisible();
  await expect(page.getByText('Project REST', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('72.0')).toBeVisible();
  await expect(page.getByText(/kb · 14/)).toBeVisible();

  await page.getByRole('button', { name: 'Endpoints' }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByText('/observability/health').first()).toBeVisible();
  await drawer.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('tab', { name: 'Plugins & Operations' }).click();
  await expect(page.getByRole('cell', { name: 'agents' }).first()).toBeVisible();
  await expect(page.getByText('Per-Tenant Metrics')).toHaveCount(0);
  await page.getByRole('row', { name: /agents/ }).first().getByRole('button', { name: /Logs/i }).click();
  await expect(page).toHaveURL(/\/observability\/logs\?.*plugin=agents/);
});

test('opens logs in history mode, syncs URL filters, counts traceId, opens Inspector drawer and full page @S-378.4 @S-378.5 @S-378.6', async ({ page }) => {
  const tracker = await installObservabilityMocks(page);
  await page.goto('/observability/logs');

  await expect(page.getByText('Plugin route mount failed for agents')).toBeVisible();
  expect(tracker.wasStreamRequested()).toBe(false);

  // Unique traces from traceId (trace-abc-123, trace-xyz-999)
  await expect(page.getByText(/2 traces/i)).toBeVisible();

  // Keyboard expand/collapse contract (S-270.7)
  const rowButton = page.getByRole('button', { name: /Plugin route mount failed for agents/ });
  await rowButton.focus();
  await page.keyboard.press('Enter');
  await expect(rowButton).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Enter');
  await expect(rowButton).toHaveAttribute('aria-expanded', 'false');

  // Errors quick filter -> URL sync without redundant chip for base preset
  await page.locator('.ant-segmented-item-label').filter({ hasText: 'Errors' }).click();
  await expect(page).toHaveURL(/level=error%2Cfatal|level=error,fatal/);
  await expect(page.getByText('level: error,fatal')).toHaveCount(0);

  // Inspect drawer
  await page.getByRole('button', { name: /Inspect/i }).first().click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByText('route_mount_failed').first()).toBeVisible();
  await expect(drawer.getByText('trace-abc-123').first()).toBeVisible();

  await drawer.getByRole('tab', { name: /Related/i }).click();
  await expect(drawer.getByText('Retrying route mount')).toBeVisible();
  await expect(drawer.getByText('Current')).toBeVisible();

  await drawer.getByRole('tab', { name: /Details/i }).click();
  await drawer.getByRole('button', { name: /Filter traceId/i }).click();
  await expect(page).toHaveURL(/traceId=trace-abc-123/);

  await drawer.getByRole('button', { name: /Open full page/i }).click();
  await expect(page).toHaveURL(/\/observability\/logs\/log-err-1/);
  await expect(page.getByRole('button', { name: /Back to Logs/i })).toBeVisible();
  await expect(page.getByText('MountError', { exact: true })).toBeVisible();
  await expect(page.getByText('Retrying route mount')).toBeVisible();
  await expect(page.getByText('unknown', { exact: true })).toHaveCount(0);
});
