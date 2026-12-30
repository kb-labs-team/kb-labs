import { describe, expect, it } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { workflowServiceCommands } from '../../../../workflow/contracts/src/service-commands.js';
import { buildServiceTools } from '../mcp/tool-builder.js';
import { callServiceTool } from '../mcp/service-tool-router.js';

const tools = buildServiceTools([{
  schema: 'kb.service/1', id: 'workflow', name: 'Workflow', version: '1.0.0',
  runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
  commands: Object.values(workflowServiceCommands.commands),
}]);
const list = tools.find(t => t.name === 'workflow__workflow_runs_list')!;
const logs = tools.find(t => t.name === 'workflow__workflow_runs_logs')!;
const view = tools.find(t => t.name === 'workflow__workflow_runs_view')!;
const timestamp = '2026-12-30T12:15:00Z';
const error = { code: 'STEP_FAILED', message: 'Exited with code 17', hint: 'Check output',
  details: { exitCode: 17, stack: 'omit' }, stack: 'omit' };

async function invoke(tool: typeof list, payload: unknown, args: Record<string, unknown> = {}) {
  const transport = mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload }) });
  const result = await callServiceTool(tool, args, transport, new NoOpLogger());
  expect(result.isError).toBe(false);
  const text = result.content[0];
  if (text?.type !== 'text') { throw new Error('Expected service JSON text'); }
  expect(result.structuredContent).toEqual({ ok: true, data: text.text });
  return { payload: JSON.parse(text.text), text: text.text, path: transport.call.mock.calls[0]![1].path };
}

describe('workflow run inspection over MCP', () => {
  // case: S-374.20
  it('keeps workflow inputs, failing step and exit code without process internals', async () => {
    const run = { id: 'r1', workflowId: 'w1', status: 'failed', createdAt: timestamp,
      inputs: { queue: 'offline', env: { KEY: 'omit' } }, trigger: { payload: { unrelated: 'omit' } },
      metadata: { initiatingPrincipal: 'omit' }, result: { error }, jobs: [{ jobName: 'build', steps: [
        { name: 'Review queue', status: 'failed', error, outputs: { exitCode: 17 }, spec: { env: 'omit' } },
      ] }] };
    const raw = { ok: true, data: { runs: [run], total: 3 } };
    const result = await invoke(list, raw, { status: 'failed' });
    expect(result.path).toBe('/api/v1/runs?status=failed');
    expect(result.payload.data).toMatchObject({ total: 3, partial: true, runs: [{
      id: 'r1', workflowId: 'w1', status: 'failed', createdAt: timestamp, inputs: { queue: 'offline' },
      error: { code: 'STEP_FAILED', message: error.message, hint: error.hint },
      failedSteps: [{ jobName: 'build', name: 'Review queue', exitCode: 17 }],
    }] });
    expect(result.text).not.toContain('omit"');
    expect(result.text).toContain('workflow__workflow_runs_view');
    expect(result.payload.data.hint).toContain('workflow source');
    const full = await invoke(list, raw, { full: true });
    expect(full.path).toBe('/api/v1/runs');
    expect(full.payload).toEqual(raw);
  });

  // case: S-374.20
  it('keeps the newest run identifiable when its inputs alone exceed the page budget', async () => {
    const run = { id: 'latest', workflowId: 'w1', status: 'failed', inputs: { document: 'x'.repeat(30_000) },
      jobs: [{ steps: [{ name: 'Report', status: 'failed', error }] }] };
    const raw = { ok: true, data: { runs: [run, ...Array.from({ length: 60 }, (_, i) => ({ id: String(i), status: 'failed' }))], total: 61 } };
    const result = await invoke(list, raw);
    expect(result.payload.data.runs[0]).toMatchObject({
      id: 'latest', inputsPartial: true, failedSteps: [{ name: 'Report', exitCode: 17 }],
    });
    expect(result.payload.data.runs[0]).not.toHaveProperty('inputs');
    expect(result.payload.data).toMatchObject({ partial: true, omitted: 41, total: 61 });
    expect(result.text.length).toBeLessThan(10_000);
  });

  // case: S-374.20
  it('retains exact output and terminal evidence in sequence under a large log budget', async () => {
    const entry = { timestamp, level: 'info', stepName: 'Check', message: 'log', context: { command: 'omit' } };
    const output = '  service unavailable\nsecond line  ';
    const raw = { ok: true, data: { runId: 'r1', logs: [
      ...Array.from({ length: 300 }, () => entry),
      { ...entry, message: 'oversized'.repeat(5000) },
      { ...entry, context: { stream: 'stderr', text: output, resolvedInputs: { env: 'omit' } } },
      { ...entry, level: 'error', message: 'Step failed', context: { exitCode: 17, error, spanId: 'omit' } },
    ] } };
    const args = { 'run-id': 'r1' };
    const result = await invoke(logs, raw, args);
    expect(result.payload.data).toMatchObject({ runId: 'r1', partial: true, omitted: raw.data.logs.length - result.payload.data.logs.length });
    expect(result.payload.data.logs.slice(-2)).toMatchObject([
      { timestamp, stepName: 'Check', stream: 'stderr', text: output },
      { level: 'error', message: 'Step failed', exitCode: 17, error: { code: 'STEP_FAILED' } },
    ]);
    expect(result.text).not.toMatch(/oversized|omit"|stack|resolvedInputs/);
    expect(result.text.length).toBeLessThan(10_000);
    expect(result.text).toContain('full');
    const full = await invoke(logs, raw, { ...args, full: true });
    expect(full.path).toBe('/api/v1/runs/r1/logs');
    expect(full.payload).toEqual(raw);
  });

  // case: S-374.20
  it('preserves unfamiliar shapes, service failures and other commands', async () => {
    expect(logs.description).toMatch(/exact.*output.*exit codes/i);
    expect(list.description).toMatch(/inputs.*timestamps/i);
    for (const tool of [list, logs]) {
      expect(tool.inputSchema.properties.full).toEqual({ type: 'boolean' });
      for (const raw of [{ ok: false, error }, { ok: true, data: { runs: [{}], logs: [null] } }]) {
        expect((await invoke(tool, raw)).payload).toEqual(raw);
      }
    }
    expect(view.inputSchema.properties.full).toBeUndefined();
    const raw = { ok: true, data: { runs: [{ id: 'one', status: 'active', metadata: { a: 1 } }] } };
    expect((await invoke(view, raw, { 'run-id': 'one' })).payload).toEqual(raw);
  });
});
