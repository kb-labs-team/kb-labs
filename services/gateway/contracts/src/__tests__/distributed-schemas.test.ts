import { describe, expect, it } from 'vitest';
import {
  CreatePreviewTunnelRequestSchema,
  ExecuteRequestSchema,
  HelloMessageSchema,
  HostDescriptorSchema,
  HostRegistrationSchema,
  HostStatusSchema,
  NodeHardwarePassportSchema,
  PreviewTunnelRecordSchema,
} from '../index.js';

describe('Distributed execution & preview schemas', () => {
  // case: S-421.1
  it('validates NodeHardwarePassportSchema with gpu and default runtimes', () => {
    const parsed = NodeHardwarePassportSchema.parse({
      cpuCores: 16,
      memoryMb: 65536,
      diskGb: 512,
      gpu: {
        vendor: 'nvidia',
        model: 'RTX 4090',
        vramMb: 24576,
        count: 1,
      },
      arch: 'x64',
      os: 'linux',
    });

    expect(parsed.runtimes).toEqual(['docker']);
    expect(parsed.gpu?.count).toBe(1);

    expect(() =>
      NodeHardwarePassportSchema.parse({
        cpuCores: 0,
        memoryMb: 1024,
        diskGb: 10,
      }),
    ).toThrow();
  });

  // case: S-421.3
  it('accepts draining status and optional hardware, drainingAt, leaseEpoch across host & hello schemas', () => {
    expect(HostStatusSchema.parse('draining')).toBe('draining');

    const hardware = {
      cpuCores: 8,
      memoryMb: 32768,
      diskGb: 256,
      runtimes: ['docker', 'firecracker'] as const,
    };

    const reg = HostRegistrationSchema.parse({
      name: 'gpu-node-1',
      namespaceId: 'ns-1',
      capabilities: ['execution'],
      workspacePaths: ['/var/lib/kb'],
      hardware,
      drainingAt: 1_700_000_000_000,
      leaseEpoch: 4,
    });
    expect(reg.hardware?.runtimes).toEqual(['docker', 'firecracker']);
    expect(reg.leaseEpoch).toBe(4);

    const desc = HostDescriptorSchema.parse({
      hostId: 'host-1',
      name: 'gpu-node-1',
      namespaceId: 'ns-1',
      capabilities: ['execution'],
      status: 'draining',
      lastSeen: 1_700_000_000_000,
      connections: [],
      hardware,
      drainingAt: 1_700_000_000_000,
      leaseEpoch: 4,
    });
    expect(desc.status).toBe('draining');
    expect(desc.drainingAt).toBe(1_700_000_000_000);

    const hello = HelloMessageSchema.parse({
      type: 'hello',
      protocolVersion: '1.0',
      agentVersion: '1.0.0',
      hardware,
      drainingAt: 1_700_000_000_000,
      leaseEpoch: 4,
    });
    expect(hello.hardware?.cpuCores).toBe(8);
  });

  // case: S-422.2
  it('accepts optional queueIfOffline on ExecuteRequestSchema', () => {
    const parsed = ExecuteRequestSchema.parse({
      pluginId: '@kb-labs/workflow',
      handlerRef: 'runWorkflow',
      input: { workflowId: 'nightly' },
      queueIfOffline: true,
    });
    expect(parsed.queueIfOffline).toBe(true);
  });

  // case: S-424.1
  it('validates PreviewTunnelRecordSchema and CreatePreviewTunnelRequestSchema', () => {
    const req = CreatePreviewTunnelRequestSchema.parse({
      projectId: 'proj-web',
      namespaceId: 'ns-1',
      targetPort: 5173,
      ttlMs: 3_600_000,
    });
    expect(req.targetPort).toBe(5173);

    expect(() =>
      CreatePreviewTunnelRequestSchema.parse({
        projectId: 'proj-web',
        targetPort: 70000,
        ttlMs: 3_600_000,
      }),
    ).toThrow();

    const record = PreviewTunnelRecordSchema.parse({
      tunnelId: 'tun-1',
      projectId: 'proj-web',
      namespaceId: 'ns-1',
      hostId: 'host-1',
      targetPort: 5173,
      subdomain: 'web-abc123',
      publicUrl: 'https://web-abc123.kbpreview.example.com',
      createdByUserId: 'u-1',
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_003_600_000,
      ttlMs: 3_600_000,
    });
    expect(record.subdomain).toBe('web-abc123');
    expect(record.targetPort).toBe(5173);
  });
});
