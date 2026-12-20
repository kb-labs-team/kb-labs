export const manifest = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/e2e-cron-fixture',
  version: '1.0.0',
  display: {
    name: 'Journey Cron Fixture',
    description: 'Deterministic plugin cron fixture for workflow and Studio schedule coverage',
  },
  cron: {
    schedules: [
      {
        id: 'daily-review',
        schedule: '0 0 * * *',
        job: {
          type: 'daily-review',
          payload: {},
        },
        describe: 'No-op daily review cron fixture',
        enabled: true,
      },
      {
        id: 'export-backup',
        schedule: '0 0 * * *',
        job: {
          type: 'export-backup',
          payload: {},
        },
        describe: 'No-op export backup cron fixture',
        enabled: true,
      },
    ],
  },
  jobs: {
    handlers: [
      {
        id: 'daily-review',
        describe: 'No-op daily review fixture handler',
        handler: './jobs/daily-review.js#default',
      },
      {
        id: 'export-backup',
        describe: 'No-op export backup fixture handler',
        handler: './jobs/export-backup.js#default',
      },
    ],
  },
};
