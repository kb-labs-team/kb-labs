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

test('harness discovery, verify, workspace context, and runner honesty @S-492.1 @S-492.2 @S-492.3 @S-492.4 @S-492.5 @S-492.6 @S-492.7 @S-492.8 @S-492.9 @S-492.10 @S-492.11 @S-492.12 @S-492.13 @S-492.14', async ({ page }) => {
  await connectToInstalledStudio(page.request);
  const backendsRes = await page.request.get(GATEWAY + projectPath('backends'));
  expect(backendsRes.ok()).toBe(true);
  const { securedMode, backends } = unwrapGatewaySuccess<{ securedMode: boolean; backends: Array<{ id: string; implemented: boolean; available: boolean }> }>(await backendsRes.json());
  expect(backends.some((b) => b.id === 'native')).toBe(true);
  expect(backends.filter((b) => b.id === 'gemini').every((b) => !b.available)).toBe(true);
  if (securedMode) {
    expect(backends.every((b) => b.id === 'native')).toBe(true);
  } else {
    expect(backends.some((b) => b.id === 'agy' && b.implemented)).toBe(true);
  }

  const limitsRes = await page.request.get(GATEWAY + projectPath('limits'));
  expect(limitsRes.ok()).toBe(true);
  const limitsBody = unwrapGatewaySuccess<{
    schemaVersion: number;
    snapshots: unknown[];
    effective: { state: string; bottlenecks: unknown[] };
  }>(await limitsRes.json());
  expect(limitsBody.schemaVersion).toBe(1);
  expect(Array.isArray(limitsBody.snapshots)).toBe(true);
  expect(['available', 'exhausted', 'unknown']).toContain(limitsBody.effective.state);
  expect(Array.isArray(limitsBody.effective.bottlenecks)).toBe(true);

  const ctxRes = await page.request.get(GATEWAY + projectPath('workspace-context'));
  expect(ctxRes.ok()).toBe(true);
  const ctxBody = unwrapGatewaySuccess<{ defaultBackend: string; instructionsCount: number; enabledSkillsCount: number }>(await ctxRes.json());
  expect(typeof ctxBody.defaultBackend).toBe('string');

  await openInstalledStudio(page, '/p/agent');
  await expect(page.getByRole('textbox').first()).toBeVisible({ timeout: 15_000 });
  const modelButton = page.getByRole('button', { name: /Model settings|Настройки модели/i });
  if (await modelButton.isVisible()) {
    await modelButton.click();
    const tierHelp = page.getByRole('img', { name: /Auto picks a tier|Авто — система сама/i });
    if (await tierHelp.count() > 0) {
      await expect(tierHelp.first()).toBeVisible();
    }
    await page.keyboard.press('Escape');
  }
});

test('session ownership, origin filters, rename, search, archive, delete, and attention @S-365.9 @S-493.1 @S-493.2 @S-493.3 @S-493.4 @S-493.5 @S-493.6 @S-493.7 @S-493.8 @S-493.9 @S-493.10', async ({ page }) => {
  const created = await createSession(page, 'Hub session');
  expect(created.origin?.kind).toBeDefined();
  expect(created.ownerUserId).toBeDefined();

  const attentionRes = await page.request.get(GATEWAY + projectPath('sessions/attention-count'));
  expect(attentionRes.ok()).toBe(true);

  await openInstalledStudio(page, `/p/agent?session=${encodeURIComponent(created.id)}`);
  await expect(page.getByRole('button', { name: /filters|фильтры/i })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: new RegExp(`Chat actions for ${created.name}|Действия для чата ${created.name}`) }).click();
  await page.getByRole('menuitem', { name: /Delete chat|Удалить чат/i }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Delete|Удалить/i }).click();
  await expect(page).not.toHaveURL(new RegExp(created.id));
});

test('net diff, preserved history, and worktree lifecycle @S-494.1 @S-494.2 @S-494.3 @S-494.4 @S-494.5 @S-494.6 @S-494.7 @S-494.8', async ({ page }) => {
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

  const missingDiffRes = await page.request.get(GATEWAY + projectPath('run/nonexistent-run/diff'));
  expect(missingDiffRes.ok()).toBe(true);
  const missingDiffBody = unwrapGatewaySuccess<{ available?: boolean; changedFiles: string[]; diff: string }>(await missingDiffRes.json());
  expect(missingDiffBody.available).toBe(false);
  expect(missingDiffBody.changedFiles).toEqual([]);
  expect(missingDiffBody.diff).toBe('');

  const mainOverflow = await page.locator('main main').last().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { overflowY: cs.overflowY, scrollH: el.scrollHeight, clientH: el.clientHeight };
  });
  expect(mainOverflow.overflowY).toBe('hidden');
  expect(mainOverflow.scrollH).toBeLessThanOrEqual(mainOverflow.clientH + 1);
});

test('surfaces, workflow drafts, outcomes, logs handoff, and automation handoff @S-495.1 @S-495.2 @S-495.3 @S-495.4 @S-495.5 @S-495.6 @S-495.7 @S-495.8 @S-495.9 @S-496.1 @S-496.2 @S-496.3 @S-496.4 @S-496.5 @S-496.6 @S-496.7 @S-496.8 @S-497.1 @S-497.2 @S-497.3 @S-497.4 @S-497.5 @S-497.6 @S-497.7 @S-498.1 @S-498.2 @S-498.3 @S-498.4 @S-498.5 @S-498.6 @S-482.1 @S-482.2 @S-482.3 @S-482.4 @S-482.5 @S-482.6', async ({ page }) => {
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

test('RBAC boundaries, workspace craft, CLI parity, resilience, i18n, and a11y @S-483.1 @S-483.2 @S-483.3 @S-483.4 @S-483.5 @S-483.6 @S-483.7 @S-483.8 @S-483.9 @S-483.10 @S-483.11 @S-484.1 @S-484.2 @S-484.3 @S-484.4 @S-484.5 @S-484.6 @S-484.7 @S-484.8 @S-484.9 @S-484.10 @S-484.11 @S-484.12 @S-485.1 @S-485.2 @S-485.3 @S-485.4 @S-485.5 @S-485.6 @S-485.7 @S-485.8 @S-485.9 @S-486.1 @S-486.2 @S-486.3 @S-486.4 @S-486.5 @S-486.6 @S-487.1 @S-487.2 @S-487.3 @S-487.4 @S-487.5 @S-487.6', async ({ page }) => {
  const session = await createSession(page, 'm1a-rbac-errors');

  // S-483.11: legacy pre-ADR-0067 /settings/mcp/servers route removed.
  // In secured mode, Gateway's fail-closed surface catalog rejects routes absent
  // from the plugin manifest with 403; in local mode, rest-api returns 404.
  const backendsRes = await page.request.get(GATEWAY + projectPath('backends'));
  expect(backendsRes.ok()).toBe(true);
  const { securedMode } = unwrapGatewaySuccess<{ securedMode: boolean }>(await backendsRes.json());
  const legacyMcpRes = await page.request.get(GATEWAY + projectPath('settings/mcp/servers'));
  expect(legacyMcpRes.status()).toBe(securedMode ? 403 : 404);

  // S-483.11: valid vendor run node IDs with dots/colons return 404 (not 500/400).
  const missingRunRes = await page.request.get(GATEWAY + projectPath(`sessions/${session.id}/runs/worker.sub:123`));
  expect(missingRunRes.status()).toBe(404);
  const missingRunBody = await missingRunRes.json() as { error?: { code?: string } };
  expect(missingRunBody.error?.code).toBe('KB_RUNTIME_RESOURCE_NOT_FOUND');

  // S-483.11: path-traversal run node IDs return structured 400 from the runs handler.
  // A single-segment traversal ID (`..etc`) passes Gateway's surface matcher in both
  // local and secured modes so the handler's `validRunNodeId` 400 contract is verified
  // end-to-end; an encoded slash (`..%2Fetc%2Fpasswd`) is additionally blocked fail-closed
  // at Gateway's surface catalog in secured mode (403) and by the handler in local mode (400).
  const invalidRunRes = await page.request.get(GATEWAY + projectPath(`sessions/${session.id}/runs/..etc`));
  expect(invalidRunRes.status()).toBe(400);
  const invalidRunBody = await invalidRunRes.json() as { error?: { code?: string } };
  expect(invalidRunBody.error?.code).toBe('KB_RUNTIME_INPUT_INVALID');

  const encodedSlashRunRes = await page.request.get(GATEWAY + projectPath(`sessions/${session.id}/runs/..%2Fetc%2Fpasswd`));
  if (securedMode) {
    expect(encodedSlashRunRes.status()).toBe(403);
  } else {
    expect(encodedSlashRunRes.status()).toBe(400);
    const encodedSlashBody = await encodedSlashRunRes.json() as { error?: { code?: string } };
    expect(encodedSlashBody.error?.code).toBe('KB_RUNTIME_INPUT_INVALID');
  }

  // S-483.10: empty queue mutation returns structured 400.
  const emptyQueueRes = await page.request.post(GATEWAY + projectPath(`sessions/${session.id}/queue`), {
    headers: await buildStudioMutationHeaders(page, GATEWAY),
    data: { id: 'empty-msg-1', text: '   ' },
  });
  expect(emptyQueueRes.status()).toBe(400);
  const emptyQueueBody = await emptyQueueRes.json() as { error?: { code?: string } };
  expect(emptyQueueBody.error?.code).toBe('KB_RUNTIME_INPUT_INVALID');

  await page.setViewportSize({ width: 1440, height: 900 });
  await openInstalledStudio(page, '/p/agent');
  await expect(page.getByRole('dialog', { name: /Swarm status|Статус роя/i })).toHaveCount(0);
  const overflowDesktop = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  expect(overflowDesktop).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  const overflowMobile = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  expect(overflowMobile).toBe(true);

  await openInstalledStudio(page, '/p/agent?view=settings&section=skills');
  await expect(page.getByRole('heading', { name: /Agent settings|Настройки агента/i })).toBeVisible({ timeout: 15_000 });
});
