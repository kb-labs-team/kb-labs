/** E10. Opt-in only. A real REST turn with a loopback project MCP and synthetic records. */
import { it, expect, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile, appendFile, readFile } from 'node:fs/promises';
import { NoOpLogger, UnavailableLogReader } from '@kb-labs/core-platform/noop';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { PlatformContainer } from '@kb-labs/core-runtime';
import { openCatalog } from '@kb-labs/core-registry';
import { mockServiceTransport, mockLLM } from '@kb-labs/shared-testing';
import * as sdk from '@kb-labs/sdk';
import { ActivityHost, ActivityService, InMemoryDocumentDatabase, InMemoryEventBus,
  bindPluginActivity, issueActivityScope, createTestContext } from '@kb-labs/sdk/testing';
import { VibeProxyLLM } from '../../../adapters/vibeproxy/src/llm.js';
import { workflowServiceCommands } from '../../../services/workflow/contracts/src/service-commands.js';
import { McpDaemonServer } from '../../../services/mcp/app/src/server.js';
import { previewPluginScaffold } from '../../../cli/scaffold/entry/src/preview.js';
import { ProjectMcpService } from '../../../plugins/agents/src/mcp/project-service.js';
import { setSkillEnabled } from '../../../plugins/agents/src/workspace/project-settings.js';
import { projectGateway } from './gateway.js';
import { RunManager } from '../../../plugins/agents/src/rest/run-manager.js';
import run from '../../../plugins/agents/src/rest/handlers/run-handler.js';
import { usageHandler } from '../../../plugins/agents/src/rest/handlers/session-context-handler.js';

const model = 'gpt-6-luna';
const definition = { id: 'release-review', jobs: [
  { id: 'lint', steps: [{ id: 'validate', retry: { attempts: 2 } }] },
  { id: 'package', needs: ['lint'], steps: [{ id: 'compile', retry: { attempts: 4, delayMs: 1200 } }] },
  { id: 'announce', needs: ['package'], steps: [{ id: 'notify' }] },
] };
const identity = { tenantId: 'local', projectId: 'demo' };
const from = '2026-01-15T10:00:00Z';
const to = '2026-01-15T10:05:00Z';
const logs = ['warn', 'error', 'warn', 'error', 'error', 'error', 'error'].map((level, i) => ({
  id: String(i), level: level as 'warn' | 'error', message: 'synthetic', timestamp: Date.parse(from) + i * 30000,
  source: i === 1 ? 'worker' : 'queue', fields: i === 6 ? { ...identity, projectId: 'second' } : identity,
}));
const preview = { name: 'review-pulse', blocks: ['base', 'cli', 'studio'] };

const topics = {
  logs: { name: 'kb-labs__logs_summary', input: { from, to }, expected: '2|4|queue',
    question: 'For the demo project, from ' + from + ' to ' + to + ' inclusive, return the warning count, error count and source with most errors. Exclude other projects.' },
  workflow: { name: 'workflow__workflow_defs_view', input: { id: definition.id }, expected: 'lint|4|1200',
    question: 'Inspect the release-review workflow. Return the immediate dependency of package, configured attempts for compile and its delay in milliseconds.' },
  scaffold: { name: 'kb-labs__scaffold_preview', input: preview, expected: 'review-pulse hello|review-pulse ping|review-pulse.overview',
    question: 'Preview the KB Labs plugin review-pulse with blocks base, cli and studio. Return its two generated CLI command paths in alphabetical order and the menu target identifier.' },
};
type Topic = keyof typeof topics;
const mode = process.env.KB_MATRIX;
const evidence = process.env.KB_MATRIX_OUTPUT;
if (mode === 'live' && (!evidence || existsSync(evidence))) {
  throw new Error('Provide a fresh KB_MATRIX_OUTPUT path');
}
if (!['live', 'driver', 'control'].includes(mode ?? '')) {
  throw new Error('KB_MATRIX must be control, driver or live');
}
const cases = (Object.keys(topics) as Topic[]).flatMap((topic, index) =>
  [0, 3, 1, 2].flatMap((condition, j) => (mode === 'control' ? ['control'] : mode === 'driver' ? ['approve', 'decline', 'revoke'] :
    (index + j) % 2 ? ['codex', 'native'] : ['native', 'codex']).map(engine => ({
    topic, engine, mcp: mode === 'control' || Boolean(condition & 1), skills: Boolean(condition & 2), condition,
  })))).filter(row => mode === 'live' || row.condition === 3);

if (process.env.KB_MATRIX_CASE && !cases.some(c => [c.topic, c.engine, c.condition].join('-') === process.env.KB_MATRIX_CASE)) {
  throw new Error('Unknown matrix cell');
}

for (const row of cases) {
  const { topic, engine, mcp, skills, condition } = row;
  const label = [topic, engine, condition].join('-');
  it.runIf((!process.env.KB_MATRIX_CASE || label === process.env.KB_MATRIX_CASE))(label, async () => {
    const scenario = topics[topic];
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'kb-matrix-')));
    const cwd = join(dir, 'project');
    vi.stubEnv('KB_HOME', join(dir, 'state'));
    vi.stubEnv('KB_PLATFORM_ROOT', join(dir, 'platform'));
    await mkdir(cwd);
    const docs = new InMemoryDocumentDatabase();
    const test = createTestContext({ ...identity, cwd, host: 'rest',
      platform: { eventBus: new InMemoryEventBus(), documentDatabase: docs } });
    const reader = new UnavailableLogReader();
    const logQuery = vi.spyOn(reader, 'query').mockResolvedValue({
      source: 'persistence', total: logs.length, hasMore: false, logs,
    });
    const transport = mockServiceTransport({ call: async (service, request) => {
      // The workflow HTTP route matches the pathname. The MCP schema
      // also accepts the CLI's optional boolean output flag.
      const path = '/api/v1/workflows/' + definition.id;
      if (service !== 'workflow' || request.metadata?.['http-method'] !== 'GET' ||
          ![path, path + '?json=true', path + '?json=false'].includes(request.path)) {
        throw new Error('Unexpected service request');
      }
      return { ok: true, statusCode: 200, payload: definition };
    } });
    const catalog = await openCatalog({ platformRoot: cwd, projectRoot: cwd }, { resolvePlatformVersion: async () => 'test' });
    const platform = new PlatformContainer();
    platform.setAdapter('documentDatabase', docs);
    vi.spyOn(platform, 'logs', 'get').mockReturnValue(reader);
    let gateway: Awaited<ReturnType<typeof projectGateway>> | undefined;
    const permissions = ['projects:read'];
    if (topic === 'logs') { permissions.push('project-log-summary:read'); }
    if (topic === 'workflow') { permissions.push('workflows:read'); }
    const daemon = new McpDaemonServer({
      port: 0, host: '127.0.0.1', logger: new NoOpLogger(), cache: new InMemoryCache(), catalog,
      platform,
      projectRoot: cwd, projectId: identity.projectId,
      endpointPath: '/', authMode: 'local', localMcpAuth: 'required',
      policy: { schemaVersion: '1.0', default: 'deny', rules: [
        { action: 'mcp.read', resource: topic === 'workflow' ? 'workflow' : scenario.name, allow: permissions.slice(-1) },
      ] },
      serviceTransport: transport, serviceManifests: [{
        schema: 'kb.service/1', id: 'workflow', name: 'Workflow', version: '1.0.0',
        description: 'Workflow test service', runtime: { entry: 'dist/index.js', port: 7777, healthCheck: '/health' },
        projectApi: { serviceId: 'workflow', rewritePrefix: '/api/v1' }, commands: [workflowServiceCommands.commands.defsView],
      }],
    });
    try {
      const service = new ProjectMcpService(cwd);
      const exported = topic === 'scaffold' ? await previewPluginScaffold(preview) : topic === 'workflow' ? definition : logs;
      const snapshot = JSON.stringify(exported, null, 2) + '\n';
      await writeFile(join(cwd, 'export.json'), snapshot);
      for (const name of ['kb-labs-create-plugin', 'kb-labs-workflow']) { setSkillEnabled(cwd, name, skills); }
      if (mcp) {
        const address = await daemon.start();
        gateway = await projectGateway(address, identity.projectId, permissions);
        const { url, headerRefs } = gateway;
        await service.save({ id: 'matrix', name: 'Local project', transport: 'http',
          url, headerRefs, enabled: true, allowedTools: [scenario.name] });
      }
      if (engine === 'control') {
        await service.test('matrix');
        const packs = await service.activePacks();
        try {
          const tools = packs.flatMap(pack => pack.tools);
          expect(tools.map(t => t.definition.function.name)).toEqual([scenario.name]);
          const result = await tools[0]!.execute(scenario.input);
          expect(result.success, result.error).toBe(true);
          const data = JSON.parse(result.output || '{}');
          if (topic === 'logs') {
            expect(data.data ?? data).toMatchObject({ counts: { warn: 2, error: 4 }, errorSources: [{ source: 'queue', count: 3 }, { source: 'worker', count: 1 }] });
          } else if (topic === 'workflow') {
            expect(data.data ?? data).toMatchObject(definition);
          } else {
            expect(data.data ?? data).toMatchObject({ cliCommands: expect.arrayContaining(['review-pulse hello', 'review-pulse ping']),
              menuTargets: expect.arrayContaining(['review-pulse.overview']) });
          }
          if (topic === 'workflow') {
            for (const json of [true, false]) {
              const formatted = await tools[0]!.execute({ ...scenario.input, json });
              expect(formatted.success, formatted.error).toBe(true);
              const body = JSON.parse(formatted.output || '{}');
              expect(body.data ?? body).toMatchObject(definition);
            }
          }
          expect(await gateway!.revoke()).toBe(true);
          const denied = await tools[0]!.execute(scenario.input);
          expect(denied.success).toBe(false);
          expect(logQuery.mock.calls.length).toBe(Number(topic === 'logs'));
          expect(transport.call.mock.calls.length).toBe(topic === 'workflow' ? 3 : 0);
        } finally { await Promise.all(packs.map(pack => pack.dispose())); }
        return;
      }
      if (mode === 'live' && (!evidence || !process.env.KB_MATRIX_CODEX)) { throw new Error('Provide the private output path and local Codex executable'); }
      const llm = mode === 'driver' ? mockLLM() : new VibeProxyLLM({ model, apiKey: 'local', baseURL: 'http://127.0.0.1:8317', timeout: 90000 });
      if (mode === 'driver') {
        let turn = 0;
        vi.mocked(llm.chatWithTools!).mockImplementation(async () => {
          if (++turn > 3) { throw new Error('Driver exhausted'); }
          return { content: '', model, usage: { promptTokens: 20, completionTokens: 8, totalTokens: 28 },
            toolCalls: [turn === 1 ? { id: 'one', name: scenario.name, input: scenario.input }
              : { id: 'report' + turn, name: 'report', input: { answer: scenario.expected, confidence: 1 } }] };
        });
      }
      const activity = bindPluginActivity(new ActivityHost(docs), issueActivityScope({
        ...identity, pluginId: 'agents', permissions: ['activity.read', 'activity.publish', 'activity.update'],
      }));
      const answers = new ActivityService(docs);
      vi.spyOn(sdk, 'useConfig').mockResolvedValue({ backends: { codex: {
        enabled: true, binaryPath: process.env.KB_MATRIX_CODEX, timeoutMs: 120000, model,
      } } });
      vi.spyOn(sdk, 'useLLM').mockReturnValue(llm);
      vi.spyOn(sdk, 'useActivity').mockReturnValue(activity);
      const decisions = new Map<string, string>();
      const pull = activity.pullAnswers.bind(activity);
      let sessionId: string | undefined;
      let runId: string | undefined;
      vi.spyOn(activity, 'pullAnswers').mockImplementation(async input => {
        if (sessionId && runId && input?.id && !decisions.has(input.id)) {
          const state = RunManager.get(runId);
          const history = await state?.sessionManager.getSessionEvents(sessionId);
          const request = history?.find(e => e.type === 'tool:confirmation' && e.data.pending && e.data.interaction.id === input.id);
          if (request?.type === 'tool:confirmation') {
            const prompt = request.data.interaction;
            const answer = engine !== 'decline' && mcp && !decisions.size && prompt.prompt === 'Allow MCP matrix / ' + scenario.name + '?' ? 'approve' : 'decline';
            if (engine === 'revoke') { expect(await gateway!.revoke()).toBe(true); }
            decisions.set(input.id, answer);
            await answers.execute({ ...identity, actorId: 'fixture', actorType: 'human',
              permissions: ['activity.read', 'activity.answer'] }, 'activity.interaction.answer', {
              id: input.id, expectedVersion: prompt.version, answer, requestKey: input.id,
            });
          }
        }
        return pull(input);
      });
      const task = scenario.question + ' Use the live project tool if available, otherwise read export.json in the project root. ' +
        'Read only. Do not use shell, delegate or change anything. Reply only with the three values separated by |, no units or labels.';
      const jobs: Promise<unknown>[] = [];
      const context = { ...test.ctx, waitUntil: (job: Promise<unknown>) => { jobs.push(job); } } as sdk.PluginContextV3;
      const started = Date.now();
      const result = await run.execute(context, { body: {
        task, mode: 'execute', backendId: mode === 'driver' ? 'native' : engine, toolPolicy: { mode: 'ask' }, accessProfileId: 'dev',
      } } as Parameters<typeof run.execute>[1]);
      sessionId = result.sessionId;
      runId = result.runId;
      const timer = setTimeout(() => RunManager.requestStop(result.runId), 135000);
      try { await Promise.all(jobs); } finally { clearTimeout(timer); }
      const state = RunManager.get(runId)!;
      const events = await state.sessionManager.getSessionEvents(sessionId);
      const usage = await usageHandler.execute(context, { params: { sessionId }, query: { runId } } as Parameters<typeof usageHandler.execute>[1]);
      const tools = events.flatMap(e => e.type === 'tool:end' ? [{ name: e.data.toolName, success: e.data.success }] : []);
      const values = state.summary?.trim().split('|').map(s => s.trim());
      const correct = values?.join('|') === scenario.expected;
      const fieldMatches = scenario.expected.split('|').map((field, index) => values?.[index] === field);
      const firstSource = tools.find(t => t.success && (t.name === 'fs_read' || t.name === scenario.name));
      const observed = firstSource?.name === (mcp ? scenario.name : 'fs_read');
      const counts = Array.from(decisions.values());
      const approved = counts.filter(x => x === 'approve').length;
      const sourceOk = (await readFile(join(cwd, 'export.json'), 'utf8')) === snapshot &&
        (await readdir(cwd)).every(name => name === 'export.json' || name === '.kb');
      const logReads = logQuery.mock.calls.length;
      const workflowReads = transport.call.mock.calls.length;
      const matchedReads = logReads === Number(mcp && topic === 'logs') && workflowReads === Number(mcp && topic === 'workflow');
      const passed = matchedReads && state.status === 'completed' && observed && correct && sourceOk && approved === Number(mcp) && counts.length === approved;
      const metrics = { ...row, requests: usage.measurements.filter(m => m.granularity === 'request').length || null,
        skillReads: tools.filter(t => t.name === 'skill_read' && t.success).length, label, model, passed, correct, fieldMatches, fieldCount: values?.length ?? 0, observed, sourceOk, status: state.status, tools,
        elapsedMs: Date.now() - started, approvals: counts.length, approved, logReads, workflowReads, usage: usage.totals };
      if (mode === 'driver' && engine !== 'approve') {
        expect(metrics, JSON.stringify(metrics)).toMatchObject({
          status: 'failed', observed: false, approvals: 1, approved: Number(engine === 'revoke'),
          logReads: 0, workflowReads: 0, sourceOk: true, passed: false,
        });
        expect(tools).toContainEqual({ name: scenario.name, success: false });
        return;
      }
      if (mode === 'live' && evidence) { await appendFile(evidence, JSON.stringify(metrics) + '\n', { mode: 0o600 }); }
      expect(passed, JSON.stringify(metrics)).toBe(true);
    } finally {
      try {
        try { await gateway?.close(); } finally { await daemon.stop(); }
      } finally {
        await catalog.dispose();
        test.cleanup();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    }
  }, 180000);
}
