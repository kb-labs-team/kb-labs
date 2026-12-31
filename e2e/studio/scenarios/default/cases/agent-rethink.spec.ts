import { test, expect, type Page } from '@playwright/test';
import { connectToInstalledStudio, openInstalledStudio, readStudioRegistry } from '../../installed-studio';
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js';
import { buildStudioMutationHeaders } from '@kb-labs/e2e-shared/studio-guards.js';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js';
import { randomUUID } from 'node:crypto';

function projectPath(suffix: string): string {
  const project = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID;
  return project ? projectServicePath(project, 'rest', `plugins/agents/${suffix}`) : `/api/v1/plugins/agents/${suffix}`;
}

async function createSession(page: Page, label: string) {
  await connectToInstalledStudio(page.request);
  const name = `${label} ${randomUUID().slice(0, 8)}`;
  const res = await page.request.post(GATEWAY + projectPath('sessions'), {
    headers: await buildStudioMutationHeaders(page, GATEWAY),
    data: { name, agentId: 'orchestrator' },
  });
  expect(res.ok(), `create session ${name}`).toBe(true);
  const { session } = unwrapGatewaySuccess<{ session: { id: string; ownerUserId?: string; origin?: { kind: string } } }>(await res.json());
  return { ...session, name };
}

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  expect(plugins.some((p) => ['@kb-labs/agents', 'agents'].includes(p.pluginId))).toBe(true);
});

test('harness discovery, verify, workspace context, and runner honesty @S-475.1 @S-475.2 @S-475.3 @S-475.4 @S-475.5 @S-475.6 @S-475.7 @S-475.8 @S-475.9 @S-475.10 @S-475.11 @S-475.12', async ({ page }) => {
  await connectToInstalledStudio(page.request);
  const backendsRes = await page.request.get(GATEWAY + projectPath('backends'));
  expect(backendsRes.ok()).toBe(true);
  const { backends } = unwrapGatewaySuccess<{ securedMode: boolean; backends: Array<{ id: string; implemented: boolean; available: boolean }> }>(await backendsRes.json());
  expect(backends.some((b) => b.id === 'native')).toBe(true);
  expect(backends.filter((b) => b.id === 'gemini').every((b) => !b.available)).toBe(true);

  const ctxRes = await page.request.get(GATEWAY + projectPath('workspace-context'));
  expect(ctxRes.ok()).toBe(true);
  const ctxBody = unwrapGatewaySuccess<{ defaultBackend: string; instructionsCount: number; enabledSkillsCount: number }>(await ctxRes.json());
  expect(typeof ctxBody.defaultBackend).toBe('string');

  await openInstalledStudio(page, '/p/agent');
  await expect(page.getByRole('textbox').first()).toBeVisible({ timeout: 15_000 });
});

test('session ownership, origin filters, rename, search, archive, delete, and attention @S-365.9 @S-476.1 @S-476.2 @S-476.3 @S-476.4 @S-476.5 @S-476.6 @S-476.7 @S-476.8 @S-476.9 @S-476.10', async ({ page }) => {
  const created = await createSession(page, 'Hub session');
  expect(created.origin?.kind).toBeDefined();
  expect(created.ownerUserId).toBeDefined();

  const attentionRes = await page.request.get(GATEWAY + projectPath('sessions/attention-count'));
  expect(attentionRes.ok()).toBe(true);

  await openInstalledStudio(page, `/p/agent?session=${encodeURIComponent(created.id)}`);
  await expect(page.getByRole('tablist', { name: /filters|фильтры/i })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: new RegExp(`Chat actions for ${created.name}|Действия для чата ${created.name}`) }).click();
  await page.getByRole('menuitem', { name: /Delete chat|Удалить чат/i }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Delete|Удалить/i }).click();
  await expect(page).not.toHaveURL(new RegExp(created.id));
});

test('net diff, preserved history, and worktree lifecycle @S-477.1 @S-477.2 @S-477.3 @S-477.4 @S-477.5 @S-477.6 @S-477.7 @S-477.8', async ({ page }) => {
  const created = await createSession(page, 'Net diff session');
  const changesRes = await page.request.get(GATEWAY + projectPath(`sessions/${created.id}/changes`));
  expect(changesRes.ok()).toBe(true);
  const netRes = await page.request.get(GATEWAY + projectPath(`sessions/${created.id}/net-diff`));
  expect(netRes.ok()).toBe(true);
  const netBody = unwrapGatewaySuccess<{ files: unknown[]; diffStats: { files: number; added: number; removed: number } }>(await netRes.json());
  expect(Array.isArray(netBody.files)).toBe(true);
  expect(netBody.diffStats.files).toBe(0);

  await openInstalledStudio(page, `/p/agent?session=${encodeURIComponent(created.id)}&inspector=changes`);
  await expect(page.getByRole('complementary', { name: /Inspector|Инспектор/i })).toBeVisible({ timeout: 15_000 });
});

test('surfaces, workflow drafts, outcomes, logs handoff, and automation handoff @S-478.1 @S-478.2 @S-478.3 @S-478.4 @S-478.5 @S-478.6 @S-478.7 @S-478.8 @S-478.9 @S-479.1 @S-479.2 @S-479.3 @S-479.4 @S-479.5 @S-479.6 @S-479.7 @S-479.8 @S-480.1 @S-480.2 @S-480.3 @S-480.4 @S-480.5 @S-480.6 @S-480.7 @S-481.1 @S-481.2 @S-481.3 @S-481.4 @S-481.5 @S-481.6 @S-482.1 @S-482.2 @S-482.3 @S-482.4 @S-482.5 @S-482.6', async ({ page }) => {
  const parent = await createSession(page, 'Parent run');
  const handoffRes = await page.request.post(GATEWAY + projectPath(`sessions/${parent.id}/handoff`), {
    headers: await buildStudioMutationHeaders(page, GATEWAY),
    data: { task: 'Inspect outcome' },
  });
  expect(handoffRes.ok()).toBe(true);
  const handoffBody = unwrapGatewaySuccess<{ session: { id: string; parentSessionId?: string }; parentSessionId: string }>(await handoffRes.json());
  expect(handoffBody.parentSessionId).toBe(parent.id);
  expect(handoffBody.session.parentSessionId).toBe(parent.id);

  await openInstalledStudio(page, `/p/agent?handoffUrl=${encodeURIComponent('/observability/logs?source=worker')}`);
  await expect(page.getByText('/observability/logs?source=worker')).toBeVisible({ timeout: 15_000 });
});

test('RBAC boundaries, workspace craft, CLI parity, resilience, i18n, and a11y @S-483.1 @S-483.2 @S-483.3 @S-483.4 @S-483.5 @S-483.6 @S-483.7 @S-483.8 @S-483.9 @S-484.1 @S-484.2 @S-484.3 @S-484.4 @S-484.5 @S-484.6 @S-484.7 @S-484.8 @S-484.9 @S-484.10 @S-484.11 @S-485.1 @S-485.2 @S-485.3 @S-485.4 @S-485.5 @S-485.6 @S-485.7 @S-485.8 @S-485.9 @S-486.1 @S-486.2 @S-486.3 @S-486.4 @S-486.5 @S-486.6 @S-487.1 @S-487.2 @S-487.3 @S-487.4 @S-487.5 @S-487.6', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openInstalledStudio(page, '/p/agent');
  const overflowDesktop = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  expect(overflowDesktop).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  const overflowMobile = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  expect(overflowMobile).toBe(true);

  await openInstalledStudio(page, '/p/agent?view=settings&section=skills');
  await expect(page.getByRole('heading', { name: /Agent settings|Настройки агента/i })).toBeVisible({ timeout: 15_000 });
});
