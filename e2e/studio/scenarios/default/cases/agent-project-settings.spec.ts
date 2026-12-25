import { test, expect, type Page } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

async function settingsFixture(page: Page, failTest = false, largeCatalog = false) {
  const skills = [{ name: 'review', description: 'Review project changes', enabled: true, source: '.agents/skills/review/SKILL.md', tokenEstimate: 30, content: '---\nname: review\ndescription: Review project changes\n---\n# Review guide\n\nCheck **tests**.' }];
  const files = [{ path: 'AGENTS.md', exists: true, tokenEstimate: 15 }, { path: 'src/AGENTS.md', exists: true, tokenEstimate: 10 }];
  const contents: Record<string, string> = { 'AGENTS.md': 'Root instructions', 'src/AGENTS.md': '# Source instructions\n\nUse **tests**.' };
  const servers: Array<{ id: string; name: string; transport: string; command?: string; enabled: boolean; allowedTools: string[] }> = [];
  const writes: string[] = [];
  const pending = new Set(['proposal-1', 'proposal-2']);
  await page.route(/\/plugins\/agents\//, async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const body = req.postDataJSON() as Record<string, unknown> | null;
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat', agentId: 'orchestrator', runCount: 0 }], total: 1 } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    if (path.endsWith('/settings')) return route.fulfill({ json: { modelSettings: { tier: 'auto', effort: 'default' } } });
    if (path.endsWith('/skills')) return route.fulfill({ json: { skills } });
    if (path.endsWith('/skills/review')) {
      if (req.method() === 'PUT') { skills[0]!.enabled = Boolean(body?.enabled); writes.push('skill'); }
      return route.fulfill({ json: { skill: skills[0] } });
    }
    if (path.endsWith('/instructions')) return route.fulfill({ json: { files } });
    if (path.endsWith('/instructions/file')) {
      if (req.method() === 'PUT') {
        contents[String(body?.path)] = String(body?.content);
        writes.push('instruction');
        return route.fulfill({ json: { path: body?.path, content: body?.content, exists: true, tokenEstimate: 15 } });
      }
      const file = url.searchParams.get('path') ?? 'AGENTS.md';
      return route.fulfill({ json: { path: file, content: contents[file], exists: true, tokenEstimate: 15 } });
    }
    if (path.endsWith('/instructions/effective')) return route.fulfill({ json: { content: '# Effective instructions\n\n' + contents['src/AGENTS.md'], files, tokenEstimate: 25 } });
    if (path.endsWith('/mcp/servers')) {
      if (req.method() === 'PUT') {
        const config = body?.config as typeof servers[number];
        const index = servers.findIndex(server => server.id === config.id);
        if (index >= 0) { servers[index] = config; } else { servers.push(config); }
        writes.push('server');
      }
      return route.fulfill({ json: { servers } });
    }
    if (path.endsWith('/mcp/test')) {
      if (failTest) return route.fulfill({ status: 503, json: { ok: false, error: { message: 'Server unavailable' } } });
      const tools = largeCatalog
        ? Array.from({ length: 196 }, (_, index) => ({ name: 'tool-' + String(index).padStart(3, '0'), description: 'Catalog tool ' + index, inputSchema: {}, definitionTokens: 40 }))
        : [{ name: 'search', description: 'Search files', inputSchema: {}, definitionTokens: 40 }];
      return route.fulfill({ json: { discovery: { serverId: 'search', tools, definitionTokens: tools.length * 40 } } });
    }
    if (path.endsWith('/mcp/proposals/proposal-1/decline')) { pending.delete('proposal-1'); writes.push('decline'); return route.fulfill({ json: { ok: true, data: { proposal: { status: 'declined' } } } }); }
    if (path.endsWith('/mcp/proposals/proposal-2/approve')) { pending.delete('proposal-2'); writes.push('approve'); return route.fulfill({ json: { ok: true, data: { proposal: { status: 'approved' } } } }); }
    if (path.endsWith('/mcp/proposals')) return route.fulfill({ json: { ok: true, data: { proposals: [...pending].map(id => ({
      id, sessionId: 'chat-a', operation: 'add', serverId: 'search', status: 'pending', createdAt: '2026-12-15T10:00:00Z',
      config: { id: 'search', name: id === 'proposal-1' ? 'First server' : 'Search server', transport: 'stdio', command: 'search-server', enabled: true, allowedTools: largeCatalog ? Array.from({ length: 196 }, (_, index) => 'tool-' + String(index).padStart(3, '0')) : [] },
    })) } } });
    return route.fulfill({ json: {} });
  });
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  return { writes, servers, contents };
}

test('project settings preserves the draft and exposes skills autocomplete @S-374.1 @S-374.2', async ({ page }) => {
  await settingsFixture(page);
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Draft ');
  await page.getByRole('button', { name: 'Agent settings' }).click();
  await expect(page.getByRole('heading', { name: 'Agent settings' })).toBeVisible();
  await expect(page.getByText('Review project changes')).toBeVisible();
  await page.getByRole('button', { name: 'View skill review' }).click();
  const skillDialog = page.getByRole('dialog', { name: /review/i });
  await expect(skillDialog).toBeVisible();
  await expect(skillDialog.getByRole('heading', { name: 'Review guide' })).toBeVisible();
  await expect(skillDialog.locator('strong', { hasText: 'tests' })).toBeVisible();
  await expect(skillDialog.getByText('description: Review project changes')).toHaveCount(0);
  await expect.poll(() => skillDialog.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(skillDialog).toBeHidden();
  const toggle = page.getByRole('switch', { name: 'Enable review' });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await page.getByRole('button', { name: 'Back to chat' }).click();
  await expect(composer).toHaveValue('Draft ');
  await composer.fill('Use $');
  await page.getByRole('option', { name: /review/ }).click();
  await expect(composer).toHaveValue('Use $review ');
});

test('MCP configuration can be tested and inspected @S-374.3', async ({ page }) => {
  const saved: Array<{ id: string; allowedTools: string[] }> = [];
  await page.route(/\/api\/v1\/platform\/mcp\/servers/, async route => {
    const req = route.request();
    if (req.method() === 'PUT') {
      const body = req.postDataJSON() as { config: { id: string; allowedTools: string[] } };
      const idx = saved.findIndex(s => s.id === body.config.id);
      if (idx >= 0) saved[idx] = body.config; else saved.push(body.config);
      return route.fulfill({ json: { ok: true, data: { scope: 'project', server: body.config } } });
    }
    return route.fulfill({ json: { ok: true, data: { scope: 'project', servers: saved, inheritedPlatformServers: [], effectiveServers: saved.map(s => ({ ...s, source: 'project' })), securedMode: false, mcpAuthRequired: false, canMintTokens: true } } });
  });
  await page.route(/\/api\/v1\/platform\/mcp\/test/, async route => route.fulfill({
    json: { ok: true, data: { discovery: { serverId: 'search', tools: [{ name: 'search', description: 'Search files', inputSchema: {}, definitionTokens: 40 }], definitionTokens: 40 } } },
  }));
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  await page.getByRole('button', { name: 'Add server' }).click();
  await page.getByPlaceholder('Linear').fill('Search server');
  await page.getByPlaceholder('linear').fill('search');
  await page.getByPlaceholder('npx').fill('search-server');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await page.getByRole('button', { name: 'Confirm connection' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByText(/40.*tokens/i)).toBeVisible();
  await page.getByRole('checkbox', { name: 'search' }).check();
  await page.getByRole('button', { name: 'Save server' }).click();
  await expect(page.getByText('Search server', { exact: true })).toBeVisible();
  expect(saved[0]?.allowedTools).toEqual(['search']);
});

test('instructions show effective paths and can be edited @S-374.5', async ({ page }) => {
  const fixture = await settingsFixture(page);
  await page.getByRole('button', { name: 'Agent settings' }).click();
  await page.getByRole('tab', { name: 'Instructions' }).click();
  await page.getByRole('button', { name: 'src/AGENTS.md', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Source instructions' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByLabel('Instruction content');
  await expect(editor).toHaveValue('# Source instructions\n\nUse **tests**.');
  await expect(page.getByRole('button', { name: 'AGENTS.md', exact: true })).toBeDisabled();
  await editor.fill('# Updated instructions\n\nUse **checks**.');
  await page.getByText('Preview', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Updated instructions' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Source instructions' })).toBeVisible();
  expect(fixture.writes).not.toContain('instruction');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(editor).toHaveValue('# Source instructions\n\nUse **tests**.');
  await editor.fill('# Updated instructions\n\nUse **checks**.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fixture.contents['src/AGENTS.md']).toBe('# Updated instructions\n\nUse **checks**.');
  await expect(page.getByRole('heading', { name: 'Updated instructions' })).toBeVisible();
  await page.getByRole('button', { name: 'Effective instructions' }).click();
  await expect(page.getByText(/25.*tokens/i)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Effective instructions' })).toBeVisible();
});

test('connection failures are visible and saving does not connect @S-374.3', async ({ page }) => {
  const writes: string[] = [];
  await page.route(/\/api\/v1\/platform\/mcp\/servers/, async route => {
    if (route.request().method() === 'PUT') {
      writes.push('server');
      const body = route.request().postDataJSON() as { config: Record<string, unknown> };
      return route.fulfill({ json: { ok: true, data: { scope: 'project', server: body.config } } });
    }
    return route.fulfill({ json: { ok: true, data: { scope: 'project', servers: [], inheritedPlatformServers: [], effectiveServers: [], securedMode: false, mcpAuthRequired: false, canMintTokens: true } } });
  });
  await page.route(/\/api\/v1\/platform\/mcp\/test/, async route => route.fulfill({
    status: 503,
    json: { ok: false, error: { code: 'KB_RUNTIME_EXTERNAL_FAILURE', message: 'Server unavailable' } },
  }));
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  await page.getByRole('button', { name: 'Add server' }).click();
  await page.getByPlaceholder('Linear').fill('Offline server');
  await page.getByPlaceholder('linear').fill('offline');
  await page.getByPlaceholder('npx').fill('offline-server');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await page.getByRole('button', { name: 'Confirm connection' }).click();
  await expect(page.getByText(/Connection failed|Server unavailable/)).toBeVisible();
  expect(writes).not.toContain('server');
  await page.getByRole('button', { name: 'Save server' }).click();
  await expect.poll(() => writes).toContain('server');
});

test('agent MCP proposals require a human decision @S-374.4', async ({ page }) => {
  const fixture = await settingsFixture(page);
  await expect(page.getByText('add MCP server · First server', { exact: true })).toBeVisible();
  expect(fixture.writes).not.toContain('server');
  await page.getByRole('button', { name: 'Decline change' }).first().click();
  await expect(page.getByText('add MCP server · First server', { exact: true })).toBeHidden();
  expect(fixture.writes).toContain('decline');
  await page.getByRole('button', { name: 'Confirm change' }).click();
  expect(fixture.writes).toContain('approve');
});

test('settings stay scoped to the selected project @S-374.1', async ({ page }) => {
  const projectA = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID;
  const projectB = process.env.KB_STUDIO_PROJECT_B_ID;
  const nameA = process.env.KB_STUDIO_PROJECT_A_NAME;
  const nameB = process.env.KB_STUDIO_PROJECT_B_NAME;
  test.skip(!projectA || !projectB || !nameA || !nameB, 'Requires two registered Studio journey projects');
  await settingsFixture(page);
  await page.route(/\/settings\/skills(?:\?|$)/, async route => {
    const isB = route.request().url().includes(encodeURIComponent(projectB!));
    return route.fulfill({ json: { skills: [{
      name: isB ? 'project-b' : 'project-a', description: isB ? 'Project B skill' : 'Project A skill',
      enabled: true, source: '.agents/skills/project/SKILL.md', tokenEstimate: 10,
    }] } });
  });
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Draft in project A');
  const settings = page.getByRole('button', { name: 'Agent settings' });
  await settings.click();
  await expect(settings).toHaveAttribute('aria-current', 'page');
  const project = page.getByRole('button', { name: /Active project:/ });
  await project.click();
  await page.getByRole('menuitem', { name: nameB!, exact: true }).click();
  await settings.click();
  await expect(page.getByText('Project B skill')).toBeVisible();
  await expect(page.getByText('Project A skill')).toHaveCount(0);
  await project.click();
  await page.getByRole('menuitem', { name: nameA!, exact: true }).click();
  await settings.click();
  await expect(page.getByText('Project A skill')).toBeVisible();
  await page.getByRole('button', { name: 'Back to chat' }).focus();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'First chat', exact: true }).click();
  await expect(composer).toHaveValue('Draft in project A');
});

test('large MCP catalogs can be filtered and selected without rendering every tool @S-374.3', async ({ page }) => {
  const saved: Array<{ allowedTools: string[] }> = [];
  const tools = Array.from({ length: 196 }, (_, index) => ({
    name: 'tool-' + String(index).padStart(3, '0'),
    description: 'Catalog tool ' + index,
    inputSchema: {},
    definitionTokens: 40,
  }));
  await page.route(/\/api\/v1\/platform\/mcp\/servers/, async route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as { config: { allowedTools: string[] } };
      saved.push(body.config);
      return route.fulfill({ json: { ok: true, data: { scope: 'project', server: body.config } } });
    }
    return route.fulfill({ json: { ok: true, data: { scope: 'project', servers: [], inheritedPlatformServers: [], effectiveServers: [], securedMode: false, mcpAuthRequired: false, canMintTokens: true } } });
  });
  await page.route(/\/api\/v1\/platform\/mcp\/test/, async route => route.fulfill({
    json: { ok: true, data: { discovery: { serverId: 'large', tools, definitionTokens: tools.length * 40 } } },
  }));
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  await page.getByRole('button', { name: 'Add server' }).click();
  await page.getByPlaceholder('Linear').fill('Large server');
  await page.getByPlaceholder('linear').fill('large');
  await page.getByPlaceholder('npx').fill('catalog-server');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await page.getByRole('button', { name: 'Confirm connection' }).click();
  await expect(page.getByText(/0 \/ 196 selected/)).toBeVisible();
  expect(await page.getByRole('checkbox').count()).toBeLessThan(196);
  await page.getByPlaceholder('Filter discovered tools…').fill('tool-195');
  await page.getByRole('checkbox', { name: 'tool-195' }).check();
  await expect(page.getByText(/1 \/ 196 selected/)).toBeVisible();
  await page.getByRole('button', { name: 'Save server' }).click();
  await expect.poll(() => saved[0]?.allowedTools).toEqual(['tool-195']);
});

test('large proposal scope can be inspected before approval @S-374.4', async ({ page }) => {
  const fixture = await settingsFixture(page, false, true);
  await page.getByText('View all 196 allowed tools').first().click();
  await page.getByPlaceholder('Filter allowed tools').first().fill('tool-195');
  await expect(page.getByText('tool-195', { exact: true }).first()).toBeVisible();
  expect(fixture.writes).not.toContain('approve');
});

test('settings scroll at the edge of the workspace @S-374.7', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 600 });
  await page.route(/\/api\/v1\/platform\/mcp\/servers/, async route =>
    route.fulfill({ json: { ok: true, data: { scope: 'project', servers: [], inheritedPlatformServers: [], effectiveServers: [], securedMode: false, mcpAuthRequired: false, canMintTokens: true } } }),
  );
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  await page.getByRole('button', { name: 'Add server' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByPlaceholder('Linear')).toBeVisible();
  await page.getByRole('button', { name: 'Save server' }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: 'Save server' })).toBeVisible();
});
