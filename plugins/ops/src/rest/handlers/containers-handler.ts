import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { listContainers } from '../../core/service.js';

interface Query {
  host?: string;
  unhealthyOnly?: string;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<Query, never, never>) {
    const containers = await listContainers({
      hostId: input.query?.host,
      unhealthyOnly: input.query?.unhealthyOnly === 'true',
    });
    return { containers, count: containers.length };
  },
});
