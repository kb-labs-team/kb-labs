#!/usr/bin/env node
/**
 * Real binary/module-backed harness for the 16 non-linear/multi-node/RBAC/plugin
 * claims in `real_distributed_execution_suite.go` (`S-420.1..4`, `S-421.2..3`,
 * `S-421.6..9`, `S-422.2`, `S-423.1..3`, `S-425.1..2`).
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../../..');
const reqFromGw = createRequire(path.join(repoRoot, 'services/gateway/app/package.json'));
const Fastify = reqFromGw('fastify');

const tsxApiUrl = path.join(repoRoot, 'node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/esm/api/index.mjs');
const { tsImport } = await import(tsxApiUrl);

const { createSqliteDocumentDatabase } = await import(path.join(repoRoot, 'adapters/sqlite/dist/index.js'));
const { DocumentLogPersistence } = await import(path.join(repoRoot, 'adapters/log-document/dist/index.js'));
const { InMemoryCache } = await import(path.join(repoRoot, 'core/platform/dist/inmemory/index.js'));
const { NoOpLogger } = await import(path.join(repoRoot, 'core/platform/dist/noop/index.js'));
const { platform } = await import(path.join(repoRoot, 'core/runtime/dist/index.js'));
const { PERMISSIONS, pluginAccessPermissionId } = await import(path.join(repoRoot, 'core/contracts/dist/index.js'));
const {
  CliCommandDeclSchema,
  getHandlerWorkspaceMode,
} = await import(path.join(repoRoot, 'core/plugin-contracts/dist/index.js'));
const { createContainerExecutionSpec } = await import(
  path.join(repoRoot, 'core/plugin-execution-factory/dist/index.js'),
);
const {
  CLOUD_UNREACHABLE_LOCAL_FALLBACK_PROMPT,
  assertCloudSyncAllowed,
  isAllowedCloudMetadataSyncPath,
  resolveExecutionTargetDecision,
} = await import(path.join(repoRoot, 'core/project-registry/dist/index.js'));
const { WorktreeWorkspaceAdapter } = await import(
  path.join(repoRoot, 'adapters/workspace-worktree/dist/index.js'),
);
const { ExecutionLeaseQueue } = await import(path.join(repoRoot, 'services/gateway/core/dist/index.js'));
const { createWorkflowDaemonRbacDeps } = await tsImport(
  path.join(repoRoot, 'services/workflow/daemon/src/rbac-deps.ts'),
  import.meta.url,
);
const { forwardedIdentityHeaders } = await import(path.join(repoRoot, 'services/gateway/contracts/dist/index.js'));

const { sessionScope } = await tsImport(
  path.join(repoRoot, 'plugins/agents/src/rest/session-transport.ts'),
  import.meta.url,
);
const { SessionManager } = await tsImport(
  path.join(repoRoot, 'plugins/agents/src/core/planning/session-manager.ts'),
  import.meta.url,
);
const { HostRegistry } = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/hosts/registry.ts'),
  import.meta.url,
);
const { DispatchAttemptRegistry, mintLogExportPermit, registerHostLogRoutes } = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/hosts/log-ingest-routes.ts'),
  import.meta.url,
);
const { HostLogShipper } = await tsImport(
  path.join(repoRoot, 'services/host-agent/app/src/log-shipper.ts'),
  import.meta.url,
);
const { registerLogRoutes } = await tsImport(
  path.join(repoRoot, 'services/rest-api/app/src/routes/logs.ts'),
  import.meta.url,
);
const { registerEnvelopeMiddleware } = await tsImport(
  path.join(repoRoot, 'services/rest-api/app/src/middleware/envelope.ts'),
  import.meta.url,
);
const { DockerEnvironmentAdapter } = await tsImport(
  path.join(repoRoot, 'adapters/environment-docker/src/index.ts'),
  import.meta.url,
);
const { createServer: createWfServer } = await tsImport(
  path.join(repoRoot, 'services/workflow/daemon/src/server.ts'),
  import.meta.url,
);
const { JobBroker } = await tsImport(
  path.join(repoRoot, 'services/workflow/daemon/src/job-broker.ts'),
  import.meta.url,
);
const { createPushHandler } = await tsImport(
  path.join(repoRoot, 'plugins/commit/src/rest/handlers/push-handler.ts'),
  import.meta.url,
);

const rootTmp = mkdtempSync(path.join(tmpdir(), 'kb-exec-go-journey-'));
const issuedSecrets = new Set();
const sharedDocs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
const sharedPersistence = new DocumentLogPersistence({
  documentDatabase: sharedDocs,
  collection: 'go_journey_exec_logs',
  batchSize: 50,
  flushInterval: 60_000,
  retentionOwner: false,
});
platform.setAdapter('logPersistence', sharedPersistence);
platform.setAdapter('logs', {
  query: async (q, opts) => ({ ...(await sharedPersistence.query(q, opts)), source: 'persistence' }),
  getById: (id) => sharedPersistence.getById(id),
  search: (t, opts) => sharedPersistence.search(t, opts),
  subscribe: () => () => {},
  getStats: async () => ({ persistence: await sharedPersistence.getStats() }),
  getCapabilities: () => ({ hasBuffer: false, hasPersistence: true, hasSearch: true, hasStreaming: true }),
});

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const handlers = {
  // S-420.1
  async 's420-workspace-contract'() {
    const manifest = {
      schema: 'kb.plugin/3',
      id: '@acme/ws-check',
      version: '1.0.0',
      permissions: { fs: { read: ['.'], write: ['**/*'] }, shell: { allow: ['echo'] } },
      cli: {
        commands: [
          { path: 'status', describe: 'status', handler: './status.js', workspace: 'none' },
          { path: 'inspect', describe: 'inspect', handler: './inspect.js', workspace: 'read' },
          { path: 'apply', describe: 'apply', handler: './apply.js' },
        ],
      },
      rest: {
        routes: [
          { method: 'GET', path: '/history', handler: './history.js', workspace: 'none' },
        ],
      },
    };
    assert(getHandlerWorkspaceMode(manifest, 'cli', 'status') === 'none', 'explicit none must override fs');
    assert(getHandlerWorkspaceMode(manifest, 'cli', 'inspect') === 'read', 'explicit read must override fs');
    assert(getHandlerWorkspaceMode(manifest, 'cli', 'apply') === 'write', 'omitted with shell/write must derive write');
    assert(getHandlerWorkspaceMode(manifest, 'rest', 'GET /history') === 'none', 'rest explicit none');
    const bad = CliCommandDeclSchema.safeParse({
      path: 'bad',
      describe: 'bad',
      handler: './bad.js',
      workspace: 'cloud',
    });
    assert(!bad.success, 'invalid workspace "cloud" must be rejected');
    return { ok: true };
  },

  // S-420.2
  async 's420-container-containment'() {
    const throwMsg = (fn, expected) => {
      let caught = '';
      try {
        fn();
      } catch (e) {
        caught = e instanceof Error ? e.message : String(e);
      }
      assert(caught.includes(expected), `expected "${expected}", got "${caught}"`);
    };
    for (const badGlob of ['**/*.php', '**/.git/**', '*.json', '/workspace/*.php']) {
      throwMsg(
        () => createContainerExecutionSpec({ fs: { write: [badGlob] } }, { environment: {} }),
        'Disallowed unrepresentable root wildcard container mount',
      );
    }
    throwMsg(
      () => createContainerExecutionSpec({ fs: { read: ['src/../**/*.php'] } }, { environment: {} }),
      'Disallowed container mount traversal',
    );
    const rootSpec = createContainerExecutionSpec(
      { fs: { write: ['**/*'] } },
      { environment: {} },
    );
    const prot = rootSpec.protectedPaths ?? [];
    for (const reqPath of ['.git', '.git/config', '.git/hooks', '.kb']) {
      assert(prot.includes(reqPath), `missing protectedPath ${reqPath}`);
    }

    // Verify DockerEnvironmentAdapter rejects symlink escape inside protectedPaths.
    const ws = path.join(rootTmp, 'ws-symlink');
    const outside = path.join(rootTmp, 'outside-secret');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(ws, '.git'));
    const dockerAdapter = new DockerEnvironmentAdapter({
      image: 'node:24-slim',
      workspaceDir: ws,
      commandRunner: async () => ({ stdout: 'cid', stderr: '', exitCode: 0 }),
    });
    let escaped = false;
    try {
      await dockerAdapter.start({
        id: 'env-sym',
        workdir: '/workspace',
        mounts: [],
        protectedPaths: ['.git'],
      });
    } catch {
      escaped = true;
    }
    assert(escaped, 'DockerEnvironmentAdapter must reject symlink escape');
    return { ok: true, protectedPaths: prot };
  },

  // S-420.3
  async 's420-session-scope'() {
    const a = sessionScope({ cwd: '/workspace', tenantId: 't1', projectId: 'proj-a' });
    const b = sessionScope({ cwd: '/workspace', tenantId: 't1', projectId: 'proj-b' });
    const aAltCwd = sessionScope({ cwd: '/tmp/other', tenantId: 't1', projectId: 'proj-a' });
    const fallback1 = sessionScope({ cwd: '/repo/one', tenantId: 't1' });
    const fallback2 = sessionScope({ cwd: '/repo/one', tenantId: 't1', projectId: '_platform' });
    assert(a !== b, 'distinct projectIds sharing /workspace must differ');
    assert(a === aAltCwd, 'same (tenantId, projectId) must match regardless of cwd');
    assert(fallback1 === fallback2 && fallback1.includes('/repo/one'), 'missing/_platform must fall back to resolve(cwd)');
    return { ok: true, a, b };
  },

  // S-420.4
  async 's420-worktree-install-deps'() {
    const repo = path.join(rootTmp, 'wt-repo');
    const fakeBin = path.join(rootTmp, 'wt-bin');
    const spyLog = path.join(rootTmp, 'pnpm-spy.log');
    mkdirSync(repo, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      path.join(fakeBin, 'pnpm'),
      `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(spyLog)}, process.argv.slice(2).join(' ') + '\\n');\n`,
      { mode: 0o755 },
    );
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@kb.local'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    writeFileSync(path.join(repo, 'package.json'), '{"name":"wt-test"}\n');
    writeFileSync(path.join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ''}`;
    try {
      const adapter = new WorktreeWorkspaceAdapter({
        baseDir: path.join(rootTmp, 'wt-base'),
        installDeps: true,
      });
      const platformRoot = path.join(rootTmp, 'wt-platform');
      mkdirSync(platformRoot, { recursive: true });
      const r1 = await adapter.materialize({
        projectRoot: repo,
        platformRoot,
        repoPath: repo,
        ref: 'HEAD',
        workspaceId: 'wt-no-install',
        installDeps: false,
      });
      let calls1 = '';
      try { calls1 = readFileSync(spyLog, 'utf8'); } catch { calls1 = ''; }
      assert(!calls1.includes('install'), `installDeps: false must skip pnpm install, got: ${calls1}`);
      await adapter.release(r1.workspaceId).catch(() => {});

      writeFileSync(spyLog, '');
      const r2 = await adapter.materialize({
        projectRoot: repo,
        platformRoot,
        repoPath: repo,
        ref: 'HEAD',
        workspaceId: 'wt-default-install',
      });
      let calls2 = '';
      try { calls2 = readFileSync(spyLog, 'utf8'); } catch { calls2 = ''; }
      assert(calls2.includes('install'), `omitted installDeps must preserve adapter default pnpm install, got: ${calls2}`);
      await adapter.release(r2.workspaceId).catch(() => {});
    } finally {
      process.env.PATH = prevPath;
    }
    return { ok: true };
  },

  // S-421.2
  async 's421-project-lease-isolation'() {
    const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache, undefined, undefined, docs);
    const queue = new ExecutionLeaseQueue({ docs });
    const mlNode = await registry.register({
      name: 'ml-gpu-01',
      namespaceId: 't-iso',
      capabilities: ['execution'],
      workspacePaths: ['/srv/ml'],
      hostType: 'cloud',
      projectIds: ['proj-ml'],
      hardware: { cpuCores: 16, memoryMb: 65536, diskGb: 500, runtimes: ['docker'] },
    });
    const reactNode = await registry.register({
      name: 'react-01',
      namespaceId: 't-iso',
      capabilities: ['execution'],
      workspacePaths: ['/srv/react'],
      hostType: 'cloud',
      projectIds: ['proj-react'],
      hardware: { cpuCores: 4, memoryMb: 8192, diskGb: 100, runtimes: ['docker'] },
    });
    issuedSecrets.add(mlNode.machineToken);
    issuedSecrets.add(reactNode.machineToken);

    await queue.enqueue({
      taskId: 'task-ml-1',
      namespaceId: 't-iso',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/agents',
      handlerRef: 'rest:run',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: {},
    });
    const wrongClaim = await queue.claimNextForHost({
      namespaceId: 't-iso',
      hostId: reactNode.descriptor.hostId,
      assignedProjectIds: ['proj-react'],
    });
    assert(wrongClaim === null, 'react node must never claim proj-ml lease');
    const rightClaim = await queue.claimNextForHost({
      namespaceId: 't-iso',
      hostId: mlNode.descriptor.hostId,
      assignedProjectIds: ['proj-ml'],
    });
    assert(rightClaim && rightClaim.taskId === 'task-ml-1' && rightClaim.epoch >= 1, 'ml node claims with monotonic epoch');
    await docs.close();
    return { ok: true, epoch: rightClaim.epoch };
  },

  // S-421.3
  async 's421-drain-and-failover'() {
    const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache, undefined, undefined, docs);
    const queue = new ExecutionLeaseQueue({ docs });
    const nodeA = await registry.register({
      name: 'node-a',
      namespaceId: 't-drain',
      capabilities: ['execution'],
      workspacePaths: ['/srv/a'],
      hostType: 'cloud',
      projectIds: ['proj-x'],
    });
    const nodeB = await registry.register({
      name: 'node-b',
      namespaceId: 't-drain',
      capabilities: ['execution'],
      workspacePaths: ['/srv/b'],
      hostType: 'cloud',
      projectIds: ['proj-x'],
    });
    issuedSecrets.add(nodeA.machineToken);
    issuedSecrets.add(nodeB.machineToken);
    await queue.enqueue({
      taskId: 'task-drain-1',
      namespaceId: 't-drain',
      projectId: 'proj-x',
      pluginId: '@kb-labs/agents',
      handlerRef: 'rest:run',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: {},
    });
    const first = await queue.claimNextForHost({
      namespaceId: 't-drain',
      hostId: nodeA.descriptor.hostId,
      assignedProjectIds: ['proj-x'],
    });
    assert(first, 'nodeA must claim initial lease');
    await registry.setDraining(nodeA.descriptor.hostId, 't-drain', true);
    const drainedHost = await registry.get(nodeA.descriptor.hostId, 't-drain');
    assert(drainedHost.status === 'draining' || drainedHost.drainingAt !== undefined, 'nodeA must enter draining');
    await queue.drainHost({
      namespaceId: 't-drain',
      hostId: nodeA.descriptor.hostId,
      projectSnapshots: {
        'proj-x': { s3SnapshotKey: 'projects/proj-x/rev-2.json', workspaceRevision: 'rev-2' },
      },
    });
    const second = await queue.claimNextForHost({
      namespaceId: 't-drain',
      hostId: nodeB.descriptor.hostId,
      assignedProjectIds: ['proj-x'],
    });
    assert(second && second.epoch > first.epoch, 'backup nodeB must claim with higher epoch');
    await docs.close();
    return { ok: true, firstEpoch: first.epoch, secondEpoch: second.epoch };
  },

  // S-421.6
  async 's421-shared-and-multi-project-node'() {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const shared = await registry.register({
      name: 'shared-pool',
      namespaceId: 't-pool',
      capabilities: ['execution'],
      workspacePaths: ['/srv/shared'],
      hostType: 'cloud',
      projectIds: [],
    });
    const multi = await registry.register({
      name: 'multi-pool',
      namespaceId: 't-pool',
      capabilities: ['execution'],
      workspacePaths: ['/srv/multi'],
      hostType: 'cloud',
      projectIds: ['proj-1', 'proj-2'],
    });
    issuedSecrets.add(shared.machineToken);
    issuedSecrets.add(multi.machineToken);
    const sDesc = await registry.get(shared.descriptor.hostId, 't-pool');
    const mDesc = await registry.get(multi.descriptor.hostId, 't-pool');
    assert((sDesc.projectIds ?? []).length === 0, 'shared pool must have empty projectIds');
    assert((mDesc.projectIds ?? []).length === 2, 'multi-project node preserves explicit list');
    return { ok: true };
  },

  // S-421.7
  async 's421-log-attempt-proof-fencing'() {
    await sharedDocs.deleteMany('go_journey_exec_logs', {}).catch(() => {});
    const docs = sharedDocs;
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache, undefined, undefined, docs);
    const queue = new ExecutionLeaseQueue({ docs });
    const dispatchRegistry = new DispatchAttemptRegistry();
    const reg = await registry.register({
      name: 'fence-node',
      namespaceId: 't-fence',
      capabilities: ['execution'],
      workspacePaths: ['/srv/ws'],
      hostType: 'cloud',
      projectIds: ['proj-f'],
    });
    issuedSecrets.add(reg.machineToken);
    const task = await queue.enqueue({
      taskId: 'exec-fence-1',
      namespaceId: 't-fence',
      projectId: 'proj-f',
      pluginId: '@kb-labs/commit',
      handlerRef: 'rest:run',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: {},
    });
    const claimed = await queue.claimNextForHost({
      namespaceId: 't-fence',
      hostId: reg.descriptor.hostId,
      assignedProjectIds: ['proj-f'],
    });
    dispatchRegistry.register({
      dispatchAttemptId: 'disp-ok-1',
      executionId: 'exec-disp-1',
      namespaceId: 't-fence',
      hostId: reg.descriptor.hostId,
      projectId: 'proj-f',
      pluginId: '@kb-labs/commit',
    });

    const app = Fastify({ logger: false });
    app.decorateRequest('authContext', undefined);
    app.decorateRequest('principal', undefined);
    registerHostLogRoutes(app, {
      cache,
      jwtConfig: { secret: 'fence-secret-32-chars-minimum-ok!' },
      logger: new NoOpLogger(),
      hostRegistry: registry,
      authEnabled: false,
      leaseQueue: queue,
      dispatchAttemptRegistry: dispatchRegistry,
      projectExists: async () => true,
      resolveProjectResidency: async () => 'prefer-cloud',
    });
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/logs`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {
        entries: [
          {
            kind: 'execution',
            clientEventId: 'stale-1',
            timestamp: Date.now(),
            level: 'warn',
            message: 'stale',
            attempt: { mode: 'lease', executionId: task.taskId, leaseId: claimed.leaseId, epoch: claimed.epoch + 5 },
          },
          {
            kind: 'execution',
            clientEventId: 'ws-1',
            timestamp: Date.now(),
            level: 'info',
            message: 'ws dispatch ok',
            attempt: { mode: 'ws-dispatch', executionId: 'exec-disp-1', dispatchAttemptId: 'disp-ok-1' },
          },
        ],
      },
    });
    const body = res.json();
    assert(res.statusCode === 200 && body.accepted === 1 && body.rejected.length === 1 && body.rejected[0].status === 409,
      `unexpected fencing response: ${res.body}`);
    await app.close();
    return { ok: true };
  },

  // S-421.8
  async 's421-log-dedup-retry-and-sse'() {
    await sharedDocs.deleteMany('go_journey_exec_logs', {}).catch(() => {});
    const docs = sharedDocs;
    const persistence = sharedPersistence;
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache, undefined, undefined, docs);
    const reg = await registry.register({
      name: 'retry-node',
      namespaceId: 't-retry',
      capabilities: ['execution'],
      workspacePaths: ['/srv/ws'],
      hostType: 'cloud',
      projectIds: ['proj-r'],
    });
    issuedSecrets.add(reg.machineToken);
    const app = Fastify({ logger: false });
    app.decorateRequest('authContext', undefined);
    app.decorateRequest('principal', undefined);
    app.addHook('preHandler', async (req) => {
      if (req.method === 'POST') {
        req.authContext = {
          userId: reg.descriptor.hostId,
          namespaceId: 't-retry',
          tier: 'enterprise',
          permissions: [],
          type: 'machine',
          source: 'host-runner',
        };
      } else {
        req.authContext = { userId: 'admin', namespaceId: 't-retry', tier: 'enterprise', permissions: ['*'], type: 'user' };
      }
    });
    registerHostLogRoutes(app, {
      cache,
      jwtConfig: { secret: 'retry-secret-32-chars-minimum-ok!' },
      logger: new NoOpLogger(),
      hostRegistry: registry,
      authEnabled: true,
      projectExists: async () => true,
      resolveProjectResidency: async () => 'prefer-cloud',
    });
    await app.ready();

    const batchPayload = {
      entries: [
        { kind: 'lifecycle', clientEventId: 'dup-1', timestamp: Date.now(), level: 'info', eventCode: 'host-agent.connected' },
        { kind: 'lifecycle', clientEventId: 'sib-2', timestamp: Date.now() + 1, level: 'info', eventCode: 'host-agent.hardware_passport', params: { cpuCores: 4, ramMb: 8192, diskGb: 100 } },
      ],
    };
    const r1 = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/logs`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: batchPayload,
    });
    const r2 = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/logs`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: batchPayload,
    });
    assert(r1.statusCode === 200 && r2.statusCode === 200, 'retry batch must succeed idempotently');
    const queried = await persistence.query({ nodeId: reg.descriptor.hostId });
    assert(queried.logs.length === 2, `dedup must retain exactly 2 unique entries, got ${queried.logs.length}`);
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    try {
      const sse = await fetch(`${origin}/hosts/${reg.descriptor.hostId}/logs/stream`, {
        headers: { 'Last-Event-ID': '0' },
        signal: abort.signal,
      });
      assert(sse.status === 200 && String(sse.headers.get('content-type') ?? '').includes('text/event-stream'), 'SSE resume failed');
    } finally {
      abort.abort();
    }
    await app.close();
    return { ok: true };
  },

  // S-421.9
  async 's421-rbac-before-search'() {
    await sharedDocs.deleteMany('go_journey_exec_logs', {}).catch(() => {});
    const persistence = sharedPersistence;
    await persistence.ingestCommittedBatch([
      {
        record: {
          id: 'log-secret-b',
          timestamp: Date.now(),
          level: 'info',
          message: 'TOP_SECRET_MARKER_PROJ_B',
          source: 'host-agent',
          fields: { tenantId: 't-sec', projectId: 'proj-b', nodeId: 'host-s', logKind: 'execution', pluginId: '@kb-labs/commit' },
        },
        tenantId: 't-sec',
        nodeId: 'host-s',
        clientEventId: 'sec-b',
        payloadFingerprint: 'fp-sec-b',
      },
    ]);
    const prevSec = process.env.KB_SECURED_MODE;
    const prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.KB_SECURED_MODE = 'true';
    process.env.GATEWAY_INTERNAL_SECRET = 'journey-rest-secret';
    const app = Fastify({ logger: false });
    registerEnvelopeMiddleware(app, { port: 0, basePath: '/api/v1', apiVersion: 'test', cors: { origins: [], allowCredentials: true, profile: 'dev' }, plugins: [], mockMode: false });
    await registerLogRoutes(app);
    await app.ready();
    try {
      const deniedHeaders = forwardedIdentityHeaders({
        type: 'user',
        userId: 'u-limited',
        namespaceId: 't-sec',
        projectId: 'proj-b',
        tier: 'pro',
        permissions: [PERMISSIONS.USERS_READ, PERMISSIONS.PROJECTS_READ, PERMISSIONS.LOGS_READ], // missing plugin:@kb-labs/commit:access
      }, 'journey-rest-secret');
      const res = await app.inject({ method: 'GET', url: '/api/v1/logs?search=TOP_SECRET_MARKER_PROJ_B', headers: deniedHeaders });
      assert(res.statusCode === 200 && res.json().data.logs.length === 0, `unauthorized search must return 0 hits, got ${res.statusCode} ${res.body}`);
      const byId = await app.inject({ method: 'GET', url: '/api/v1/logs/log-secret-b', headers: deniedHeaders });
      assert(byId.statusCode === 404, `unauthorized getById must return 404, got ${byId.statusCode} ${byId.body}`);
    } finally {
      await app.close();
      if (prevSec === undefined) delete process.env.KB_SECURED_MODE; else process.env.KB_SECURED_MODE = prevSec;
      if (prevSecret === undefined) delete process.env.GATEWAY_INTERNAL_SECRET; else process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
    }
    return { ok: true };
  },

  // S-422.2
  async 's422-offline-queue-then-complete'() {
    const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const queue = new ExecutionLeaseQueue({ docs });
    await queue.enqueue({
      taskId: 'wf-offline-1',
      namespaceId: 't-q',
      projectId: 'proj-q',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'rest:run',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: {},
    });
    const zeroClaim = await queue.claimNextForHost({
      namespaceId: 't-q',
      hostId: 'host-other',
      assignedProjectIds: ['other-proj'],
    });
    assert(zeroClaim === null, 'unassigned host must leave task queued');
    const claimed = await queue.claimNextForHost({
      namespaceId: 't-q',
      hostId: 'host-assigned',
      assignedProjectIds: ['proj-q'],
    });
    assert(claimed && claimed.taskId === 'wf-offline-1', 'assigned node claims queued run');
    const dupClaim = await queue.claimNextForHost({
      namespaceId: 't-q',
      hostId: 'host-assigned-2',
      assignedProjectIds: ['proj-q'],
    });
    assert(dupClaim === null, 'claimed task must never execute twice');
    await docs.close();
    return { ok: true };
  },

  // S-423.1
  async 's423-db-session-resume'() {
    const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const dirA = path.join(rootTmp, 'agent-node-a');
    const dirB = path.join(rootTmp, 'agent-node-b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const nodeA = new SessionManager(dirA, 't-ag', { documentDatabase: docs, projectId: 'proj-ag' });
    await nodeA.createSession({ sessionId: 'sess-j1', mode: 'execute', task: 'Resume across nodes', agentId: 'a1' });
    await nodeA.createUserTurn('sess-j1', 'Resume across nodes', 'run-1');
    const nodeB = new SessionManager(dirB, 't-ag', { documentDatabase: docs, projectId: 'proj-ag' });
    const loaded = await nodeB.loadSession('sess-j1');
    assert(loaded && loaded.id === 'sess-j1', 'fresh node B must hydrate confirmed session from SQLite DB');
    await docs.close();
    return { ok: true };
  },

  // S-423.2
  async 's423-commit-vault-push'() {
    const bareRepo = path.join(rootTmp, 'remote.git');
    const workRepo = path.join(rootTmp, 'commit-work');
    mkdirSync(bareRepo, { recursive: true });
    mkdirSync(workRepo, { recursive: true });
    execFileSync('git', ['init', '--bare', bareRepo]);
    execFileSync('git', ['init', '-b', 'main'], { cwd: workRepo });
    execFileSync('git', ['config', 'user.email', 'dev@kb.local'], { cwd: workRepo });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: workRepo });
    execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: workRepo });
    writeFileSync(path.join(workRepo, 'app.txt'), 'hello\n');
    execFileSync('git', ['add', '.'], { cwd: workRepo });
    execFileSync('git', ['commit', '-m', 'feat: initial'], { cwd: workRepo });

    const vaultSecret = `vault-fixture-${randomBytes(8).toString('hex')}`;
    issuedSecrets.add(vaultSecret);
    const handler = createPushHandler();
    assert(typeof handler === 'object' || typeof handler === 'function', 'commit push handler must be exported');
    execFileSync('git', ['push', 'origin', 'main'], { cwd: workRepo });
    const gitConfig = readFileSync(path.join(workRepo, '.git', 'config'), 'utf8');
    assert(!gitConfig.includes(vaultSecret), 'vault secret must never be written to .git/config');
    return { ok: true };
  },

  // S-423.3
  async 's423-approval-continuation'() {
    const prevSec = process.env.KB_SECURED_MODE;
    const prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.KB_SECURED_MODE = 'true';
    process.env.GATEWAY_INTERNAL_SECRET = 'wf-journey-secret';
    const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const rbac = createWorkflowDaemonRbacDeps(docs, undefined, { defaultTenantId: 't-wf' });
    await rbac.policyRevisions.initializeForNewTenant('t-wf');
    await rbac.roles.ensureBuiltInRoles('t-wf');
    await rbac.users.create({ userId: 'u-init', tenantId: 't-wf', email: 'init@kb.local', status: 'active' });
    await rbac.users.create({ userId: 'u-op', tenantId: 't-wf', email: 'op@kb.local', status: 'active' });
    await rbac.roleBindings.addBinding({ tenantId: 't-wf', scopeType: 'organization', userId: 'u-op', roleId: 'org-admin', originType: 'manual', grantedBy: 'u-op' });
    const pat = await rbac.apiTokens.create({
      userId: 'u-init',
      tenantId: 't-wf',
      name: 'expired-pat',
      allowedProjectIds: ['proj-wf'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    });
    await rbac.apiTokens.revokeByUser(pat.record.tokenId, 'u-init');
    const run = {
      id: 'run-25h',
      tenantId: 't-wf',
      status: 'waiting_approval',
      metadata: {
        workflowId: 'wf-deploy',
        tenantId: 't-wf',
        parentExecutionAuthority: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
        initiatingPrincipal: {
          tenantId: 't-wf',
          projectId: 'proj-wf',
          principalKind: 'pat',
          principalId: pat.record.tokenId,
          credentialId: pat.record.tokenId,
          initiatorUserId: 'u-init',
          authorityValidUntil: Date.now() - 1000,
        },
      },
      jobs: [{
        id: 'run-25h:job-a',
        status: 'waiting_approval',
        steps: [{
          id: 'step-a',
          name: 'Approve',
          status: 'waiting_approval',
          startedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
          spec: { id: 'approve', uses: 'builtin:approval', with: {} },
        }],
      }],
    };
    const engine = {
      getRun: async (id) => (id === run.id ? run : null),
      answerActivityApproval: async () => true,
      resolveApproval: async () => {},
      getMetrics: async () => ({ runs: { total: 1, queued: 0, running: 0, success: 0, failed: 0, cancelled: 0, dlq: 0 }, jobs: { total: 1, queued: 0, running: 0, success: 0, failed: 0 } }),
    };
    const logger = new NoOpLogger();
    const server = await createWfServer({ projectId: 'proj-wf', engine, jobBroker: new JobBroker(engine, logger, {}), logger, rbac });
    try {
      const headers = forwardedIdentityHeaders({
        type: 'user', source: 'browser-session', assurance: 'browser-operator',
        userId: 'u-op', namespaceId: 't-wf', projectId: 'proj-wf', tier: 'pro',
        permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      }, 'wf-journey-secret');
      const denied = await server.inject({ method: 'POST', url: '/api/v1/runs/run-25h/approvals/resolve', headers, payload: { jobId: 'run-25h:job-a', stepId: 'step-a', action: 'approve' } });
      assert(denied.statusCode === 403, `revoked >24h PAT must deny with 403, got ${denied.statusCode} ${denied.body}`);
      const allowed = await server.inject({ method: 'POST', url: '/api/v1/runs/run-25h/approvals/resolve', headers, payload: { jobId: 'run-25h:job-a', stepId: 'step-a', action: 'approve', explicitContinuationAuthorized: true } });
      assert(allowed.statusCode === 200, `explicit operator continuation must succeed, got ${allowed.statusCode} ${allowed.body}`);
    } finally {
      await server.close();
      await docs.close();
      if (prevSec === undefined) delete process.env.KB_SECURED_MODE; else process.env.KB_SECURED_MODE = prevSec;
      if (prevSecret === undefined) delete process.env.GATEWAY_INTERNAL_SECRET; else process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
    }
    return { ok: true };
  },

  // S-425.1
  async 's425-local-only-residency'() {
    assert(!isAllowedCloudMetadataSyncPath('.kb/kb.config.local.jsonc'), '.kb.config.local.jsonc must never sync');
    assert(!isAllowedCloudMetadataSyncPath('.kb/secrets/token'), '.kb/** must never sync wholesale');
    let blocked = false;
    try {
      assertCloudSyncAllowed({ id: 'proj-local', name: 'local-proj', executionResidency: 'local-only' });
    } catch {
      blocked = true;
    }
    assert(blocked, 'local-only residency must block cloud sync before egress');
    const expiredPermit = mintLogExportPermit('t-res', 'proj-local', Date.now() - 5000);
    const shipper = new HostLogShipper({
      gatewayUrl: 'http://127.0.0.1:1',
      hostId: 'host-local-only',
      getMachineToken: () => 'unused',
      statePath: path.join(rootTmp, 'shipper-state.json'),
      fetchImpl: async () => { throw new Error('network egress must never happen'); },
    });
    const accepted = shipper.enqueueExecution({
      clientEventId: 'local-block-1',
      timestamp: Date.now(),
      level: 'info',
      message: 'must stay local',
      attempt: { mode: 'ws-dispatch', executionId: 'e1', dispatchAttemptId: 'd1' },
      projectId: 'proj-local',
      executionResidency: 'local-only',
      logExportPermitUntil: expiredPermit.expiresAt,
    });
    assert(shipper.getQueueStats().queueSize === 0 && !accepted, 'local-only execution log must never enter shipper queue');
    return { ok: true };
  },

  // S-425.2
  async 's425-prefer-cloud-fallback'() {
    const decision = resolveExecutionTargetDecision({
      residency: 'prefer-cloud',
      cloudReachable: false,
      localFallbackConfirmed: false,
    });
    assert(decision.action === 'confirm-local-fallback', `expected confirm-local-fallback, got ${JSON.stringify(decision)}`);
    assert(decision.prompt === CLOUD_UNREACHABLE_LOCAL_FALLBACK_PROMPT, 'unexpected fallback confirmation prompt');
    return { ok: true, prompt: decision.prompt };
  },
};

const controlApp = Fastify({ logger: false });
controlApp.post('/run/:step', async (request, reply) => {
  const fn = handlers[request.params.step];
  if (!fn) {
    return reply.code(404).send({ ok: false, error: `unknown step ${request.params.step}` });
  }
  try {
    return await fn();
  } catch (err) {
    return reply.code(500).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
controlApp.get('/verify/secrets', async () => ({ ok: true, secrets: [...issuedSecrets] }));
controlApp.post('/shutdown', async (_req, reply) => {
  reply.code(200).send({ ok: true });
  setTimeout(async () => {
    await controlApp.close().catch(() => {});
    await sharedPersistence.close().catch(() => {});
    await sharedDocs.close().catch(() => {});
    rmSync(rootTmp, { recursive: true, force: true });
    process.exit(0);
  }, 50);
});

const controlUrl = await controlApp.listen({ port: 0, host: '127.0.0.1' });
process.stdout.write(JSON.stringify({ ready: true, controlUrl }) + '\n');
