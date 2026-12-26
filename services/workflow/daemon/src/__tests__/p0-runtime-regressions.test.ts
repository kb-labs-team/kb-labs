import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryDocumentDatabase,
  InMemoryCache,
  InMemoryEventBus,
  InMemoryStorage,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { PlatformContainer } from '@kb-labs/core-runtime';
import { createDefaultSecretProvider, WorkflowEngine } from '@kb-labs/workflow-engine';
import { JobBroker } from '../job-broker.js';
import { createServer } from '../server.js';

const PROJECT_ID = 'proj-p0-regressions';

describe('P0 runtime regressions (workflow-daemon)', () => {
  let workspaceRoot: string;
  let server: FastifyInstance;
  let engine: WorkflowEngine;
  let docs: ReturnType<typeof createInMemoryDocumentDatabase>;

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'local');
    vi.stubEnv('KB_SECURED_MODE', 'false');

    workspaceRoot = await mkdtemp(join(tmpdir(), 'kb-wf-p0-daemon-'));
    const workflowsDir = join(workspaceRoot, '.kb', 'workflows');
    await mkdir(workflowsDir, { recursive: true });
    await writeFile(
      join(workflowsDir, 'demo.yaml'),
      `name: Demo
version: "1.0.0"
on:
  manual: true
jobs:
  main:
    runsOn: local
    steps:
      - id: greet
        uses: builtin:shell
        with:
          command: echo hello
`,
      'utf8',
    );

    docs = createInMemoryDocumentDatabase();
    const logger = new NoOpLogger();
    engine = new WorkflowEngine({
      projectId: PROJECT_ID,
      cache: new InMemoryCache(),
      storage: new InMemoryStorage(),
      documentDatabase: docs,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      workspaceRoot,
    });

    const container = new PlatformContainer();
    const jobBroker = new JobBroker(engine, logger, container);

    server = await createServer({
      projectId: PROJECT_ID,
      workspaceRoot,
      documentDatabase: docs,
      engine,
      jobBroker,
      logger,
      waitEventSweepIntervalMs: 0,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await server.close();
    await engine.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  it('GET /api/v1/workflows/:id/ai-proposals returns 200 empty list on SQLite no such table error', async () => {
    const findSpy = vi
      .spyOn(docs, 'find')
      .mockRejectedValueOnce(new Error('no such table: doc_workflow_ai_proposals'));

    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/workflows/demo/ai-proposals',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, workflowId: 'demo', proposals: [] });
    expect(findSpy).toHaveBeenCalledTimes(1);
  });

  it('GET /api/v1/workflows/:id/ai-proposals does not swallow unrelated DB errors', async () => {
    vi.spyOn(docs, 'find').mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));

    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/workflows/demo/ai-proposals',
    });

    expect(res.statusCode).toBe(500);
  });
});
