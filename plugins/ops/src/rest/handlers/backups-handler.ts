import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { inspectBackups } from '../../core/service.js';

interface Query {
  host?: string;
  bucket?: string;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<Query, never, never>) {
    return inspectBackups({
      hostId: input.query?.host,
      bucketId: input.query?.bucket,
    });
  },
});
