import type { McpServiceTool } from './tool-builder.js';

type Row = Record<string, unknown>;
type Page = 'runs' | 'logs';

export function workflowRunPage(tool: Pick<McpServiceTool, 'serviceId' | 'name' | 'route'>): Page | undefined {
  if (tool.serviceId !== 'workflow' || tool.route.method !== 'GET' || tool.route.mount !== 'project-api') {return;}
  if (tool.name === 'workflow__workflow_runs_list' && tool.route.path === '/runs') {return 'runs';}
  if (tool.name === 'workflow__workflow_runs_logs' && tool.route.path === '/runs/{run-id}/logs') {return 'logs';}
  return undefined;
}

function record(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scalar(value: unknown) {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function select(row: Row, keys: string[]): Row {
  return Object.fromEntries(keys.filter(key => scalar(row[key])).map(key => [key, row[key]]));
}

function failure(value: unknown) {
  if (!record(value)) {return typeof value === 'string' ? value : undefined;}
  const details = record(value.details) ? value.details : {};
  return { ...select(value, ['code', 'message', 'hint', 'exitCode']), ...select(details, ['exitCode']) };
}

function compactRun(run: Row): Row {
  const result = record(run.result) ? run.result : {};
  const inputs = record(run.inputs) ? run.inputs : {};
  const inputKeys = Object.keys(inputs).filter(key => !/^(?:env|environment)$/i.test(key));
  const values = select(inputs, inputKeys);
  const failedSteps: Row[] = [];
  for (const job of Array.isArray(run.jobs) ? run.jobs : []) {
    if (!record(job) || !Array.isArray(job.steps)) {continue;}
    for (const step of job.steps) {
      if (!record(step) || (step.status !== 'failed' && !step.error)) {continue;}
      const error = failure(step.error);
      failedSteps.push({
        ...select(job, ['jobName']), ...select(step, ['name', 'status', 'exitCode']),
        ...(record(error) ? select(error, ['exitCode']) : {}),
        ...(record(step.outputs) ? select(step.outputs, ['exitCode']) : {}),
        error,
      });
    }
  }
  return {
    ...select(run, ['id', 'workflowId', 'name', 'status', 'createdAt', 'startedAt', 'finishedAt', 'hasPendingApproval']),
    ...(run.inputs !== undefined ? { inputs: values } : {}),
    ...(Object.keys(values).length !== Object.keys(inputs).length ? { inputsPartial: true } : {}),
    error: failure(result.error ?? run.error),
    ...(failedSteps.length ? { failedSteps } : {}),
  };
}

function compactLog(log: Row): Row {
  const context = record(log.context) ? log.context : {};
  return {
    ...select(context, ['stepName', 'stream', 'text', 'exitCode', 'errorCode', 'code', 'failureReason']),
    ...select(log, ['timestamp', 'level', 'stepName', 'stream', 'message', 'text', 'exitCode', 'errorCode']),
    error: failure(log.error ?? context.error),
  };
}

function priority(row: Row) {
  if (row.error || row.errorCode || row.exitCode !== undefined || row.level === 'error' || row.level === 'fatal') {return 2;}
  return row.stream || row.text || row.level === 'warn' ? 1 : 0;
}

/** Preserve the service envelope and original record order. Only whole rows are admitted. */
export function projectWorkflowPage(page: Page, response: unknown): unknown {
  if (!record(response) || response.ok !== true || !record(response.data)) {return response;}
  const data = response.data;
  const rows = data[page];
  if (!Array.isArray(rows) || !rows.every(record)) {return response;}
  if (page === 'runs') {
    if (!rows.every(row => typeof row.id === 'string' && typeof row.status === 'string')) {return response;}
  } else if (typeof data.runId !== 'string' || !rows.every(row => typeof row.message === 'string')) {
    return response;
  }

  const candidates = rows.map((row, index) => ({ index, value: page === 'runs' ? compactRun(row) : compactLog(row) }));
  if (page === 'logs') {
    // Prefer terminal evidence and the most recent output over routine lifecycle events.
    candidates.sort((a, b) => priority(b.value) - priority(a.value) || b.index - a.index);
  }
  const selected: typeof candidates = [];
  let remaining = 8192;
  for (const item of candidates) {
    if (selected.length >= (page === 'runs' ? 20 : 60)) {break;}
    let size = JSON.stringify(item.value).length + 1;
    if (size > remaining && page === 'runs' && item.value.inputs) {
      // Keep navigation and failure evidence even if a single workflow input is a large document.
      delete item.value.inputs;
      item.value.inputsPartial = true;
      size = JSON.stringify(item.value).length + 1;
    }
    if (size > remaining && page === 'runs') {
      item.value = { ...select(item.value, ['id', 'workflowId', 'status', 'createdAt']), detailsPartial: true };
      size = JSON.stringify(item.value).length + 1;
    }
    if (size > remaining) {continue;}
    selected.push(item);
    remaining -= size;
  }
  const items = selected.sort((a, b) => a.index - b.index).map(item => item.value);
  const omitted = rows.length - items.length;
  const partial = omitted > 0 || items.some(item => item.inputsPartial || item.detailsPartial) || data.partial === true || data.hasMore === true
    || (typeof data.total === 'number' && data.total > rows.length);
  return {
    ok: true,
    data: {
      ...select(data, ['runId', 'stepId', 'total', 'hasMore', 'nextCursor']),
      [page]: items, partial, omitted,
      hint: page === 'runs'
        ? 'For causes, check the workflow source against inputs or inspect workflow__workflow_runs_view with run-id. Use full: true for the original page.'
        : 'Output alone does not establish cause. Check the workflow source and run inputs. Use full: true for the original log page.',
    },
  };
}
