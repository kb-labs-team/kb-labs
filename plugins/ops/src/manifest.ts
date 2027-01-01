import {
  GET,
  POST,
  combinePermissions,
  kbPlatformPreset,
  type ManifestV3,
} from '@kb-labs/sdk';
import { COLLECTIONS, OPS_BASE_PATH, OPS_ROUTES } from './contracts/index.js';
import { cronDecl as fastCollectCron } from './jobs/fast-collect.js';
import { cronDecl as slowCollectCron } from './jobs/slow-collect.js';

const JSON_FLAG = { name: 'json', type: 'boolean', description: 'Emit compact JSON output' } as const;
const FULL_FLAG = { name: 'full', type: 'boolean', description: 'Emit full unpruned JSON output' } as const;
const HOST_FLAG = { name: 'host', type: 'string', description: 'Target configured host ID' } as const;
const SSH_HOST_FLAG = { name: 'ssh-host', type: 'string', description: 'Override SSH host address for this call' } as const;
const SSH_USER_FLAG = { name: 'ssh-user', type: 'string', description: 'Override SSH user for this call' } as const;
const SSH_KEY_FLAG = { name: 'ssh-key', type: 'string', description: 'Override SSH private key path for this call' } as const;
const SSH_PORT_FLAG = { name: 'ssh-port', type: 'number', description: 'Override SSH port for this call' } as const;
const FRESH_FLAG = { name: 'fresh', type: 'boolean', description: 'Run a fresh collection before reporting' } as const;

const permissions = combinePermissions()
  .with(kbPlatformPreset)
  .withEnv(['KB_OPS_*'])
  .withShell({ allow: ['ssh', 'openssl'], maxConcurrent: 4 })
  .withNetwork({ fetch: ['*'] })
  .withPlatform({
    database: {
      document: {
        collections: [
          COLLECTIONS.snapshots,
          COLLECTIONS.bucketSamples,
          COLLECTIONS.incidents,
          COLLECTIONS.eventOutbox,
        ],
      },
    },
    events: {
      publish: [
        'ops.incident.opened',
        'ops.incident.escalated',
        'ops.incident.resolved',
        'ops.check.passed',
      ],
    },
    notifier: { emit: true },
    activity: { publish: true },
    analytics: true,
  })
  .withQuotas({ timeoutMs: 60_000, memoryMb: 256 })
  .build();

export const manifest = {
  schema: 'kb.plugin/3' as const,
  id: '@kb-labs/ops',
  version: '0.1.0',
  configSection: 'ops',
  settings: {
    schema: {
      type: 'object',
      properties: {
        hosts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1 },
              label: { type: 'string', minLength: 1 },
              ssh: {
                type: 'object',
                properties: {
                  host: { type: 'string', minLength: 1 },
                  hostEnv: { type: 'string', minLength: 1 },
                  port: { type: 'integer', minimum: 1, maximum: 65535 },
                  user: { type: 'string', minLength: 1 },
                  userEnv: { type: 'string', minLength: 1 },
                  keyPath: { type: 'string', minLength: 1 },
                  keyPathEnv: { type: 'string', minLength: 1 },
                  connectTimeoutSec: { type: 'integer', minimum: 1, maximum: 120 },
                  forceCommand: { type: 'boolean' },
                },
                additionalProperties: false,
              },
              docker: {
                type: 'object',
                properties: {
                  discover: { type: 'boolean' },
                  expected: { type: 'array', items: { type: 'string', minLength: 1 } },
                  rootless: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        user: { type: 'string', minLength: 1 },
                        expected: { type: 'array', items: { type: 'string', minLength: 1 } },
                      },
                      required: ['user'],
                      additionalProperties: false,
                    },
                  },
                },
                additionalProperties: false,
              },
              systemd: { type: 'array', items: { type: 'string', minLength: 1 } },
              volumes: { type: 'array', items: { type: 'string', minLength: 1 } },
              backup: {
                type: 'object',
                properties: {
                  systemdService: { type: 'string', minLength: 1 },
                  resticEnvFile: { type: 'string', minLength: 1 },
                  journalLines: { type: 'integer', minimum: 1, maximum: 200 },
                },
                required: ['systemdService'],
                additionalProperties: false,
              },
              thresholds: {
                type: 'object',
                properties: {
                  diskWarnPct: { type: 'number', minimum: 1, maximum: 100 },
                  diskCritPct: { type: 'number', minimum: 1, maximum: 100 },
                  memWarnPct: { type: 'number', minimum: 1, maximum: 100 },
                  memCritPct: { type: 'number', minimum: 1, maximum: 100 },
                  inodeWarnPct: { type: 'number', minimum: 1, maximum: 100 },
                  backupMaxAgeHours: { type: 'number', exclusiveMinimum: 0 },
                  tlsWarnDays: { type: 'number', minimum: 0 },
                  tlsCritDays: { type: 'number', minimum: 0 },
                },
                additionalProperties: false,
              },
            },
            required: ['id', 'ssh'],
            additionalProperties: false,
          },
        },
        buckets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1 },
              label: { type: 'string', minLength: 1 },
              endpoint: { type: 'string', minLength: 1 },
              region: { type: 'string', minLength: 1 },
              bucket: { type: 'string', minLength: 1 },
              accessKeyIdEnv: { type: 'string', minLength: 1 },
              secretAccessKeyEnv: { type: 'string', minLength: 1 },
              quotaBytes: { type: 'number', exclusiveMinimum: 0 },
              warnPct: { type: 'number', minimum: 1, maximum: 100 },
              critPct: { type: 'number', minimum: 1, maximum: 100 },
            },
            required: ['id', 'endpoint', 'bucket', 'accessKeyIdEnv', 'secretAccessKeyEnv'],
            additionalProperties: false,
          },
        },
        endpoints: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1 },
              label: { type: 'string', minLength: 1 },
              url: { type: 'string', minLength: 1 },
              expectedStatus: {
                type: 'array',
                minItems: 1,
                items: { type: 'integer', minimum: 100, maximum: 599 },
              },
              timeoutMs: { type: 'integer', minimum: 500, maximum: 60000 },
              maxLatencyMs: { type: 'integer', exclusiveMinimum: 0 },
              checkTls: { type: 'boolean' },
              tlsWarnDays: { type: 'number', minimum: 0 },
              expectedIp: { type: 'string', minLength: 1 },
            },
            required: ['id', 'url'],
            additionalProperties: false,
          },
        },
        schedule: {
          type: 'object',
          properties: {
            fastCron: { type: 'string', minLength: 1 },
            slowCron: { type: 'string', minLength: 1 },
            retentionDays: { type: 'integer', minimum: 1, maximum: 365 },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  display: {
    name: 'Ops Monitor',
    description:
      'Config-driven monitoring for VPS hosts, root/rootless Docker containers, S3 backup buckets, and HTTPS/TLS endpoints.',
    tags: ['ops', 'vps', 'docker', 's3', 'backups', 'monitoring'],
  },
  i18n: {
    locales: ['en', 'ru'],
  },
  platform: {
    requires: ['documentDatabase'],
    optional: ['analytics'],
  },
  permissions,
  cli: {
    groupMeta: [
      { path: 'ops', describe: 'Infrastructure health, diagnostics, backups, and endpoints' },
      { path: 'ops container', describe: 'Container discovery, deep inspection, and redacted logs' },
      { path: 'ops backup', describe: 'Backup service, Restic snapshots, and S3 bucket usage' },
      { path: 'ops resources', describe: 'Host disk, memory, CPU breakdown, and Docker footprint' },
    ],
    commands: [
      {
        path: 'ops status',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'Compact triage summary of hosts, containers, S3 buckets, endpoints, and active anomalies',
        handler: './cli/commands/status.js#default',
        flags: [HOST_FLAG, SSH_HOST_FLAG, SSH_USER_FLAG, SSH_KEY_FLAG, SSH_PORT_FLAG, FRESH_FLAG, JSON_FLAG, FULL_FLAG],
        examples: ['kb ops status --json', 'kb ops status --host prod --fresh --json'],
      },
      {
        path: 'ops diagnose',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'Return active anomalies with entityId, evidence, and suggested nextTools for root-cause analysis',
        handler: './cli/commands/diagnose.js#default',
        flags: [HOST_FLAG, SSH_HOST_FLAG, SSH_USER_FLAG, SSH_KEY_FLAG, SSH_PORT_FLAG, FRESH_FLAG, JSON_FLAG],
        examples: ['kb ops diagnose --json', 'kb ops diagnose --host prod --fresh --json'],
      },
      {
        path: 'ops run',
        category: 'Ops',
        operationType: 'mutate' as const,
        describe: 'Trigger an immediate collection run (fast: host+endpoints, slow: adds S3+Restic+prune)',
        handler: './cli/commands/collect.js#default',
        flags: [
          { name: 'mode', type: 'string', description: 'fast | slow', default: 'fast' },
          HOST_FLAG, SSH_HOST_FLAG, SSH_USER_FLAG, SSH_KEY_FLAG, SSH_PORT_FLAG, JSON_FLAG,
        ],
        examples: ['kb ops run --mode fast --json', 'kb ops run --mode slow --json'],
      },
      {
        path: 'ops container list',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'List all discovered and expected Docker containers (root and rootless)',
        handler: './cli/commands/container-list.js#default',
        flags: [HOST_FLAG, { name: 'unhealthy-only', type: 'boolean', description: 'Only show unhealthy, stopped, or missing containers' }, JSON_FLAG],
        examples: ['kb ops container list --json', 'kb ops container list --unhealthy-only --json'],
      },
      {
        path: 'ops container inspect',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'Inspect one container: exitCode, OOMKilled, restartCount, last 5 healthcheck logs, image digest, and 24h baseline',
        handler: './cli/commands/container-inspect.js#default',
        flags: [HOST_FLAG, { name: 'name', type: 'string', description: 'Container name', required: true }, JSON_FLAG],
        examples: ['kb ops container inspect --host prod --name api --json'],
      },
      {
        path: 'ops container logs',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'Fetch filtered and secret-redacted logs for a container over SSH',
        handler: './cli/commands/container-logs.js#default',
        flags: [
          HOST_FLAG,
          { name: 'name', type: 'string', description: 'Container name', required: true },
          { name: 'tail', type: 'number', description: 'Number of trailing log lines', default: 100 },
          { name: 'since', type: 'string', description: 'Time window (e.g. 30m, 6h, 2d or ISO timestamp)' },
          { name: 'grep', type: 'string', description: 'Case-insensitive substring filter' },
          SSH_HOST_FLAG, SSH_USER_FLAG, SSH_KEY_FLAG, SSH_PORT_FLAG, JSON_FLAG,
        ],
        examples: ['kb ops container logs --host prod --name api --tail 80 --grep error --json'],
      },
      {
        path: 'ops backup inspect',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'Inspect backup systemd service, journal tail, Restic snapshots, S3 bucket usage, multipart uploads, and quota forecast',
        handler: './cli/commands/backup-inspect.js#default',
        flags: [HOST_FLAG, { name: 'bucket', type: 'string', description: 'Filter by configured bucket ID' }, JSON_FLAG],
        examples: ['kb ops backup inspect --json', 'kb ops backup inspect --bucket prod-backups --json'],
      },
      {
        path: 'ops resources show',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'Breakdown of disk/inodes, docker system df, volume sizes, top processes, CPU steal/iowait, and systemd units',
        handler: './cli/commands/resources-breakdown.js#default',
        flags: [HOST_FLAG, JSON_FLAG],
        examples: ['kb ops resources show --host prod --json'],
      },
      {
        path: 'ops diff',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'Show changes over a window: image digest changes, restart deltas, volume and bucket growth',
        handler: './cli/commands/diff.js#default',
        flags: [HOST_FLAG, { name: 'since', type: 'string', description: 'Window such as 24h, 7d', default: '24h' }, JSON_FLAG],
        examples: ['kb ops diff --since 24h --json'],
      },
      {
        path: 'ops history',
        category: 'Ops',
        operationType: 'read' as const,
        describe: 'Chronological snapshots, S3 samples, and incidents for root-cause correlation',
        handler: './cli/commands/history.js#default',
        flags: [
          HOST_FLAG,
          { name: 'since', type: 'string', description: 'Window such as 24h, 7d', default: '24h' },
          { name: 'entity', type: 'string', description: 'Filter incidents by entityId substring' },
          JSON_FLAG,
        ],
        examples: ['kb ops history --since 24h --entity container:prod:api --json'],
      },
    ],
  },
  rest: {
    basePath: OPS_BASE_PATH,
    routes: [
      GET(OPS_ROUTES.overview, './rest/handlers/overview-handler.js#default', { description: 'Overview data for Studio dashboard' }),
      GET(OPS_ROUTES.containers, './rest/handlers/containers-handler.js#default', { description: 'List containers across configured hosts' }),
      GET(OPS_ROUTES.containerLogs, './rest/handlers/container-logs-handler.js#default', { description: 'Fetch filtered container logs over SSH' }),
      GET(OPS_ROUTES.backups, './rest/handlers/backups-handler.js#default', { description: 'Inspect backups, Restic snapshots, and S3 bucket usage' }),
      GET(OPS_ROUTES.endpoints, './rest/handlers/endpoints-handler.js#default', { description: 'Endpoint probes and TLS expiry status' }),
      GET(OPS_ROUTES.history, './rest/handlers/history-handler.js#default', { description: 'Historical snapshots, samples, and incidents' }),
      GET(OPS_ROUTES.attention, './rest/handlers/attention-handler.js#default', { description: 'Active ops incident summary for Studio attention' }),
      POST(OPS_ROUTES.collect, './rest/handlers/collect-handler.js#default', { description: 'Trigger an immediate collection run' }),
    ],
  },
  cron: {
    schedules: [fastCollectCron, slowCollectCron],
  },
  jobs: {
    handlers: [
      {
        id: 'ops-fast-collect',
        describe: 'Collects host, container, and HTTPS endpoint snapshots every 5 minutes',
        handler: './jobs/fast-collect.js#default',
      },
      {
        id: 'ops-slow-collect',
        describe: 'Collects S3 bucket usage, Restic snapshots, and prunes expired history every 30 minutes',
        handler: './jobs/slow-collect.js#default',
      },
    ],
  },
  studio: {
    version: 2 as const,
    remoteName: 'opsPlugin',
    panel: { entry: './NavigationPanel', attentionEntry: './Attention' },
    pages: [
      { id: 'ops.overview', title: 'Overview', icon: 'DashboardOutlined', route: '/p/ops/overview', entry: './OverviewPage', order: 1 },
      { id: 'ops.containers', title: 'Containers', icon: 'DeploymentUnitOutlined', route: '/p/ops/containers', entry: './ContainersPage', order: 2 },
      { id: 'ops.backups', title: 'Backups & S3', icon: 'DatabaseOutlined', route: '/p/ops/backups', entry: './BackupsPage', order: 3 },
      { id: 'ops.endpoints', title: 'Endpoints & TLS', icon: 'GlobalOutlined', route: '/p/ops/endpoints', entry: './EndpointsPage', order: 4 },
    ],
    menus: [
      { id: 'ops', label: 'Ops', icon: 'CloudOutlined', target: 'ops.overview', order: 50 },
      { id: 'ops.overview', label: 'Overview', parentId: 'ops', target: 'ops.overview', order: 1 },
      { id: 'ops.containers', label: 'Containers', parentId: 'ops', target: 'ops.containers', order: 2 },
      { id: 'ops.backups', label: 'Backups & S3', parentId: 'ops', target: 'ops.backups', order: 3 },
      { id: 'ops.endpoints', label: 'Endpoints & TLS', parentId: 'ops', target: 'ops.endpoints', order: 4 },
    ],
  },
  exports: {
    events: [
      {
        type: 'ops.incident.opened',
        version: 1,
        granularity: 'primary',
        titleKey: 'events.incidentOpened.title',
        descriptionKey: 'events.incidentOpened.description',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['requestKey', 'entityId', 'severity', 'kind', 'summary'],
          properties: {
            requestKey: { type: 'string', minLength: 1 },
            entityId: { type: 'string', minLength: 1 },
            incidentId: { type: 'string', minLength: 1 },
            severity: { type: 'string', enum: ['info', 'warn', 'critical'] },
            kind: { type: 'string', minLength: 1 },
            summary: { type: 'string', minLength: 1 },
            evidence: { type: 'object' },
          },
        },
        sample: {
          requestKey: 'ops:open:container:prod:api:2026-12-28T00:00:00.000Z',
          entityId: 'container:prod:api',
          incidentId: 'inc_01',
          severity: 'critical',
          kind: 'container.unhealthy',
          summary: 'Container "api" is unhealthy',
          evidence: { restartCount: 3 },
        },
        correlationKey: '/entityId',
        idempotencyFields: ['/requestKey'],
      },
      {
        type: 'ops.incident.escalated',
        version: 1,
        granularity: 'primary',
        titleKey: 'events.incidentEscalated.title',
        descriptionKey: 'events.incidentEscalated.description',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['requestKey', 'entityId', 'severity', 'kind', 'summary'],
          properties: {
            requestKey: { type: 'string', minLength: 1 },
            entityId: { type: 'string', minLength: 1 },
            incidentId: { type: 'string', minLength: 1 },
            severity: { type: 'string', enum: ['info', 'warn', 'critical'] },
            previousSeverity: { type: 'string', enum: ['info', 'warn', 'critical'] },
            kind: { type: 'string', minLength: 1 },
            summary: { type: 'string', minLength: 1 },
            evidence: { type: 'object' },
          },
        },
        sample: {
          requestKey: 'ops:escalate:host:prod:disk:2026-12-28T00:10:00.000Z',
          entityId: 'host:prod:disk',
          incidentId: 'inc_02',
          severity: 'critical',
          previousSeverity: 'warn',
          kind: 'host.disk_high',
          summary: 'Disk usage on "prod" is 94%',
          evidence: { usedPct: 94 },
        },
        correlationKey: '/entityId',
        idempotencyFields: ['/requestKey'],
      },
      {
        type: 'ops.incident.resolved',
        version: 1,
        granularity: 'primary',
        titleKey: 'events.incidentResolved.title',
        descriptionKey: 'events.incidentResolved.description',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['requestKey', 'entityId', 'severity', 'kind', 'summary'],
          properties: {
            requestKey: { type: 'string', minLength: 1 },
            entityId: { type: 'string', minLength: 1 },
            incidentId: { type: 'string', minLength: 1 },
            severity: { type: 'string', enum: ['info', 'warn', 'critical'] },
            kind: { type: 'string', minLength: 1 },
            summary: { type: 'string', minLength: 1 },
          },
        },
        sample: {
          requestKey: 'ops:resolve:host:prod:disk:2026-12-28T00:20:00.000Z',
          entityId: 'host:prod:disk',
          incidentId: 'inc_02',
          severity: 'critical',
          kind: 'host.disk_high',
          summary: 'Recovered: Disk usage on "prod" is 94%',
        },
        correlationKey: '/entityId',
        idempotencyFields: ['/requestKey'],
      },
      {
        type: 'ops.check.passed',
        version: 1,
        granularity: 'detail',
        titleKey: 'events.checkPassed.title',
        descriptionKey: 'events.checkPassed.description',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['requestKey', 'entityId', 'kind', 'summary'],
          properties: {
            requestKey: { type: 'string', minLength: 1 },
            entityId: { type: 'string', minLength: 1 },
            kind: { type: 'string', minLength: 1 },
            summary: { type: 'string', minLength: 1 },
            latencyMs: { type: 'number', minimum: 0 },
          },
        },
        sample: {
          requestKey: 'ops:check:endpoint:api:2026-12-28T00:05:00.000Z',
          entityId: 'endpoint:api',
          kind: 'endpoint.probe',
          summary: 'Endpoint "api" returned HTTP 200',
          latencyMs: 84,
        },
        correlationKey: '/entityId',
        idempotencyFields: ['/requestKey'],
      },
    ],
  },
} satisfies ManifestV3;
