import { test, expect } from '@playwright/test';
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

test('Right Inspector v2 file/git-diff API boundaries and width/tab experience @S-507.1 @S-507.2 @S-507.3 @S-507.4 @S-507.5', async ({ page, request }) => {
  const plugins = await readStudioRegistry(request);
  expect(plugins.some((p) => ['@kb-labs/agents', 'agents'].includes(p.pluginId))).toBe(true);

  await connectToInstalledStudio(page.request);
  const name = `inspector-v2-${randomUUID().slice(0, 8)}`;
  const createRes = await page.request.post(GATEWAY + projectPath('sessions'), {
    headers: await buildStudioMutationHeaders(page, GATEWAY),
    data: { name, agentId: 'orchestrator' },
  });
  expect(createRes.ok(), `create session ${name}`).toBe(true);
  const { session } = unwrapGatewaySuccess<{ session: { id: string } }>(await createRes.json());

  // S-507.1: Secret files and traversal attempts fail closed.
  const secretRes = await page.request.get(GATEWAY + projectPath(`sessions/${encodeURIComponent(session.id)}/file?path=.env`));
  expect(secretRes.status()).toBe(403);
  const travRes = await page.request.get(GATEWAY + projectPath(`sessions/${encodeURIComponent(session.id)}/file?path=../etc/passwd`));
  expect([400, 403]).toContain(travRes.status());

  // S-507.2: Workspace files list responds cleanly without secret files.
  const filesRes = await page.request.get(GATEWAY + projectPath(`sessions/${encodeURIComponent(session.id)}/files?limit=50`));
  expect(filesRes.ok()).toBe(true);
  const filesPayload = unwrapGatewaySuccess<{ files: Array<{ path: string }> }>(await filesRes.json());
  expect(filesPayload.files.some((f) => f.path === '.env')).toBe(false);

  // S-507.3: Working-tree git-diff endpoint responds cleanly.
  const diffRes = await page.request.get(GATEWAY + projectPath(`sessions/${encodeURIComponent(session.id)}/git-diff`));
  expect(diffRes.ok()).toBe(true);

  // S-507.4 / S-507.5: Desktop inspector opens, toggles width, and has zero horizontal overflow.
  await page.setViewportSize({ width: 1440, height: 900 });
  await openInstalledStudio(page, `/p/agent?session=${encodeURIComponent(session.id)}&inspector=changes`);
  await expect(page.getByRole('tab', { name: /Changes|Изменения/i })).toBeVisible({ timeout: 15_000 });
  const expandBtn = page.getByRole('button', { name: /Expand inspector width|Расширить инспектор/i });
  await expect(expandBtn).toBeVisible();
  await expandBtn.click();
  await expect(page.getByRole('button', { name: /Collapse inspector width|Сузить инспектор/i })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
