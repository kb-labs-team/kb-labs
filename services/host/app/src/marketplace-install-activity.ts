import { randomUUID } from 'node:crypto';
import type { ActivityContext, ActivityService } from '@kb-labs/core-platform';

/** Publish a scoped, best-effort record without exposing arbitrary package URLs or errors. */
export async function trackMarketplaceInstall<T>(
  activity: ActivityService | undefined,
  context: ActivityContext | undefined,
  spec: string,
  install: () => Promise<T>,
): Promise<T> {
  const safeSpec = spec.length <= 120 &&
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9][a-z0-9.+_-]*)?$/i.test(spec)
    ? spec : undefined;
  const requestKey = randomUUID();
  let record: { id: string; version: number } | undefined;
  if (activity && context) {
    try {
      record = await activity.execute(context, 'activity.create', {
        source: 'marketplace',
        title: safeSpec ? 'Install ' + safeSpec : 'Install plugin',
        requestKey,
      });
    } catch {
      // An unavailable Activity store must not prevent installation.
    }
  }
  const finish = async (status: 'completed' | 'failed') => {
    if (!activity || !context || !record) { return; }
    try {
      await activity.execute(context, 'activity.update', {
        id: record.id,
        expectedVersion: record.version,
        requestKey: requestKey + '-finish',
        patch: { status, outcome: status, summary: 'Target project: ' + context.projectId },
      });
    } catch {
      // Preserve the installation result if publishing the outcome fails.
    }
  };
  try {
    const result = await install();
    await finish('completed');
    return result;
  } catch (error) {
    await finish('failed');
    throw error;
  }
}
