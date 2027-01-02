import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' || process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const accessMode = process.env.KB_ACCESS_MODE ?? 'local';
const configuredProjectId = process.env.KB_STUDIO_PROJECT_ID ?? '';

const RELEASE_TRAIN_STEPS = [
  { key: 'plan', title: 'Plan', description: 'Channel and target version' },
  { key: 'verify', title: 'Verify', description: 'Tracks, changelog, and dry run' },
  { key: 'ship', title: 'Approve & Ship', description: 'Approval, live run, and rollback' },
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

async function openReleases(page: Page): Promise<void> {
  await signInIfSecured(page);
  const projectId = await resolveProjectId(page.request);
  await page.addInitScript((id: string) => {
    localStorage.setItem('kb-studio-active-project', id);
    sessionStorage.removeItem('kb.release.activeTrainId');
  }, projectId);
  await page.goto(`${gateway}/p/release`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Releases', exact: true })).toBeVisible({ timeout: 20_000 });
}

test('live Releases page loads and navigates cleanly across Prepare, Reliability, Settings, and legacy deep links @S-396.7', async ({ page }) => {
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

  await openReleases(page);
  await expect(page.getByText('Plugin unavailable', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sync', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New release', exact: true })).toBeVisible();

  // Navigate to Prepare via CTA and verify the 3-step Release Train stepper.
  await page.getByRole('button', { name: 'New release', exact: true }).click();
  await expect(page).toHaveURL(/\/p\/release\/prepare/);
  await expect(page.getByRole('heading', { name: 'New release', exact: true })).toBeVisible({ timeout: 20_000 });

  // Assert step titles at desktop viewport, then narrow (<= 1024px) to also assert descriptions.
  for (const step of RELEASE_TRAIN_STEPS) {
    await expect(page.getByText(step.title, { exact: true }).first()).toBeVisible();
  }
  const previousViewport = page.viewportSize();
  await page.setViewportSize({ width: 1024, height: 800 });
  try {
    for (const step of RELEASE_TRAIN_STEPS) {
      await expect(page.getByText(step.title, { exact: true }).first()).toBeVisible();
      await expect(page.getByText(step.description, { exact: true }).first()).toBeVisible();
    }
  } finally {
    if (previousViewport) {
      await page.setViewportSize(previousViewport);
    }
  }

  // Legacy ?tab=prepare deep link redirects cleanly to /p/release/prepare.
  await page.goto(`${gateway}/p/release?tab=prepare`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/p\/release\/prepare/);
  await expect(page.getByRole('heading', { name: 'New release', exact: true })).toBeVisible({ timeout: 20_000 });

  // Reliability and Settings routes load cleanly.
  await page.goto(`${gateway}/p/release/reliability`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Reliability', exact: true })).toBeVisible({ timeout: 20_000 });

  await page.goto(`${gateway}/p/release/settings`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Plugin unavailable', { exact: false })).toHaveCount(0);

  expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
});

test('live Release Train 3-step Prepare flow enforces plan prerequisite and canary SemVer safety @S-396.7', async ({ page }) => {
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

  await openReleases(page);
  await page.getByRole('button', { name: 'New release', exact: true }).click();
  await expect(page).toHaveURL(/\/p\/release\/prepare/);
  await expect(page.getByRole('heading', { name: 'New release', exact: true })).toBeVisible({ timeout: 20_000 });

  // Step 1 shows canary safety copy and gates Step 2 until a plan exists.
  await expect(page.getByText('Prerelease verification channel (never moves latest).', { exact: true })).toBeVisible();
  const backButton = page.getByRole('button', { name: 'Back', exact: true });
  const nextButton = page.getByRole('button', { name: 'Next', exact: true });
  await expect(backButton).toBeDisabled();
  await expect(nextButton).toBeDisabled();

  // Direct navigation to Step 2 (verify) without a plan shows empty-state guard and returns to Step 1.
  await page.goto(`${gateway}/p/release/prepare?trainStep=verify`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/trainStep=verify/);
  await expect(page.getByText('No release plan loaded', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Choose a channel and target version in Step 1 to generate a release plan.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Go to Scope & channel', exact: true }).click();
  await expect(page).toHaveURL(/trainStep=plan/);
  await expect(backButton).toBeDisabled();

  // Direct navigation to Step 3 (ship / approval & execution) without a plan shows active-release guard and returns to Step 1.
  await page.goto(`${gateway}/p/release/prepare?trainStep=ship`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/trainStep=ship/);
  await expect(page.getByText('No active release', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Create or load a release in Step 1 to monitor progress.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Go to Scope & channel', exact: true }).click();
  await expect(page).toHaveURL(/trainStep=plan/);
  await expect(backButton).toBeDisabled();

  // Legacy single-package flow toggle works cleanly.
  await page.getByRole('button', { name: 'Need legacy single-package flow?', exact: true }).click();
  await expect(page).toHaveURL(/mode=legacy/);
  await expect(page.getByRole('heading', { name: 'Package release', exact: true })).toBeVisible();

  expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
});
