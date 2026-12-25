import { defineHandler, useConfig, type PluginContextV3 } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { listAvailableBackends } from '../../backends/registry.js';
import { isSecuredMode } from './operator-gate.js';

export const backendsHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    const config = await useConfig<AgentsPluginConfig>();
    const securedMode = isSecuredMode(ctx);
    return {
      securedMode,
      backends: listAvailableBackends({
        securedMode,
        config: config?.backends,
      }),
    };
  },
});

export default backendsHandler;
