import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_REGISTRY_AUTHOR_CUTOVER === '1';
const accessMode = process.env.KB_ACCESS_MODE ?? 'local';
const configuredProjectId = process.env.KB_STUDIO_PROJECT_ID ?? '';
const targetPackageId = process.env.KB_CUTOVER_PACKAGE_ID ?? '@alice/demo';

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
  const body = await response.json() as { ok?: boolean; data?: Array<{ id: string }> };
  expect(body.ok, 'GET /api/v1/projects must return ok: true').toBe(true);
  const first = body.data?.[0];
  expect(first?.id, 'Live author cutover check requires at least one registered project').toBeTruthy();
  return first!.id;
}

test('live external author cutover shows Untrusted gate and requires Trust this version before UI render @S-478.7', async ({ page }) => {
  test.skip(!enabled, 'Enabled only during the external author Hub cutover Journey');
  test.setTimeout(90_000);

  await signInIfSecured(page);
  const projectId = await resolveProjectId(page.request);
  await page.addInitScript((id: string) => {
    localStorage.setItem('kb-studio-active-project', id);
  }, projectId);

  const detailUrl = `${gateway}/marketplace/package/${targetPackageId}?scope=project&kind=plugin&projectId=${encodeURIComponent(projectId)}`;
  await page.goto(detailUrl, { waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('tab', { name: /versions/i })).toBeVisible({ timeout: 20_000 });
  const trustGate = page.getByRole('region', { name: /trust required/i });
  await expect(trustGate).toBeVisible({ timeout: 20_000 });

  await page.getByRole('button', { name: /trust this version/i }).click();
  await expect(page.getByRole('region', { name: /local trust approval/i })).toBeVisible({ timeout: 20_000 });

  await page.getByRole('tab', { name: /versions/i }).click();
  await expect(page.getByTestId('package-versions-tab')).toBeVisible({ timeout: 20_000 });
});
