import { defineHandler, defineJob, type JobInput, type PluginContextV3 } from '@kb-labs/sdk';
import { collectAll } from '../core/service.js';

const job = defineJob({
  id: 'ops-fast-collect',
  schedule: '*/5 * * * *',
  describe: 'Collects host, container, and HTTPS endpoint snapshots and reconciles incidents',
  handler: async (_input: JobInput, ctx: PluginContextV3) => {
    const res = await collectAll(ctx, { mode: 'fast' });
    ctx.platform.logger?.debug?.('ops:fast-collect finished', {
      overall: res.overall,
      hostsCollected: res.hostsCollected,
      anomalies: res.anomalies.length,
    });
    return res;
  },
});

export const cronDecl = job.toManifest('./jobs/fast-collect.js#default');
export default defineHandler({
  async execute(ctx: PluginContextV3, input: Partial<JobInput> = {}) {
    return job.handler(
      {
        jobId: input.jobId ?? 'ops-fast-collect',
        executedAt: input.executedAt ? new Date(input.executedAt) : new Date(),
        runCount: input.runCount ?? 1,
      },
      ctx,
    );
  },
});
