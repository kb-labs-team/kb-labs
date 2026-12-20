import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { getContainerLogs } from '../../core/service.js';

interface Query {
  host?: string;
  tail?: string;
  since?: string;
  grep?: string;
}

interface Params {
  name: string;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<Query, never, Params>) {
    const tailParsed = input.query?.tail ? Number(input.query.tail) : 100;
    return getContainerLogs(ctx, {
      hostId: input.query?.host,
      name: input.params?.name ?? '',
      tail: Number.isFinite(tailParsed) ? tailParsed : 100,
      since: input.query?.since,
      grep: input.query?.grep,
    });
  },
});
