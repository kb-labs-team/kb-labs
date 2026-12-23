import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' || process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const accessMode = process.env.KB_ACCESS_MODE ?? 'local';
const configuredProjectId = process.env.KB_STUDIO_PROJECT_ID ?? '';

const RELEASE_TRAIN_STEPS = [
  { key: 'scope', title: 'Scope & channel', description: 'Channel, version, ref, Marketplace' },
  { key: 'plan', title: 'Artifact plan', description: '4 tracks & breaking toggles' },
  { key: 'changelog', title: 'Changelog & Compatibility', description: 'Notes, matrix & digest' },
  { key: 'rehearsal', title: 'Rehearsal', description: 'Non-mutating 4-track dry-run' },
  { key: 'approval', title: 'Approval', description: 'Confirm sealed planSha256' },
  { key: 'execution', title: 'Live execution', description: 'Progress, resume & rollback' },
] as const;

interface ProjectEntry {
  id: string;
  name: string;
}

interface Envelope<T> {
  ok?: boolean;
  data?: T;
}

async function signInIfSecured(page: Page): Promise<void> {
  if (accessMode !== 'secured') return;
  const email = process.env.KB_STUDIO_ADMIN_EMAIL;
  const password = process.env.KB_STUDIO_ADMIN_PASSWORD;
  expect(email, 'KB_STUDIO_ADMIN_EMAIL is required in secured mode').toBeTruthy();
  expect(password, 'KB_STUDIO_ADMIN_PASSWORD is required in secured mode').toBeTruthy();
  await page.goto(`${gateway}/`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email').fill(email!);
  await page.getByLabel('Password').fill(password!);
  await page.getByRole('button', { name: /sign in|log in/i }).click();
  await expect(page).not.toHaveURL(/\/login$/);
}

async function resolveProjectId(request: APIRequestContext): Promise<string> {
  if (configuredProjectId) return configuredProjectId;
  const response = await request.get(`${gateway}/api/v1/projects`);
  expect(response.status(), 'GET /api/v1/projects must respond 200 on the live host').toBe(200);
  const body = await response.json() as Envelope<ProjectEntry[]>;
  expect(body.ok, 'GET /api/v1/projects must return ok: true').toBe(true);
  const first = body.data?.[0];
  expect(first?.id, 'Live Release Train UI check requires at least one registered project').toBeTruthy();
  return first!.id;
}

async function openReleaseTrain(page: Page): Promise<void> {
  await signInIfSecured(page);
  const projectId = await resolveProjectId(page.request);
  await page.addInitScript((id: string) => {
    localStorage.setItem('kb-studio-active-project', id);
    sessionStorage.removeItem('kb.release.activeTrainId');
  }, projectId);
  await page.goto(`${gateway}/p/release`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Release Manager', exact: true })).toBeVisible({ timeout: 20_000 });
}

test('live Release Train page loads with 6-step wizard labels and canary safety indicator @S-396.1', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host');
  test.setTimeout(60_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  await openReleaseTrain(page);
  await expect(page.getByText('Plugin unavailable', { exact: false })).toHaveCount(0);

  await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toBeVisible();
  const trainTab = page.getByRole('tab', { name: 'Release Train', exact: true });
  await expect(trainTab).toBeVisible();
  await expect(page.getByRole('tab', { name: 'History', exact: true })).toBeVisible();

  await trainTab.click();
  await expect(page).toHaveURL(/tab=flow/);
  await expect(page.getByText('6-step Release Train', { exact: true })).toBeVisible();
  await expect(page.getByText('Legacy Package Flow', { exact: true })).toBeVisible();
  await expect(page.getByText('Unified Release Train', { exact: true })).toBeVisible();

  for (const step of RELEASE_TRAIN_STEPS) {
    await expect(page.getByText(step.title, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(step.description, { exact: true }).first()).toBeVisible();
  }

  await expect(page.getByText('Configure release train scope', { exact: true })).toBeVisible();
  await expect(page.getByText('Prerelease verification channel (no :latest).', { exact: true })).toBeVisible();
  await expect(page.getByText('Prerelease SemVer required. Never tags :latest on GHCR or npm.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Build 4-track plan', exact: true })).toBeVisible();
  await expect(page.getByText('Reconnect to an existing train', { exact: true })).toBeVisible();

  expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
});

test('live Release Train wizard navigates across all 6 steps with dry-run rehearsal safety state @S-396.2', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host');
  test.setTimeout(60_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  await openReleaseTrain(page);
  await page.getByRole('tab', { name: 'Release Train', exact: true }).click();
  await expect(page.getByText('Unified Release Train', { exact: true })).toBeVisible();

  const backButton = page.getByRole('button', { name: 'Back', exact: true });
  const nextButton = page.getByRole('button', { name: 'Next', exact: true });
  await expect(backButton).toBeDisabled();

  // Step 1 -> Step 2 (Artifact plan)
  await nextButton.click();
  await expect(page).toHaveURL(/trainStep=plan/);
  await expect(backButton).toBeEnabled();
  await expect(page.getByText('No release train plan loaded', { exact: true })).toBeVisible();

  // Step 2 -> Step 3 (Changelog & Compatibility)
  await nextButton.click();
  await expect(page).toHaveURL(/trainStep=changelog/);
  await expect(page.getByText('Create a 4-track plan in Step 1 before generating its changelog and compatibility matrix.', { exact: true })).toBeVisible();

  // Step 3 -> Step 4 (Rehearsal — non-mutating dry-run indicator)
  await nextButton.click();
  await expect(page).toHaveURL(/trainStep=rehearsal/);
  await expect(page.getByText('Create a 4-track plan in Step 1 before running a non-mutating rehearsal.', { exact: true })).toBeVisible();

  // Step 4 -> Step 5 (Approval)
  await nextButton.click();
  await expect(page).toHaveURL(/trainStep=approval/);
  await expect(page.getByText('Create a 4-track plan in Step 1 before reviewing approval digests.', { exact: true })).toBeVisible();

  // Step 5 -> Step 6 (Live execution)
  await nextButton.click();
  await expect(page).toHaveURL(/trainStep=execution/);
  await expect(page.getByText('No active release train', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toHaveCount(0);

  // Return to Step 1 via empty-state CTA
  await page.getByRole('button', { name: 'Go to Scope & channel', exact: true }).click();
  await expect(page).toHaveURL(/trainStep=scope/);
  await expect(page.getByText('Configure release train scope', { exact: true })).toBeVisible();
  await expect(backButton).toBeDisabled();

  expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
});
