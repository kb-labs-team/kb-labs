import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityHost, bindPluginActivity, issueActivityScope } from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase, InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';

const llmControl = vi.hoisted(() => ({
  calls: [] as Array<{ resolve: (value: unknown) => void }>,
  activity: undefined as ReturnType<typeof bindPluginActivity> | undefined,
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLLM: () => ({
      getProtocolCapabilities: () => ({ reasoningEfforts: ['low', 'medium', 'high'] }),
      chatWithTools: () => new Promise((resolve) => {
        llmControl.calls.push({ resolve });
      }),
      complete: async () => ({
        content: '{"risk":"low","verdict":"allow","rationale":"Supported"}',
        usage: { promptTokens: 1, completionTokens: 1 },
      }),
    }),
    useActivity: () => llmControl.activity,
    useAnalytics: () => undefined,
    useCache: () => undefined,
    useConfig: async () => undefined,
    useLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
  };
});

import runHandler from '../../src/rest/handlers/run-handler.js';
import approveHandler from '../../src/rest/handlers/approve-handler.js';
import getSessionHandler from '../../src/rest/handlers/get-session-handler.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { SnapshotStorage } from '../../src/history/snapshot-storage.js';
import type { FileChange } from '../../src/history/types.js';
import type { RunRequest } from '../../src/contracts/index.js';
import type { SessionBroadcastPayload } from '../../src/rest/run-manager.js';
import { sessionScope, sessionTransport } from '../../src/rest/session-transport.js';

const tempDirs: string[] = [];

function createProjectDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeContext(cwd: string, projectId: string, bus: InMemoryEventBus): PluginContextV3 {
  return {
    cwd,
    projectId,
    platform: {
      eventBus: bus,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    },
  } as unknown as PluginContextV3;
}

function reportResponse(answer: string) {
  return {
    content: '',
    usage: { promptTokens: 1, completionTokens: 1 },
    toolCalls: [{ id: 'tool-report', name: 'report', input: { answer } }],
  };
}

function seedActivity(projectId: string): void {
  const docs = new InMemoryDocumentDatabase();
  llmControl.activity = bindPluginActivity(
    new ActivityHost(docs),
    issueActivityScope({
      tenantId: 'tenant-1',
      projectId,
      pluginId: 'agents',
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    }),
  );
}

afterEach(() => {
  llmControl.calls.length = 0;
  llmControl.activity = undefined;
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Agents project session isolation and default orchestrator', () => {
  // case: S-337.5
  it('defaults a new Agents task to the orchestrator agent and stores the session only in project A', async () => {
    const dirA = createProjectDir('kb-agent-proj-a-');
    const dirB = createProjectDir('kb-agent-proj-b-');
    const bus = new InMemoryEventBus();
    const ctxA = makeContext(dirA, 'project-a', bus);
    const ctxB = makeContext(dirB, 'project-b', bus);
    seedActivity('project-a');

    const started = await runHandler.execute(
      ctxA,
      { body: { task: 'Summarize repository structure' } } as RestInput<RunRequest>,
    );

    const eventsA: SessionBroadcastPayload[] = [];
    const unsubscribe = sessionTransport(bus).subscribe(
      sessionScope(ctxA),
      started.sessionId,
      'conn-a',
      (payload) => { eventsA.push(payload); },
    );

    try {
      await vi.waitFor(() => expect(llmControl.calls).toHaveLength(1));
      llmControl.calls[0]!.resolve(reportResponse('Summary complete'));
      await vi.waitFor(() => expect(eventsA.some((event) => event.kind === 'run:completed')).toBe(true));

      const storeA = new SessionManager(dirA);
      const storeB = new SessionManager(dirB);
      const sessionA = await storeA.loadSession(started.sessionId);
      expect(sessionA).not.toBeNull();
      expect(sessionA?.agentId).toBe('orchestrator');
      expect(await storeB.loadSession(started.sessionId)).toBeNull();

      const infoA = await getSessionHandler.execute(
        ctxA,
        { params: { sessionId: started.sessionId } } as RestInput<{ sessionId?: string }>,
      );
      expect(infoA.session.id).toBe(started.sessionId);
      expect(infoA.session.agentId).toBe('orchestrator');

      await expect(
        getSessionHandler.execute(
          ctxB,
          { params: { sessionId: started.sessionId } } as RestInput<{ sessionId?: string }>,
        ),
      ).rejects.toThrow();
    } finally {
      unsubscribe();
    }
  });

  // case: S-337.6
  it('keeps an in-flight approval and late run events bound to project A after switching to project B', async () => {
    const dirA = createProjectDir('kb-agent-switch-a-');
    const dirB = createProjectDir('kb-agent-switch-b-');
    const bus = new InMemoryEventBus();
    const ctxA = makeContext(dirA, 'project-a', bus);
    const ctxB = makeContext(dirB, 'project-b', bus);
    seedActivity('project-a');

    // Create a distinct existing session in project B.
    const storeB = new SessionManager(dirB);
    const sessionB = await storeB.createSession({
      mode: 'execute',
      task: 'Project B task',
      agentId: 'orchestrator',
    });

    // Start a live run in project A that stays pending while we simulate switching to B.
    const startedA = await runHandler.execute(
      ctxA,
      { body: { task: 'Project A live task' } } as RestInput<RunRequest>,
    );
    await vi.waitFor(() => expect(llmControl.calls).toHaveLength(1));

    const storageA = new SnapshotStorage(dirA);
    const changeA: FileChange = {
      id: 'chg-a-1',
      sessionId: startedA.sessionId,
      agentId: 'orchestrator',
      runId: startedA.runId,
      filePath: 'src/index.ts',
      operation: 'write',
      timestamp: new Date().toISOString(),
      after: { content: 'export const a = 1;\n', hash: 'hash-a-1', size: 20 },
    };
    await storageA.saveSnapshot(startedA.sessionId, changeA);

    const eventsA: SessionBroadcastPayload[] = [];
    const eventsB: SessionBroadcastPayload[] = [];
    const transport = sessionTransport(bus);
    const unsubA = transport.subscribe(sessionScope(ctxA), startedA.sessionId, 'conn-a', (payload) => {
      eventsA.push(payload);
    });
    const unsubB = transport.subscribe(sessionScope(ctxB), sessionB.id, 'conn-b', (payload) => {
      eventsB.push(payload);
    });

    try {
      // Simulate closing A's socket on Studio project switch while A's approval and run finish.
      const approvalPromise = approveHandler.execute(
        ctxA,
        {
          params: { sessionId: startedA.sessionId },
          body: { runId: startedA.runId, changeIds: [changeA.id] },
        } as RestInput<{ runId?: string; changeIds?: string[] }>,
      );
      await transport.disconnect(sessionScope(ctxA), startedA.sessionId, 'conn-a');
      const approvalResult = await approvalPromise;
      expect(approvalResult.approved).toBe(1);
      expect(approvalResult.changeIds).toEqual([changeA.id]);

      const countBeforeCompletion = eventsA.length;
      llmControl.calls[0]!.resolve(reportResponse('Late completion from A'));
      await vi.waitFor(async () => {
        const events = await new SessionManager(dirA).getSessionEvents(startedA.sessionId);
        expect(events.some((event) => event.type === 'agent:end')).toBe(true);
      });

      // Wait briefly to confirm no late A events leak to disconnected A or to B.
      await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
      expect(eventsA).toHaveLength(countBeforeCompletion);
      expect(eventsB).toEqual([]);

      // Approval remains bound strictly to project A; B displays only its own session state.
      const snapshotsA = await storageA.listSnapshots(startedA.sessionId);
      expect(snapshotsA).toHaveLength(1);
      expect(snapshotsA[0]?.approved).toBe(true);

      const snapshotsB = await new SnapshotStorage(dirB).listSnapshots(sessionB.id);
      expect(snapshotsB).toEqual([]);

      const infoB = await getSessionHandler.execute(
        ctxB,
        { params: { sessionId: sessionB.id } } as RestInput<{ sessionId?: string }>,
      );
      expect(infoB.session.id).toBe(sessionB.id);
      expect(infoB.session.task).toBe('Project B task');
    } finally {
      unsubA();
      unsubB();
    }
  });
});
