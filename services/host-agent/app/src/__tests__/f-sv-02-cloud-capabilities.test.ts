import { describe, expect, it, vi } from 'vitest';
import type { CapabilityCall } from '@kb-labs/host-agent-contracts';
import {
  registerHostAgentCapabilityHandlers,
  resolveAdvertisedCapabilities,
} from '../index.js';

describe('F-SV-02 cloud host-agent capability isolation', () => {
  it('advertises only execution for cloud nodes and omits host OS capabilities', () => {
    expect(resolveAdvertisedCapabilities('cloud')).toEqual(['execution']);
    expect(resolveAdvertisedCapabilities('cloud')).not.toContain('filesystem');
    expect(resolveAdvertisedCapabilities('cloud')).not.toContain('git');
    expect(resolveAdvertisedCapabilities('cloud')).not.toContain('search');
    expect(resolveAdvertisedCapabilities('cloud')).not.toContain('shell');
    expect(resolveAdvertisedCapabilities('cloud')).not.toContain('preview');
  });

  it('keeps host OS capabilities advertised for non-cloud workspace agents', () => {
    expect(resolveAdvertisedCapabilities('local')).toEqual([
      'filesystem',
      'git',
      'execution',
      'preview',
    ]);
  });

  it('omits filesystem, search, shell, and preview handlers on cloud nodes', async () => {
    const registered = new Map<string, (call: CapabilityCall) => Promise<unknown>>();
    const registerHandler = vi.fn((adapter: string, handler: (call: CapabilityCall) => Promise<unknown>) => {
      registered.set(adapter, handler);
    });
    const executionHandle = vi.fn(async () => ({ ok: true }));

    registerHostAgentCapabilityHandlers({
      hostType: 'cloud',
      workspacePaths: ['/srv/workspaces'],
      gatewayClient: { registerHandler },
      executionHandler: { handle: executionHandle },
    });

    expect([...registered.keys()]).toEqual(['execution']);
    expect(registered.has('filesystem')).toBe(false);
    expect(registered.has('search')).toBe(false);
    expect(registered.has('shell')).toBe(false);
    expect(registered.has('preview')).toBe(false);

    const call: CapabilityCall = {
      type: 'call',
      requestId: 'req-cloud-exec-1',
      adapter: 'execution',
      method: 'execute',
      args: [],
    };
    await registered.get('execution')!(call);
    expect(executionHandle).toHaveBeenCalledWith(call);
  });

  it('registers filesystem, search, shell, execution, and preview handlers on local nodes', async () => {
    const registered = new Map<string, (call: CapabilityCall) => Promise<unknown>>();
    const registerHandler = vi.fn((adapter: string, handler: (call: CapabilityCall) => Promise<unknown>) => {
      registered.set(adapter, handler);
    });
    const executionHandle = vi.fn(async () => ({ ok: true }));

    registerHostAgentCapabilityHandlers({
      hostType: 'local',
      workspacePaths: ['/srv/workspaces'],
      gatewayClient: { registerHandler },
      executionHandler: { handle: executionHandle },
    });

    expect([...registered.keys()]).toEqual([
      'filesystem',
      'search',
      'shell',
      'execution',
      'preview',
    ]);

    const call: CapabilityCall = {
      type: 'call',
      requestId: 'req-local-exec-1',
      adapter: 'execution',
      method: 'execute',
      args: [],
    };
    await registered.get('execution')!(call);
    expect(executionHandle).toHaveBeenCalledWith(call);
  });
});
