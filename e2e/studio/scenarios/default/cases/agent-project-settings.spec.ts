import { test, expect } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

const liveAgent = process.env.KB_TEST_LIVE_AGENT === '1';

test.beforeEach(async ({ request }) => {
  test.skip(!liveAgent, 'Requires KB_TEST_LIVE_AGENT=1 and a prepared live Agents project');
  const plugins = await readStudioRegistry(request);
  expect(plugins.some(plugin => plugin.pluginId === '@kb-labs/agents' || plugin.pluginId === 'agents'),
    'Expected @kb-labs/agents to be installed in the live Studio registry').toBe(true);
});

test('live project settings preserve the chat draft and expose project tabs @S-374.1', async ({ page }) => {
  await openInstalledStudio(page, '/p/agent');
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Draft kept while inspecting settings');
  await page.getByRole('button', { name: 'Agent settings' }).click();
  await expect(page.getByRole('heading', { name: 'Agent settings' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Runners' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Skills' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Instructions' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Commands' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Personal MCP servers/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Platform MCP/i })).toBeVisible();
  await page.getByRole('button', { name: 'Back to chat' }).click();
  await expect(composer).toHaveValue('Draft kept while inspecting settings');
});

test('live project skill content renders as Markdown and the availability toggle is reversible @S-374.2', async ({ page }) => {
  await openInstalledStudio(page, '/p/agent');
  await page.getByRole('button', { name: 'Agent settings' }).click();
  const review = page.getByRole('button', { name: 'View skill review' });
  await expect(review, 'The prepared live project must include the review skill').toBeVisible();
  await review.click();
  const dialog = page.getByRole('dialog', { name: /review/i });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Review guide' })).toBeVisible();
  await expect(dialog.getByText('description: Review project changes')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  const toggle = page.getByRole('switch', { name: 'Enable review' });
  await expect(toggle, 'The prepared review skill must start enabled').toBeChecked();
  await toggle.click();
  try {
    await expect(toggle).not.toBeChecked();
  } finally {
    await toggle.click();
    await expect(toggle).toBeChecked();
  }
  await page.getByRole('button', { name: 'Back to chat' }).click();
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Use $');
  const skillOption = page.getByRole('option', { name: /review/ });
  await expect(skillOption).toBeVisible();
  await skillOption.click();
  await expect(composer).toHaveValue('Use $review ');
});

test('live nested instructions support preview, cancel, save and restoration @S-374.5', async ({ page }) => {
  await openInstalledStudio(page, '/p/agent');
  await page.getByRole('button', { name: 'Agent settings' }).click();
  await page.getByRole('tab', { name: 'Instructions' }).click();
  const file = page.getByRole('button', { name: 'src/AGENTS.md', exact: true });
  await expect(file, 'The prepared live project must include src/AGENTS.md').toBeVisible();
  await file.click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByLabel('Instruction content');
  const original = await editor.inputValue();
  const temporary = `${original}\n\n# Temporary Studio verification.`;
  try {
    await editor.fill(temporary);
    await page.getByText('Preview', { exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Temporary Studio verification.' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editor).toHaveValue(original);
    await editor.fill(temporary);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Temporary Studio verification.' })).toBeVisible();
  } finally {
    const activeEditor = page.getByLabel('Instruction content');
    if (await activeEditor.count()) {
      await activeEditor.fill(original);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
    } else {
      const edit = page.getByRole('button', { name: 'Edit', exact: true });
      if (await edit.count()) {
        await edit.click();
        await page.getByLabel('Instruction content').fill(original);
        await page.getByRole('button', { name: 'Save', exact: true }).click();
      }
    }
    await expect(page.getByRole('heading', { name: 'Temporary Studio verification.' })).toHaveCount(0);
  }
});

test('live MCP settings expose transport configuration and connection testing @S-374.3', async ({ page }) => {
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  await page.getByRole('button', { name: 'Add server' }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toContainText('Add MCP server');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('#mcp-server-transport')).toBeAttached();
  await drawer.getByRole('button', { name: 'Test connection' }).click();
  await expect(drawer.getByText('Provide a server name and valid ID.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm connection' })).toHaveCount(0);
  await expect(drawer.getByRole('button', { name: 'Save server' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(drawer).toBeHidden();
});

test('live pending MCP proposals wait for an explicit human decision @S-374.4', async ({ page }) => {
  const declineName = process.env.KB_LIVE_MCP_DECLINE_PROPOSAL_NAME;
  const confirmName = process.env.KB_LIVE_MCP_CONFIRM_PROPOSAL_NAME;
  test.skip(!declineName || !confirmName, 'Requires pre-provisioned disposable pending MCP proposals for decline and confirmation');
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  const proposals = page.getByRole('region', { name: 'Pending MCP proposals' });
  await expect(proposals).toBeVisible();
  const declinedProposal = proposals.getByText(declineName!, { exact: true });
  const confirmedProposal = proposals.getByText(confirmName!, { exact: true });
  await expect(declinedProposal).toBeVisible();
  await expect(confirmedProposal).toBeVisible();
  await declinedProposal.locator('xpath=ancestor::li').getByRole('button', { name: 'Decline' }).click();
  await expect(declinedProposal).toBeHidden();
  await confirmedProposal.locator('xpath=ancestor::li').getByRole('button', { name: 'Approve' }).click();
  await expect(confirmedProposal).toBeHidden();
});

test('live MCP settings keep the full form reachable at a short viewport @S-374.7', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 600 });
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  await expect(page.getByRole('heading', { name: 'MCP servers' })).toBeVisible();
  await page.getByRole('button', { name: 'Add server' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByPlaceholder('Linear', { exact: true })).toBeVisible();
  const save = page.getByRole('button', { name: 'Save server' });
  await save.scrollIntoViewIfNeeded();
  await expect(save).toBeInViewport();
});

test('MCP connection confirmation is actionable above the editor and explains required access @S-374.17 @S-374.18', async ({ page }) => {
  const projectId = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID;
  test.skip(!projectId || process.env.KB_ACCESS_MODE === 'secured', 'Requires an installed local project with default MCP authentication');
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  const endpoint = new URL('/api/v1/projects/' + encodeURIComponent(projectId!) + '/mcp', page.url()).href;
  await page.getByRole('button', { name: 'Add server' }).click();
  const editor = page.getByRole('dialog').filter({ hasText: 'Add MCP server' });
  await editor.getByPlaceholder('Linear', { exact: true }).fill('Connection test');
  await editor.getByPlaceholder('linear', { exact: true }).fill('connection-test');
  await editor.getByText('Stdio (local)', { exact: true }).click();
  await page.getByText('Streamable HTTP', { exact: true }).filter({ visible: true }).click();
  await editor.getByLabel('Endpoint URL').fill(endpoint);
  await editor.getByRole('button', { name: 'Test connection' }).click();
  const confirmation = page.getByRole('dialog', { name: 'Test this MCP connection?' });
  await expect(confirmation).toBeVisible();
  const testRequests: string[] = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname === '/api/v1/platform/mcp/test' && req.method() === 'POST') testRequests.push(req.url());
  });
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirmation).toBeHidden();
  expect(testRequests).toHaveLength(0);
  await expect(editor.getByLabel('Endpoint URL')).toHaveValue(endpoint);
  await editor.getByRole('button', { name: 'Test connection' }).click();
  const response = page.waitForResponse(res => new URL(res.url()).pathname === '/api/v1/platform/mcp/test' && res.request().method() === 'POST');
  await confirmation.getByRole('button', { name: 'Confirm connection' }).click();
  expect((await response).status()).toBe(503);
  expect(testRequests).toHaveLength(1);
  await expect(editor).toContainText('MCP server requires authorization');
  await expect(editor.getByLabel('Endpoint URL')).toHaveValue(endpoint);
  await expect(page.getByRole('button', { name: /Active project:/ })).toBeVisible();
});

test('live MCP discovery filters a large catalog before saving @S-374.3', async ({ page }) => {
  const endpoint = process.env.KB_LIVE_LARGE_MCP_URL;
  test.skip(!endpoint, 'Requires a disposable large-catalog MCP endpoint');
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  await page.getByRole('button', { name: 'Add server' }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByPlaceholder('Linear', { exact: true }).fill('Live catalog');
  await drawer.getByPlaceholder('linear', { exact: true }).fill('live-catalog');
  await drawer.getByText('Stdio (local)', { exact: true }).click();
  await page.getByRole('option', { name: 'Streamable HTTP' }).click();
  await drawer.getByLabel('Endpoint URL').fill(endpoint!);
  await drawer.getByRole('button', { name: 'Test connection' }).click();
  await page.getByRole('button', { name: 'Confirm connection' }).click();
  const filter = drawer.getByPlaceholder('Filter discovered tools…');
  await expect(filter).toBeVisible({ timeout: 20000 });
  const tools = drawer.getByRole('listitem').getByRole('checkbox');
  const first = await tools.first().getAttribute('aria-label');
  expect(first).toBeTruthy();
  await filter.fill(first!);
  const choice = drawer.getByRole('checkbox', { name: first!, exact: true });
  await choice.click();
  await expect(choice).toBeChecked();
  await expect(drawer.getByText(/1 \/ [0-9]+ selected/)).toBeVisible();
  await drawer.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(drawer).toBeHidden();
});

test('built-in MCP search exposes the workflow schema without executing the tool @S-374.8', async ({ page }) => {
  test.skip(!process.env.KB_LIVE_LARGE_MCP_URL, 'Requires the prepared large KB Labs catalog with a stale built-in endpoint');
  test.setTimeout(120000);
  await openInstalledStudio(page, '/p/agent');
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Use only the KB Labs MCP search tool to find workflow__workflow_runs_list by name and description. Report its parameters without calling it.');
  await composer.press('Enter');
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(2, { timeout: 90000 });
  await page.getByRole('button', { name: /\d+ actions?\b/ }).click();
  await expect(page.getByRole('button', { name: /List workflow runs.*KB Labs/ })).toHaveCount(0);
  await page.getByRole('button', { name: /Search tools.*KB Labs/ }).first().click();
  await expect(page.getByText('List workflow runs', { exact: true }).first()).toBeVisible();
  await page.getByText('Technical details', { exact: true }).first().click();
  await expect(page.getByText(/inputSchema/).first()).toBeVisible();
});

test('bind scoped built-in access without disclosing a token @S-374.19 @S-374.11', async ({ page }) => {
  test.skip(process.env.KB_TEST_BUILTIN_BINDING !== '1' || process.env.KB_ACCESS_MODE !== 'local',
    'Requires a disposable authenticated local installation with built-in MCP');
  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
  const projectName = process.env.KB_TEST_BUILTIN_PROJECT_NAME;
  if (projectName) {
    await page.getByRole('button', { name: /Active project:/ }).click();
    await page.getByRole('menuitem', { name: projectName, exact: true }).click();
    await expect(page.getByRole('button', { name: 'Active project: ' + projectName })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Connect built-in KB Labs MCP' }).click();
  await page.getByRole('button', { name: 'Enable server', exact: true }).click();
  const open = page.getByRole('button', { name: 'Authorize built-in MCP' });
  const drawer = page.getByRole('dialog').filter({ hasText: 'Authorize built-in MCP' });
  let issued = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/auth/tokens' && request.method() === 'POST') issued++;
  });
  await open.click();
  const authorize = drawer.getByRole('button', { name: 'Authorize', exact: true });
  await expect(authorize).toBeDisabled();
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await expect(drawer).toBeHidden();
  expect(issued).toBe(0);
  await open.click();
  await drawer.getByPlaceholder('Search plugins or permissions…').fill('projects:read');
  await drawer.locator('label').filter({ hasText: 'projects:read' }).first().click();
  const receipt = page.waitForResponse(r => new URL(r.url()).pathname === '/api/auth/tokens' && r.request().method() === 'POST');
  await authorize.click();
  const response = await receipt;
  expect(response.status()).toBe(201);
  const result = await response.json();
  expect(result.data.bound).toBe(true);
  expect(result.data.tokenRecord.allowedProjectIds).toEqual([process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID]);
  expect(Object.hasOwn(result.data, 'token')).toBe(false);
  expect(Object.hasOwn(result, 'token')).toBe(false);
  expect(issued).toBe(1);
  await expect(drawer).toBeHidden();
});
