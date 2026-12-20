import { defineHandler, defineJob, type JobInput, type PluginContextV3 } from '@kb-labs/sdk';
import { collectAll } from '../core/service.js';

const job = defineJob({
  id: 'ops-slow-collect',
  schedule: '*/30 * * * *',
  describe: 'Collects S3 bucket usage, Restic snapshots, and prunes expired history',
  handler: async (_input: JobInput, ctx: PluginContextV3) => {
    const res = await collectAll(ctx, { mode: 'slow' });
    ctx.platform.logger?.debug?.('ops:slow-collect finished', {
      overall: res.overall,
      bucketsCollected: res.bucketsCollected,
      anomalies: res.anomalies.length,
    });
    return res;
  },
});

export const cronDecl = job.toManifest('./jobs/slow-collect.js#default');
export default defineHandler({
  async execute(ctx: PluginContextV3, input: Partial<JobInput> = {}) {
    return job.handler(
      {
        jobId: input.jobId ?? 'ops-slow-collect',
        executedAt: input.executedAt ? new Date(input.executedAt) : new Date(),
        runCount: input.runCount ?? 1,
      },
      ctx,
    );
  },
});
