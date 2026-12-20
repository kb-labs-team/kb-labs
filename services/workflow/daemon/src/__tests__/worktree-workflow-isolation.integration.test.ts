import { execFileSync } from 'node:child_process';
import {
  access,
  link,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IStorage } from '@kb-labs/core-platform';
import { InMemoryCache, InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import {
  createProjectRegistry,
  openProjectRegistryV2,
  provisionProjectRegistryV2,
  withFileLock,
  type ProjectRegistry,
} from '@kb-labs/core-project-registry';
import type { ProjectRegistryFile, ProjectStatus } from '@kb-labs/core-contracts';
import { PlatformContainer, type PlatformRuntime } from '@kb-labs/core-runtime';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import { mockLogger } from '@kb-labs/shared-testing';
import { WorktreeWorkspaceAdapter } from '@kb-labs/adapters-workspace-worktree';
import { EnvSecretProvider, WorkflowEngine, WorkflowService } from '@kb-labs/workflow-engine';
import { workflowRunRecordPath } from '@kb-labs/workflow-engine/project-run-storage';
import { CronDiscovery } from '../cron-discovery.js';
import { CronScheduler } from '../cron-scheduler.js';
import { JobBroker } from '../job-broker.js';
import { WorkflowHostService } from '../host/workflow-host-service.js';
import { createWorkflowWorker } from '../worker.js';
import { importLegacyWorkflowHistory } from '../legacy-history-importer.js';
import { inspectLegacyProjectStorageOrigin } from '../legacy-storage-origin.js';
import { createProjectWorkflowAdmission } from '../project-workflow-admission.js';
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js';

/** Real filesystem-backed IStorage so reopened engines read persisted project records from disk. */
class DiskStorage implements IStorage {
  constructor(private readonly root: string) {}

  async read(path: string): Promise<Buffer | null> {
    try {
      return await readFile(this.file(path));
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  async write(path: string, data: Buffer): Promise<void> {
    const target = this.file(path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }

  async delete(path: string): Promise<void> {
    await rm(this.file(path), { force: true });
  }

  async list(prefix: string): Promise<string[]> {
    const start = this.file(prefix);
    const files: string[] = [];
    const visit = async (directory: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isNotFound(error)) {
          return;
        }
        throw error;
      }
      for (const entry of entries) {
        const child = join(directory, entry.name);
        if (entry.isDirectory()) {
          await visit(child);
        } else if (entry.isFile()) {
          files.push(relative(this.root, child).split('\\').join('/'));
        }
      }
    };
    await visit(start);
    return files;
  }

  async exists(path: string): Promise<boolean> {
    try {
      await access(this.file(path));
      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  }

  private file(path: string): string {
    const target = resolve(this.root, path);
    if (target !== this.root && !target.startsWith(`${this.root}${sep}`)) {
      throw new Error(`Storage path escaped test root: ${path}`);
    }
    return target;
  }
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

function setV1RegistryStatus(registry: ProjectRegistry, projectId: string, status: ProjectStatus): Promise<void> {
  return withFileLock(`${registry.filePath}.lock`, async () => {
    const snapshot = JSON.parse(await readFile(registry.filePath, 'utf8')) as ProjectRegistryFile;
    const entry = snapshot.projects.find((item) => item.id === projectId);
    if (!entry) {
      throw new Error(`Missing project in registry fixture: ${projectId}`);
    }
    entry.status = status;
    await writeFile(registry.filePath, JSON.stringify(snapshot));
  });
}

function makeWorkflowSpec(name: string, stdoutLine: string) {
  return {
    name,
    version: '1.0.0',
    on: { manual: true as const },
    jobs: {
      main: {
        runsOn: 'local' as const,
        steps: [
          {
            id: 'print',
            name: 'Print line',
            uses: 'builtin:shell' as const,
            with: { run: `echo ${stdoutLine}` },
          },
        ],
      },
    },
  };
}

function makeWorkflowYaml(name: string, stdoutLine: string): string {
  return [
    `name: ${name}`,
    'version: 1.0.0',
    'on:',
    '  manual: true',
    'jobs:',
    '  main:',
    '    runsOn: local',
    '    steps:',
    '      - id: print',
    '        name: Print line',
    '        uses: builtin:shell',
    '        with:',
    `          run: echo ${stdoutLine}`,
    '',
  ].join('\n');
}

function makeLegacyRunJson(id: string) {
  return {
    id,
    tenantId: 'default',
    name: 'legacy',
    version: '1.0.0',
    status: 'success',
    eventSequence: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    queuedAt: '2026-01-01T00:00:00.000Z',
    trigger: { type: 'manual' },
    jobs: [],
  };
}

function makeRuntimeEvidence(
  platformRoot: string,
  projectRoot: string,
  options: {
    adapters?: PlatformRuntime['platformConfig']['adapters'];
    adapterOptions?: PlatformRuntime['platformConfig']['adapterOptions'];
    storageImplementation?: string;
  },
): Pick<PlatformRuntime, 'platformConfig' | 'startupReport' | 'roots'> {
  return {
    roots: { platformRoot, projectRoot, sameLocation: true },
    platformConfig: {
      adapters: options.adapters,
      adapterOptions: options.adapterOptions,
    },
    startupReport: {
      applicationId: 'workflow',
      kind: 'service',
      status: 'ready',
      durationMs: 1,
      configFound: true,
      sources: {
        roots: {
          platform: 'explicit',
          project: 'registry',
          projectStartDir: projectRoot,
        },
      },
      adapters: [
        {
          slot: 'storage',
          mode: 'real',
          implementation: options.storageImplementation ?? '@kb-labs/adapters-fs',
          recordedAt: new Date(0).toISOString(),
        },
      ],
    },
  };
}

function emptyCliApi(): IEntityRegistry {
  return { queryEntities: () => [] } as unknown as IEntityRegistry;
}

const tempRoots: string[] = [];

async function makeTempRoot(prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('worktree and workflow cross-project isolation (S-198)', () => {
  // case: S-198.4
  it('isolates scheduled cron runs, history, and logs between projects A and B across restart', async () => {
    const root = await makeTempRoot('kb-s198-4-');
    const projectA = join(root, 'project-a');
    const projectB = join(root, 'project-b');
    const storageRoot = join(root, 'storage');
    await Promise.all([
      mkdir(join(projectA, '.kb', 'workflows'), { recursive: true }),
      mkdir(join(projectA, '.kb', 'crons'), { recursive: true }),
      mkdir(join(projectB, '.kb', 'workflows'), { recursive: true }),
      mkdir(storageRoot, { recursive: true }),
    ]);

    const registry = createProjectRegistry({ root: join(root, 'home') });
    const { project: regA } = await registry.add(projectA);
    const { project: regB } = await registry.add(projectB);
    const storage = new DiskStorage(storageRoot);
    const events = new InMemoryEventBus();
    const secretProvider = new EnvSecretProvider();
    const loggerA = mockLogger();
    const loggerB = mockLogger();

    const platformA = new PlatformContainer();
    platformA.setAdapter('storage', storage);
    platformA.setAdapter('logger', loggerA);
    const platformB = new PlatformContainer();
    platformB.setAdapter('storage', storage);
    platformB.setAdapter('logger', loggerB);

    const wfServiceA = new WorkflowService({ cliApi: emptyCliApi(), platform: platformA, workspaceRoot: projectA });
    const wfServiceB = new WorkflowService({ cliApi: emptyCliApi(), platform: platformB, workspaceRoot: projectB });

    const specA = makeWorkflowSpec('project-a-nightly', 'alpha-scheduled-log');
    const specB = makeWorkflowSpec('project-b-manual', 'beta-only-log');
    const createdA = await wfServiceA.create(specA);
    await wfServiceB.create(specB);

    await writeFile(join(projectA, '.kb', 'workflows', `${createdA.id}.yml`), makeWorkflowYaml('project-a-nightly', 'alpha-scheduled-log'), 'utf8');
    await writeFile(
      join(projectA, '.kb', 'crons', 'alpha-cron.yml'),
      `schedule: "0 2 * * *"\nenabled: true\nworkflow: ${createdA.id}\n`,
      'utf8',
    );

    const engineA = new WorkflowEngine({
      projectId: regA.id,
      workspaceRoot: projectA,
      cache: new InMemoryCache(),
      storage,
      events,
      logger: loggerA,
      secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, regA.id, projectA),
    });
    const engineB = new WorkflowEngine({
      projectId: regB.id,
      workspaceRoot: projectB,
      cache: new InMemoryCache(),
      storage,
      events,
      logger: loggerB,
      secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, regB.id, projectB),
    });

    const schedulerA = new CronScheduler({
      workflowEngine: engineA,
      jobBroker: new JobBroker(engineA, loggerA, platformA),
      logger: loggerA,
    });
    const schedulerB = new CronScheduler({
      workflowEngine: engineB,
      jobBroker: new JobBroker(engineB, loggerB, platformB),
      logger: loggerB,
    });
    const discoveryA = new CronDiscovery({
      cliApi: emptyCliApi(),
      scheduler: schedulerA,
      logger: loggerA,
      workspaceRoot: projectA,
      workflowService: wfServiceA,
    });
    const discoveryB = new CronDiscovery({
      cliApi: emptyCliApi(),
      scheduler: schedulerB,
      logger: loggerB,
      workspaceRoot: projectB,
      workflowService: wfServiceB,
    });

    const foundA = await discoveryA.discoverAll();
    const foundB = await discoveryB.discoverAll();
    expect(foundA.users).toBe(1);
    expect(foundB.users).toBe(0);
    expect(schedulerA.getRegisteredJobs().map((j) => j.id)).toEqual(['alpha-cron']);
    expect(schedulerB.getRegisteredJobs()).toEqual([]);

    // Trigger A's scheduled cron and finish its step so logs exist in A's scoped history.
    await schedulerA.triggerNow('alpha-cron');
    const triggeredRunId = schedulerA.getJob('alpha-cron')?.lastRun?.id;
    expect(triggeredRunId).toBeTruthy();
    const runA = await engineA.getRun(triggeredRunId!);
    expect(runA).not.toBeNull();
    const jobA = runA!.jobs[0]!;
    const stepA = jobA.steps[0]!;
    await engineA.markJobStarted(runA!.id, jobA.id);
    await engineA.markStepStarted(runA!.id, jobA.id, stepA.id);
    await engineA.markStepCompleted(runA!.id, jobA.id, stepA.id, { stdout: 'alpha-scheduled-log\n', stderr: '' });
    await engineA.markJobCompleted(runA!.id, jobA.id);

    // Reopen fresh engines with empty caches against the same disk storage.
    const restartedA = new WorkflowEngine({
      projectId: regA.id,
      workspaceRoot: projectA,
      cache: new InMemoryCache(),
      storage,
      events: new InMemoryEventBus(),
      logger: loggerA,
      secretProvider,
    });
    const restartedB = new WorkflowEngine({
      projectId: regB.id,
      workspaceRoot: projectB,
      cache: new InMemoryCache(),
      storage,
      events: new InMemoryEventBus(),
      logger: loggerB,
      secretProvider,
    });
    const hostA = new WorkflowHostService({
      engine: restartedA,
      jobBroker: new JobBroker(restartedA, loggerA, platformA),
      logger: loggerA,
      cronScheduler: schedulerA,
    });
    const hostB = new WorkflowHostService({
      engine: restartedB,
      jobBroker: new JobBroker(restartedB, loggerB, platformB),
      logger: loggerB,
      cronScheduler: schedulerB,
    });

    await expect(hostA.listCron()).resolves.toMatchObject({
      crons: [{ id: 'alpha-cron', enabled: true, lastRun: { id: runA!.id, status: 'success' } }],
    });
    await expect(hostA.listRuns({ workflowId: createdA.id })).resolves.toMatchObject({
      total: 1,
      runs: [{ id: runA!.id, status: 'success' }],
    });
    await expect(hostA.getRunLogs(runA!.id)).resolves.toMatchObject([
      { message: 'alpha-scheduled-log', stream: 'stdout' },
    ]);

    await expect(hostB.listRuns({})).resolves.toMatchObject({ total: 0, runs: [] });
    await expect(hostB.getRun(runA!.id)).resolves.toBeNull();
    await expect(hostB.getRunLogs(runA!.id)).rejects.toThrow(/Run not found/);
    await expect(hostB.listCron()).resolves.toMatchObject({ crons: [] });
  });

  // case: S-198.8
  it('retains active, clean, dirty, and ignored worktrees through real worker restart and provisioning failure', async () => {
    const root = await makeTempRoot('kb-s198-8-');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    git('init', '-q');
    await writeFile(join(root, '.gitignore'), '*.local\n', 'utf8');
    git('add', '.gitignore');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'init');

    const createAdapter = () => new WorktreeWorkspaceAdapter({
      workspace: { projectRoot: root },
      toolDistPaths: [],
      initSubmodules: false,
      installDeps: false,
    });
    const live = createAdapter();
    const ids = ['active', 'clean', 'dirty', 'ignored'] as const;
    for (const workspaceId of ids) {
      await live.materialize({ workspaceId, sourceRef: 'HEAD' });
    }
    const dirtyDir = join(root, '.worktrees', 'dirty');
    const ignoredDir = join(root, '.worktrees', 'ignored');
    await writeFile(join(dirtyDir, '.gitignore'), '*.local\n*.scratch\n', 'utf8');
    await writeFile(join(dirtyDir, 'untracked.txt'), 'untracked-content', 'utf8');
    await writeFile(join(ignoredDir, 'notes.local'), 'ignored-content', 'utf8');

    // Trigger a provisioning failure while existing worktrees are present.
    await expect(
      createAdapter().materialize({
        workspaceId: 'failed-prov',
        sourceRef: 'HEAD',
        onProgress(event) {
          if (event.progress === 25) {
            throw new Error('simulated crash during provisioning');
          }
        },
      }),
    ).rejects.toThrow(/preserved for recovery/);

    // Restart the workflow worker with a fresh real WorktreeWorkspaceAdapter instance.
    const logger = mockLogger();
    const restartedAdapter = createAdapter();
    const engine = new WorkflowEngine({
      projectId: 'prj_0000000000000008',
      workspaceRoot: root,
      cache: new InMemoryCache(),
      storage: new DiskStorage(join(root, '.kb-storage')),
      events: new InMemoryEventBus(),
      logger,
      secretProvider: new EnvSecretProvider(),
    });
    await createWorkflowWorker({
      engine,
      secretProvider: new EnvSecretProvider(),
      cliApi: emptyCliApi(),
      logger,
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: <T = unknown>() => restartedAdapter as unknown as T,
      },
      workspaceRoot: root,
      projectRoot: root,
      projectId: 'prj_0000000000000008',
      concurrency: 1,
    });

    for (const workspaceId of [...ids, 'failed-prov']) {
      expect(logger.messages).toContainEqual(expect.objectContaining({
        level: 'warn',
        msg: 'Preserved workflow worktree for recovery',
        meta: expect.objectContaining({
          workspaceId,
          status: 'preserved',
          path: join(root, '.worktrees', workspaceId),
          reason: expect.any(String),
        }),
      }));
    }

    expect(await readFile(join(dirtyDir, '.gitignore'), 'utf8')).toBe('*.local\n*.scratch\n');
    expect(await readFile(join(dirtyDir, 'untracked.txt'), 'utf8')).toBe('untracked-content');
    expect(await readFile(join(ignoredDir, 'notes.local'), 'utf8')).toBe('ignored-content');
    expect(await readFile(join(root, '.worktrees', 'failed-prov', '.gitignore'), 'utf8')).toBe('*.local\n');
  });

  // case: S-198.10
  it('refuses ambiguous custom storage and skips malformed, mismatched, symlinked, hardlinked, and conflicting legacy records', async () => {
    const root = await makeTempRoot('kb-s198-10-');
    const kbHome = join(root, 'kb-home');
    const projectA = join(root, 'project-a');
    const projectB = join(root, 'project-b');
    await Promise.all([mkdir(kbHome), mkdir(projectA), mkdir(projectB)]);

    const priorKbHome = process.env.KB_HOME;
    process.env.KB_HOME = kbHome;
    try {
      const registry = createProjectRegistry({ root: join(root, 'home') });
      const { project: regA } = await registry.add(projectA);
      const { project: regB } = await registry.add(projectB);

      // Ambiguous custom storage baseDir and non-filesystem adapters are refused.
      const customBase = await inspectLegacyProjectStorageOrigin(
        makeRuntimeEvidence(root, projectA, {
          adapters: { storage: '@kb-labs/adapters-fs' },
          adapterOptions: { storage: { baseDir: join(root, 'custom-storage') } },
        }),
        regA.id,
      );
      expect(customBase).toEqual({ storageRoot: null, refusalReason: 'custom-storage-base-directory' });

      const nonFsAdapter = await inspectLegacyProjectStorageOrigin(
        makeRuntimeEvidence(root, projectA, {
          adapters: { storage: '@kb-labs/adapters-s3' },
          storageImplementation: '@kb-labs/adapters-s3',
        }),
        regA.id,
      );
      expect(nonFsAdapter).toEqual({ storageRoot: null, refusalReason: 'configured-adapter-not-filesystem' });

      // Legacy importer skips unsafe/invalid records without altering source bytes or Project B history.
      const storageRoot = join(root, 'legacy-storage');
      await mkdir(join(storageRoot, 'workflows'), { recursive: true });
      const malformedBytes = '{not-valid-json';
      const mismatchedBytes = JSON.stringify(makeLegacyRunJson('different-id'));
      const projectBRunBytes = JSON.stringify(makeLegacyRunJson('project-b-run'));
      const hardlinkBytes = JSON.stringify(makeLegacyRunJson('hardlink-run'));
      const conflictSourceBytes = JSON.stringify(makeLegacyRunJson('conflict-run'));

      const projectBRunPath = join(root, 'project-b-run.json');
      const hardlinkTargetPath = join(root, 'hardlink-target.json');
      await writeFile(join(storageRoot, 'workflows', 'malformed.json'), malformedBytes, 'utf8');
      await writeFile(join(storageRoot, 'workflows', 'mismatched.json'), mismatchedBytes, 'utf8');
      await writeFile(projectBRunPath, projectBRunBytes, 'utf8');
      await symlink(projectBRunPath, join(storageRoot, 'workflows', 'project-b-run.json'));
      await writeFile(hardlinkTargetPath, hardlinkBytes, 'utf8');
      await link(hardlinkTargetPath, join(storageRoot, 'workflows', 'hardlink-run.json'));
      await writeFile(join(storageRoot, 'workflows', 'conflict-run.json'), conflictSourceBytes, 'utf8');

      const conflictDest = join(storageRoot, ...workflowRunRecordPath(regA.id, 'conflict-run').split('/'));
      await mkdir(dirname(conflictDest), { recursive: true });
      await writeFile(conflictDest, 'existing-scoped-record', 'utf8');

      const result = await importLegacyWorkflowHistory(storageRoot, regA.id);
      expect(result).toMatchObject({
        status: 'conflict',
        imported: 0,
        skipped: 4,
        conflicts: 1,
      });

      // Source files and conflicting scoped history remain untouched.
      expect(await readFile(join(storageRoot, 'workflows', 'malformed.json'), 'utf8')).toBe(malformedBytes);
      expect(await readFile(join(storageRoot, 'workflows', 'mismatched.json'), 'utf8')).toBe(mismatchedBytes);
      expect(await readFile(projectBRunPath, 'utf8')).toBe(projectBRunBytes);
      expect(await readFile(hardlinkTargetPath, 'utf8')).toBe(hardlinkBytes);
      expect(await readFile(join(storageRoot, 'workflows', 'conflict-run.json'), 'utf8')).toBe(conflictSourceBytes);
      expect(await readFile(conflictDest, 'utf8')).toBe('existing-scoped-record');

      // None of the unsafe or foreign records were added to Project A or Project B.
      for (const id of ['malformed', 'mismatched', 'project-b-run', 'hardlink-run']) {
        await expect(
          readFile(join(storageRoot, ...workflowRunRecordPath(regA.id, id).split('/'))),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(
          readFile(join(storageRoot, ...workflowRunRecordPath(regB.id, id).split('/'))),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      }
    } finally {
      if (priorKbHome === undefined) { delete process.env.KB_HOME; }
      else { process.env.KB_HOME = priorKbHome; }
    }
  });

  // case: S-198.11, S-198.20
  it('keeps removed/re-registered project IDs stable, blocks old cron/dequeue, and reruns legacy runs under the active registration', async () => {
    const root = await makeTempRoot('kb-s198-11-');
    const projectA = join(root, 'project-a');
    const projectB = join(root, 'project-b');
    const storageRoot = join(root, 'storage');
    await Promise.all([mkdir(projectA), mkdir(projectB), mkdir(storageRoot)]);

    const registry = createProjectRegistry({
      root: join(root, 'home'),
      now: () => new Date('2026-12-01T12:00:00Z'),
    });
    const { project: firstA } = await registry.add(projectA);
    const stateDirA = registry.stateDir(firstA.id);
    const { project: regB } = await registry.add(projectB);

    const storage = new DiskStorage(storageRoot);
    const cache = new InMemoryCache();
    const events = new InMemoryEventBus();
    const secretProvider = new EnvSecretProvider();
    const loggerA = mockLogger();
    const loggerB = mockLogger();
    const platformA = new PlatformContainer();
    platformA.setAdapter('storage', storage);
    platformA.setAdapter('logger', loggerA);
    const wfServiceA = new WorkflowService({ cliApi: emptyCliApi(), platform: platformA, workspaceRoot: projectA });
    const spec = makeWorkflowSpec('reregister-wf', 'ok');
    const workflow = await wfServiceA.create(spec);

    // Pre-registration legacy run (no workflowRegistrationId).
    const legacyEngine = new WorkflowEngine({
      projectId: firstA.id,
      workspaceRoot: projectA,
      cache,
      storage,
      events,
      logger: loggerA,
      secretProvider,
    });
    const legacyRun = await legacyEngine.createRun({
      spec,
      trigger: { type: 'manual' },
      inputs: { env: 'legacy-input' },
      metadata: { workflowId: workflow.id },
    });

    const engineA = new WorkflowEngine({
      projectId: firstA.id,
      workspaceRoot: projectA,
      cache,
      storage,
      events,
      logger: loggerA,
      secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, firstA.id, projectA),
    });
    const engineB = new WorkflowEngine({
      projectId: regB.id,
      workspaceRoot: projectB,
      cache,
      storage,
      events,
      logger: loggerB,
      secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, regB.id, projectB),
    });
    const cronA = new CronScheduler({
      workflowEngine: engineA,
      jobBroker: new JobBroker(engineA, loggerA, platformA),
      logger: loggerA,
    });
    cronA.registerUserCron({ id: 'old-cron', enabled: true, schedule: '0 2 * * *', handler: 'builtin:shell' });
    const oldQueued = await engineA.createRun({
      spec,
      trigger: { type: 'manual' },
      inputs: { env: 'old-queued' },
      metadata: { workflowId: workflow.id },
    });
    const runB = await engineB.createRun({ spec, trigger: { type: 'manual' } });

    await registry.remove(firstA.id);
    const { project: secondA } = await registry.add(projectA);
    expect(secondA.id).toBe(firstA.id);
    expect(registry.stateDir(secondA.id)).toBe(stateDirA);
    expect(secondA.registrationId).not.toBe(firstA.registrationId);

    // Removed registration's warm cron cannot submit after re-registration.
    await cronA.triggerNow('old-cron');
    expect(loggerA.error).toHaveBeenCalledWith(
      'Failed to execute cron job',
      expect.objectContaining({ code: 'KB_PROJECT_UNKNOWN' }),
      expect.objectContaining({ cronJobId: 'old-cron', errorCode: 'KB_PROJECT_UNKNOWN' }),
    );
    await expect(engineA.nextJob()).resolves.toBeNull();

    // Fresh engine under the new registration reads old runs but never dequeues them.
    const currentA = new WorkflowEngine({
      projectId: secondA.id,
      workspaceRoot: projectA,
      cache: new InMemoryCache(),
      storage,
      events: new InMemoryEventBus(),
      logger: loggerA,
      secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, secondA.id, projectA),
    });
    await expect(currentA.nextJob()).resolves.toBeNull();
    expect(await currentA.getRun(oldQueued.id)).toMatchObject({ status: 'queued', inputs: { env: 'old-queued' } });
    expect(await currentA.getRun(legacyRun.id)).toMatchObject({ status: 'queued', inputs: { env: 'legacy-input' } });

    const hostA = new WorkflowHostService({
      engine: currentA,
      jobBroker: new JobBroker(currentA, loggerA, platformA),
      logger: loggerA,
      workflowService: wfServiceA,
    });
    const rerun = await hostA.rerunWorkflow(legacyRun.id, {});
    expect(rerun.runId).not.toBe(legacyRun.id);
    expect(await currentA.getRun(rerun.runId)).toMatchObject({
      status: 'queued',
      inputs: { env: 'legacy-input' },
      metadata: { workflowRegistrationId: secondA.registrationId },
    });
    expect(await currentA.nextJob()).toMatchObject({ runId: rerun.runId });
    expect(await currentA.getRun(legacyRun.id)).toMatchObject({ status: 'queued' });
    expect(await currentA.getRun(oldQueued.id)).toMatchObject({ status: 'queued' });
    expect(await engineB.getRun(runB.id)).toMatchObject({ status: 'queued' });
    expect(await engineB.nextJob()).toMatchObject({ runId: runB.id });
  });

  // case: S-198.12
  it('blocks new cron/workflow admissions while disabled, keeps history and Project B intact, then resumes after enable', async () => {
    const root = await makeTempRoot('kb-s198-12-');
    const projectA = join(root, 'project-a');
    const projectB = join(root, 'project-b');
    const storageRoot = join(root, 'storage');
    await Promise.all([mkdir(projectA), mkdir(projectB), mkdir(storageRoot)]);

    const registry = createProjectRegistry({ root: join(root, 'home') });
    const { project: regA } = await registry.add(projectA);
    const { project: regB } = await registry.add(projectB);
    const storage = new DiskStorage(storageRoot);
    const secretProvider = new EnvSecretProvider();
    const loggerA = mockLogger();
    const loggerB = mockLogger();
    const platformA = new PlatformContainer();
    platformA.setAdapter('storage', storage);
    platformA.setAdapter('logger', loggerA);

    const engineA = new WorkflowEngine({
      projectId: regA.id,
      workspaceRoot: projectA,
      cache: new InMemoryCache(),
      storage,
      events: new InMemoryEventBus(),
      logger: loggerA,
      secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, regA.id, projectA),
    });
    const engineB = new WorkflowEngine({
      projectId: regB.id,
      workspaceRoot: projectB,
      cache: new InMemoryCache(),
      storage,
      events: new InMemoryEventBus(),
      logger: loggerB,
      secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, regB.id, projectB),
    });
    const cronA = new CronScheduler({
      workflowEngine: engineA,
      jobBroker: new JobBroker(engineA, loggerA, platformA),
      logger: loggerA,
    });
    cronA.registerUserCron({ id: 'nightly-a', enabled: true, schedule: '0 2 * * *', handler: 'builtin:shell' });

    const spec = makeWorkflowSpec('disable-wf', 'ok');
    const queuedA = await engineA.createRun({ spec, trigger: { type: 'manual' } });

    await setV1RegistryStatus(registry, regA.id, 'disabled');
    await cronA.triggerNow('nightly-a');
    expect(loggerA.error).toHaveBeenCalledWith(
      'Failed to execute cron job',
      expect.objectContaining({ code: 'KB_PROJECT_UNKNOWN' }),
      expect.objectContaining({ cronJobId: 'nightly-a', errorCode: 'KB_PROJECT_UNKNOWN' }),
    );
    await expect(engineA.createRun({ spec, trigger: { type: 'manual' } })).rejects.toMatchObject({ code: 'KB_PROJECT_UNKNOWN' });
    await expect(engineA.nextJob()).rejects.toMatchObject({ code: 'KB_PROJECT_UNKNOWN' });
    expect(await engineA.getRun(queuedA.id)).toMatchObject({ status: 'queued' });

    // Project B remains completely unaffected while A is disabled.
    const runB = await engineB.createRun({ spec, trigger: { type: 'manual' } });
    expect(await engineB.nextJob()).toMatchObject({ runId: runB.id });

    // Re-enable A: existing work for the same registration resumes.
    await setV1RegistryStatus(registry, regA.id, 'active');
    expect(await engineA.nextJob()).toMatchObject({ runId: queuedA.id });
    expect(await engineA.getStateStore().getAllRunIds()).toEqual([queuedA.id]);
  });

  // case: S-198.17, S-198.18
  it('provisions a fresh v2 registry that rejects v1 writes and invalidates deferred admission bindings', async () => {
    const parent = await makeTempRoot('kb-s198-17-18-');
    const project = join(parent, 'project');
    await mkdir(project);

    const target = await provisionProjectRegistryV2(parent);
    const v2 = openProjectRegistryV2(target);
    const first = await v2.add(project);
    const before = await readFile(join(target, 'projects.json'), 'utf8');

    // Legacy v1 writer cannot overwrite a v2 registry.
    await expect(createProjectRegistry({ root: target }).add(project))
      .rejects.toMatchObject({ code: 'KB_PROJECT_REGISTRY_SCHEMA_UNSUPPORTED' });
    expect(await readFile(join(target, 'projects.json'), 'utf8')).toBe(before);

    // Deferred admission binding is invalidated across disable+enable and remove+re-add.
    const initialBinding = {
      projectId: first.id,
      registrationId: first.registrationId,
      admissionEpoch: first.admissionEpoch,
    };
    await expect(v2.withActiveRegistration(initialBinding, () => 'ok')).resolves.toBe('ok');
    await v2.disable(first.id);
    await expect(v2.withActiveRegistration(initialBinding, () => 'should-fail')).rejects.toThrow();
    await v2.enable(first.id);
    await expect(v2.withActiveRegistration(initialBinding, () => 'should-fail')).rejects.toThrow();

    const reEnabled = await v2.getById(first.id);
    expect(reEnabled.registrationId).toBe(first.registrationId);
    const refreshedBinding = {
      projectId: reEnabled.id,
      registrationId: reEnabled.registrationId,
      admissionEpoch: reEnabled.admissionEpoch,
    };
    await expect(v2.withActiveRegistration(refreshedBinding, () => 'admitted')).resolves.toBe('admitted');

    await v2.remove(first.id);
    const reAdded = await v2.add(project);
    expect(reAdded.id).toBe(first.id);
    expect(reAdded.registrationId).not.toBe(first.registrationId);
    await expect(v2.withActiveRegistration(refreshedBinding, () => 'should-fail')).rejects.toThrow();
  });

  // case: S-198.21
  it('fails closed with KB_PROJECT_RUNTIME_IDENTITY_MISMATCH when Project A path is symlinked to Project B', async () => {
    const root = await makeTempRoot('kb-s198-21-');
    const projectA = join(root, 'a');
    const projectB = join(root, 'b');
    const storageRoot = join(root, 'storage');
    await Promise.all([mkdir(projectA), mkdir(projectB), mkdir(storageRoot)]);

    const registry = createProjectRegistry({ root: join(root, 'home') });
    const storage = new DiskStorage(storageRoot);
    const secretProvider = new EnvSecretProvider();

    const setup = async (workspaceRoot: string) => {
      const { project } = await registry.add(workspaceRoot);
      const logger = mockLogger();
      const engine = new WorkflowEngine({
        projectId: project.id,
        workspaceRoot,
        cache: new InMemoryCache(),
        storage,
        events: new InMemoryEventBus(),
        logger,
        secretProvider,
        projectAdmission: await createProjectWorkflowAdmission(registry, project.id, workspaceRoot),
      });
      const cron = new CronScheduler({
        workflowEngine: engine,
        jobBroker: new JobBroker(engine, logger, new PlatformContainer()),
        logger,
      });
      cron.registerUserCron({ id: 'nightly', enabled: true, schedule: '0 2 * * *', handler: 'builtin:shell' });
      return { engine, cron, logger };
    };

    const a = await setup(projectA);
    const b = await setup(projectB);

    await rename(projectA, join(root, 'a-moved'));
    await symlink(projectB, projectA, 'dir');

    await a.cron.triggerNow('nightly');
    expect(a.logger.error).toHaveBeenCalledWith(
      'Failed to execute cron job',
      expect.objectContaining({ code: 'KB_PROJECT_RUNTIME_IDENTITY_MISMATCH' }),
      { cronJobId: 'nightly', errorCode: 'KB_PROJECT_RUNTIME_IDENTITY_MISMATCH' },
    );
    expect(await a.engine.getStateStore().getAllRunIds()).toEqual([]);
    expect(await b.engine.getStateStore().getAllRunIds()).toEqual([]);

    await b.cron.triggerNow('nightly');
    expect(await b.engine.getStateStore().getAllRunIds()).toEqual([b.cron.getJob('nightly')?.lastRun?.id]);
  });
});
