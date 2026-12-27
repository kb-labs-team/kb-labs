import { test, expect, type Page } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

const runId = 'progress-fixture';
const base = {
  id: runId, name: 'Progress fixture', version: '1', status: 'queued', eventSequence: 0,
  createdAt: '2026-12-15T10:00:00Z', queuedAt: '2026-12-15T10:00:00Z', trigger: { type: 'manual' },
  jobs: [{ id: 'job', jobName: 'Main', status: 'queued', steps: [
    { id: 'first', name: 'First step', status: 'queued' },
    { id: 'second', name: 'Second step', status: 'queued' },
  ] }],
};

async function openProgress(page: Page) {
  let snapshot: unknown = structuredClone(base);
  await page.addInitScript(() => {
    class FixtureEventSource extends EventTarget {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        super();
        (window as unknown as { emitWorkflow: (event: unknown) => void }).emitWorkflow = event => {
          const type = (event as { type: string }).type;
          this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(event) }));
        };
        setTimeout(() => this.onopen?.(), 0);
      }
      close() {}
    }
    window.EventSource = FixtureEventSource as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/projects/*/workflow/runs/' + runId, route => route.fulfill({ json: { run: snapshot } }));
  await openInstalledStudio(page, `/p/workflows/runs/${runId}`);
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  return {
    snapshot: (value: unknown) => { snapshot = value; },
    emit: async (event: unknown) => page.evaluate(e => (window as unknown as { emitWorkflow: (event: unknown) => void }).emitWorkflow(e), event),
  };
}

const stepEvent = (type: string, stepId: string, sequence: number, payload = {}) => ({ type, runId, jobId: 'job', stepId, sequence, timestamp: '2026-12-15T10:00:01Z', payload });

test('queued run follows real step progress through completion @S-021.13', async ({ page }) => {
  const run = await openProgress(page);
  await expect(page.getByText('Preparing', { exact: true })).toBeVisible();
  await expect(page.getByText('0 / 2 steps complete')).toBeVisible();
  await run.emit(stepEvent('step.started', 'first', 1));
  await expect(page.getByText('Active step: First step')).toBeVisible();
  await expect(page.getByText('RUNNING', { exact: true })).toBeVisible();
  await expect(page.getByText(/Elapsed/)).not.toContainText('—');
  await run.emit({ type: 'run.started', runId, sequence: 2, timestamp: '2026-12-15T10:00:02Z', payload: {} });
  await run.emit(stepEvent('step.succeeded', 'first', 3, { outputs: { stdout: 'First output' } }));
  await run.emit(stepEvent('step.started', 'second', 4));
  await expect(page.getByText('1 / 2 steps complete')).toBeVisible();
  await expect(page.getByText('Active step: Second step')).toBeVisible();
  const complete = structuredClone(base);
  complete.status = 'success';
  complete.eventSequence = 5;
  complete.jobs[0]!.steps = [
    { id: 'first', name: 'First step', status: 'success', outputs: { stdout: 'First output' } },
    { id: 'second', name: 'Second step', status: 'success', outputs: { stdout: 'Final output' } },
  ] as typeof complete.jobs[0]['steps'];
  run.snapshot(complete);
  await run.emit({ type: 'run.finished', runId, sequence: 5, payload: { status: 'success' } });
  await expect(page.getByLabel('Run header').getByText('SUCCESS', { exact: true })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'Completed steps' })).toHaveCount(0);
  await expect(page.getByText('Final output')).toBeVisible();
});

test('manual selection stays pinned until following live resumes @S-021.14', async ({ page }) => {
  const run = await openProgress(page);
  await run.emit({ type: 'run.started', runId, sequence: 1, payload: { startedAt: '2026-12-15T10:00:00Z' } });
  await run.emit(stepEvent('step.started', 'first', 2));
  await run.emit(stepEvent('step.succeeded', 'first', 3, { outputs: { stdout: 'First output' } }));
  await page.getByRole('button', { name: /First step/ }).click();
  await run.emit(stepEvent('step.started', 'second', 4));
  await expect(page.getByLabel('Selected step result').getByText('First output')).toBeVisible();
  await expect(page.getByText('Active step: Second step')).toBeVisible();
  await page.getByRole('button', { name: 'Follow live' }).click();
  await expect(page.getByLabel('Selected step result').getByRole('heading', { name: 'Second step' })).toBeVisible();
  await page.getByRole('tab', { name: 'Execution' }).click();
  await run.emit(stepEvent('step.succeeded', 'second', 5, { outputs: { stdout: 'Final output' } }));
  await expect(page.getByRole('tab', { name: 'Execution' })).toHaveAttribute('aria-selected', 'true');
});

for (const outcome of ['failed', 'cancelled'] as const) {
  test(`${outcome} completion retains its terminal status @S-021.13`, async ({ page }) => {
    const run = await openProgress(page);
    await run.emit({ type: 'run.started', runId, sequence: 1 });
    await run.emit(stepEvent('step.started', 'first', 2));
    await run.emit({ type: `run.${outcome}`, runId, sequence: 3, payload: { status: outcome } });
    await expect(page.getByText(outcome.toUpperCase(), { exact: true }).first()).toBeVisible();
    await expect(page.getByText('SUCCESS', { exact: true })).toHaveCount(0);
  });
}

test('compact run header keeps secondary information in Details @S-021.15', async ({ page }) => {
  const run = await openProgress(page);
  await run.emit(stepEvent('step.started', 'first', 1));
  const header = page.getByLabel('Run header');
  await expect(header.getByRole('heading', { name: 'Progress fixture' })).toHaveCount(1);
  await expect(header.getByRole('button', { name: 'Cancel Run' })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'Completed steps' })).toBeVisible();
  await page.getByRole('tab', { name: 'Execution' }).click();
  await header.getByRole('button', { name: 'Details' }).click();
  const details = page.getByRole('dialog', { name: 'Run details' });
  await expect(details.getByText(runId, { exact: true })).toBeVisible();
  await expect(details.getByRole('button', { name: 'Copy Run ID' })).toBeVisible();
  await expect(details.getByRole('link', { name: 'Inspect run logs' })).toBeVisible();
  await details.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('tab', { name: 'Execution' })).toHaveAttribute('aria-selected', 'true');
  await run.emit({ type: 'run.failed', runId, sequence: 2, payload: { status: 'failed' } });
  await expect(header.getByText('FAILED', { exact: true })).toBeVisible();
  await expect(header.getByRole('link', { name: 'Inspect run logs' })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'Completed steps' })).toHaveCount(0);
});

test('overview shows only real live output until saved output arrives @S-021.13', async ({ page }) => {
  const run = await openProgress(page);
  await run.emit(stepEvent('step.started', 'first', 1));
  const result = page.getByLabel('Selected step result');
  await expect(result.getByText('Waiting for output…', { exact: true })).toBeVisible();
  await expect(result.getByText('Captured output', { exact: true })).toHaveCount(0);
  await run.emit(stepEvent('log.appended', 'first', 2, { stream: 'stdout', message: 'Real output line' }));
  await expect(result.getByText('Real output line', { exact: true })).toBeVisible();
  await expect(result.getByText('Waiting for output…', { exact: true })).toHaveCount(0);
  await run.emit(stepEvent('step.succeeded', 'first', 3, { outputs: { stdout: 'Real output line' } }));
  await expect(result.getByText('Real output line', { exact: true })).toHaveCount(1);
});
