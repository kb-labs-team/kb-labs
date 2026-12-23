import { defineHandler, defineJob, type JobInput, type PluginContextV3 } from '@kb-labs/sdk';
import { syncNow } from '../core/service.js';

const job = defineJob({
  id: 'finops-sync',
  schedule: '0 */2 * * *',
  describe: 'Collects GitHub Actions cost snapshots and evaluates FinOps renewal/budget anomalies',
  handler: async (_input: JobInput, ctx: PluginContextV3) => {
    const result = await syncNow(ctx);
    ctx.platform.logger?.debug?.('finops:sync finished', {
      reposCollected: result.reposCollected,
      anomalies: result.anomalies.length,
    });
    return result;
  },
});

export const cronDecl = job.toManifest('./jobs/sync.js#default');
export default defineHandler({
  async execute(ctx: PluginContextV3, input: Partial<JobInput> = {}) {
    return job.handler(
      {
        jobId: input.jobId ?? 'finops-sync',
        executedAt: input.executedAt ? new Date(input.executedAt) : new Date(),
        runCount: input.runCount ?? 1,
      },
      ctx,
    );
  },
});
