import { ActivityError, ActivityService, type ActivityServiceOptions } from './activity.js';
import type { IDocumentDatabase } from './adapters/database.js';
import type { IConfig } from './adapters/config.js';

/** Assemble the same project Activity service for each platform entry point. */
export async function createConfiguredActivityService(
  docs: IDocumentDatabase,
  config?: IConfig,
  options: ActivityServiceOptions = {},
): Promise<ActivityService> {
  const section: unknown = await config?.getConfig('activity');
  const retentionDays = section && typeof section === 'object' && 'retentionDays' in section
    ? section.retentionDays : undefined;
  if (retentionDays !== undefined && (typeof retentionDays !== 'number' || !Number.isFinite(retentionDays) || retentionDays < 0)) {
    throw new ActivityError('INVALID_INPUT', 'Activity retentionDays must be a non-negative number.', 'Correct the Activity configuration.');
  }
  return new ActivityService(docs, {
    ...options,
    ...(typeof retentionDays === 'number' ? { retentionDays } : {}),
  });
}
