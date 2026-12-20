import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { getHistory } from '../../core/service.js';

interface Query {
  host?: string;
  since?: string;
  entity?: string;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<Query, never, never>) {
    return getHistory({
      hostId: input.query?.host,
      since: input.query?.since,
      entity: input.query?.entity,
    });
  },
});
