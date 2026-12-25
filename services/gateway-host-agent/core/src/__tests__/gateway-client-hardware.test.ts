import { describe, it, expect, afterEach } from 'vitest';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { HelloMessageSchema, type NodeHardwarePassport } from '@kb-labs/host-agent-contracts';
import { GatewayClient } from '../ws/gateway-client.js';

describe('GatewayClient hardware passport handshake', () => {
  const servers: WebSocketServer[] = [];
  const clients: GatewayClient[] = [];

  afterEach(async () => {
    for (const client of clients) {
      client.stop();
    }
    clients.length = 0;

    await Promise.all(
      servers.map(
        (wss) =>
          new Promise<void>((resolve) => {
            wss.close(() => resolve());
          }),
      ),
    );
    servers.length = 0;
  });

  // case: S-421.1
  it('sends hardware passport in the hello message on /hosts/connect', async () => {
    const hardware: NodeHardwarePassport = {
      cpuCores: 16,
      memoryMb: 65536,
      diskGb: 512,
      gpu: { vendor: 'nvidia', model: 'L40S', vramMb: 49152, count: 1 },
      runtimes: ['docker', 'firecracker'],
      arch: 'x64',
      os: 'linux',
    };

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/hosts/connect' });
    servers.push(wss);
    await new Promise<void>((resolve) => { wss.once('listening', resolve); });
    const { port } = wss.address() as AddressInfo;

    const receivedHello = new Promise<Record<string, unknown>>((resolve) => {
      wss.once('connection', (socket) => {
        socket.once('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          socket.send(
            JSON.stringify({
              type: 'connected',
              protocolVersion: '1.0',
              hostId: 'host-hw-1',
              sessionId: 'sess-hw-1',
            }),
          );
          resolve(msg);
        });
      });
    });

    const connected = new Promise<{ hostId: string; sessionId: string }>((resolve) => {
      const client = new GatewayClient({
        gatewayUrl: `http://127.0.0.1:${port}`,
        agentVersion: '0.1.0',
        getAccessToken: () => 'test-machine-token',
        capabilities: ['execution', 'filesystem'],
        hostType: 'cloud',
        projectIds: ['proj-ml'],
        hardware,
        onConnected: (hostId, sessionId) => resolve({ hostId, sessionId }),
      });
      clients.push(client);
      void client.connect();
    });

    const hello = await receivedHello;
    const parsed = HelloMessageSchema.parse(hello);
    expect(parsed.type).toBe('hello');
    expect(parsed.hardware).toEqual(hardware);
    expect(parsed.projectIds).toEqual(['proj-ml']);

    const handshake = await connected;
    expect(handshake).toEqual({ hostId: 'host-hw-1', sessionId: 'sess-hw-1' });
  });
});
