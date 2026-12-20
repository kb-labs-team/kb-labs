import { inspectBackups } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.backup.inspect',
  description: 'Inspect backup systemd service, journal tail, Restic snapshots, S3 bucket usage, multipart uploads, and quota forecast',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const bucketId = typeof input.flags['bucket'] === 'string' ? input.flags['bucket'] : undefined;
        const report = await inspectBackups({ hostId: overrides.hostId, bucketId });
        return { exitCode: 0, result: report };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
