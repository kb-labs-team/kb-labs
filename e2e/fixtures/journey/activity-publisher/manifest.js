export const manifest = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/e2e-activity-publisher',
  version: '1.0.0',
  display: { name: 'Journey Activity Publisher', description: 'Activity contract fixture' },
  permissions: { platform: { activity: { read: true, publish: true, update: true } } },
  platform: { requires: ['activity'] },
  cli: {
    groupMeta: [{ path: 'journey-activity', describe: 'Activity fixture' }],
    commands: [{
      path: 'journey-activity publish',
      describe: 'Exercise the native Activity API',
      operationType: 'execute',
      handler: './commands/activity.js#default',
      flags: [
        { name: 'operation', type: 'string', description: 'Fixture operation', required: true },
        { name: 'marker', type: 'string', description: 'Unique fixture marker', required: true },
        { name: 'id', type: 'string', description: 'Activity ID' },
      ],
    }],
  },
}
