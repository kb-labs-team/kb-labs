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

test('lazy @kb-labs/sdk/studio-code ships zero WASM and renders responsive Agents inspector @S-506.1 @S-506.2 @S-506.3 @S-506.4 @S-506.5', async ({ page, request }) => {
  const plugins = await readStudioRegistry(request);
  expect(plugins.some((p) => ['@kb-labs/agents', 'agents'].includes(p.pluginId))).toBe(true);

  const wasmRequests: string[] = [];
  const pageErrors: string[] = [];
  page.on('response', (res) => {
    if (/\.wasm(\?|$)/i.test(res.url())) {
      wasmRequests.push(res.url());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  await connectToInstalledStudio(page.request);
  const name = `studio-code-check-${randomUUID().slice(0, 8)}`;
  const createRes = await page.request.post(GATEWAY + projectPath('sessions'), {
    headers: await buildStudioMutationHeaders(page, GATEWAY),
    data: { name, agentId: 'orchestrator' },
  });
  expect(createRes.ok(), `create session ${name}`).toBe(true);
  const { session } = unwrapGatewaySuccess<{ session: { id: string } }>(await createRes.json());

  await page.setViewportSize({ width: 1440, height: 900 });
  await openInstalledStudio(page, `/p/agent?session=${encodeURIComponent(session.id)}&inspector=changes`);
  await expect(page.getByRole('tab', { name: /Changes|Изменения/i })).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  expect(wasmRequests).toEqual([]);
  expect(pageErrors).toEqual([]);
});
