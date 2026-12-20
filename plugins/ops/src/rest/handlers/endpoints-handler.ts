import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { getOverview } from '../../core/service.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    const overview = await getOverview();
    return {
      endpoints: overview.endpoints,
      hostCerts: overview.hosts.flatMap((host) =>
        (host.certs ?? []).map((cert) => ({
          hostId: host.hostId,
          hostLabel: host.label ?? host.hostId,
          name: cert.name,
          notAfter: cert.notAfter,
          daysRemaining: cert.daysRemaining,
        })),
      ),
      checkedAt: overview.checkedAt,
      freshnessSec: overview.freshnessSec,
    };
  },
});
