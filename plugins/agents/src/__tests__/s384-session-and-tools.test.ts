import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionManager } from '../core/planning/session-manager.js';
import { sanitizeToolEnv, validatePath } from '../tools/utils.js';

describe('S-384 session tenant isolation, path containment, and env sanitization', () => {
  let rootDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-agents-root-'));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-agents-outside-'));
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  // case: S-384.2
  it('generates hex crypto session IDs and isolates tenants on load/list', async () => {
    const tenantA = new SessionManager(rootDir, 'tenant-a');
    const tenantB = new SessionManager(rootDir, 'tenant-b');
    const local = new SessionManager(rootDir, 'local');

    const createdA = await tenantA.createSession({ mode: 'execute', task: 'task a', agentId: 'orchestrator' });
    const createdB = await tenantB.createSession({ mode: 'execute', task: 'task b', agentId: 'orchestrator' });

    expect(createdA.id).toMatch(/^session-\d+-[0-9a-f]{16}$/);
    expect(createdB.id).toMatch(/^session-\d+-[0-9a-f]{16}$/);
    expect(createdA.id).not.toBe(createdB.id);

    expect((await tenantA.loadSession(createdA.id))?.id).toBe(createdA.id);
    expect(await tenantA.loadSession(createdB.id)).toBeNull();
    expect(await tenantA.getSessionInfo(createdB.id)).toBeNull();

    const listA = await tenantA.listSessions();
    expect(listA.sessions.map(s => s.id)).toEqual([createdA.id]);

    const listLocal = await local.listSessions();
    expect(listLocal.sessions.map(s => s.id).sort()).toEqual([createdA.id, createdB.id].sort());
  });

  // case: S-384.3
  it('blocks non-existent symlink escapes and .kb/agents mutations in validatePath', async () => {
    const linkDir = path.join(rootDir, 'linked');
    await fs.symlink(outsideDir, linkDir);

    const escapedNewFile = validatePath(rootDir, 'linked/nested/pwn.ts');
    expect(escapedNewFile.valid).toBe(false);

    const siblingBypass = validatePath(rootDir, `${rootDir}-evil/secret.ts`);
    expect(siblingBypass.valid).toBe(false);

    const blockedState = validatePath(rootDir, '.kb/agents/sessions/s1/plan.json', { blockInternalKbState: true });
    expect(blockedState.valid).toBe(false);

    const allowedReadState = validatePath(rootDir, '.kb/agents/sessions/s1/plan.json');
    expect(allowedReadState.valid).toBe(true);

    const validFile = validatePath(rootDir, 'src/index.ts', { blockInternalKbState: true });
    expect(validFile.valid).toBe(true);
  });

  // case: S-384.4
  it('strips platform internal secrets and injection vars in sanitizeToolEnv', () => {
    const env = sanitizeToolEnv({
      PATH: '/usr/bin',
      HOME: '/tmp',
      GATEWAY_INTERNAL_SECRET: 's1',
      CUSTOM_INTERNAL_SECRET: 's2',
      KB_STATE_DAEMON_SECRET: 's3',
      KB_HOST_CONTROL_TOKEN: 's4',
      KB_REGISTRY_SIGNING_KEY: 's5',
      GATEWAY_JWT_SECRET: 's6',
      KB_PLATFORM_SOCKET_TOKEN: 's7',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    });

    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/tmp');
    for (const key of [
      'GATEWAY_INTERNAL_SECRET',
      'CUSTOM_INTERNAL_SECRET',
      'KB_STATE_DAEMON_SECRET',
      'KB_HOST_CONTROL_TOKEN',
      'KB_REGISTRY_SIGNING_KEY',
      'GATEWAY_JWT_SECRET',
      'KB_PLATFORM_SOCKET_TOKEN',
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
    ]) {
      expect(env).not.toHaveProperty(key);
    }
  });
});
