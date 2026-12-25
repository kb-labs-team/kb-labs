import { z } from 'zod';
import {
  NodeGpuPassportSchema,
  NodeHardwarePassportSchema,
  NodeRuntimeEngineSchema,
  type NodeGpuPassport,
  type NodeHardwarePassport,
  type NodeRuntimeEngine,
} from '@kb-labs/gateway-contracts';

export {
  NodeRuntimeEngineSchema,
  NodeGpuPassportSchema,
  NodeHardwarePassportSchema,
  type NodeRuntimeEngine,
  type NodeGpuPassport,
  type NodeHardwarePassport,
};

/** Host → Gateway hello handshake message sent on /hosts/connect */
export const HelloMessageSchema = z.object({
  type: z.literal('hello'),
  protocolVersion: z.string(),
  agentVersion: z.string(),
  hostId: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  hostType: z.enum(['local', 'cloud']).optional(),
  projectId: z.string().optional(),
  projectIds: z.array(z.string()).optional(),
  workspaces: z
    .array(
      z.object({
        workspaceId: z.string(),
        repoFingerprint: z.string().optional(),
        branch: z.string().optional(),
      }),
    )
    .optional(),
  plugins: z
    .array(
      z.object({
        id: z.string(),
        version: z.string(),
      }),
    )
    .optional(),
  hardware: NodeHardwarePassportSchema.optional(),
  drainingAt: z.number().optional(),
  leaseEpoch: z.number().int().nonnegative().optional(),
});
export type HelloMessage = z.infer<typeof HelloMessageSchema>;
