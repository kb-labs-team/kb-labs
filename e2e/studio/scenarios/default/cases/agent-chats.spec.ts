import { test, expect, type Page } from '@playwright/test';
import { connectToInstalledStudio, openInstalledStudio, readStudioRegistry } from '../../installed-studio';
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js';
import { buildStudioMutationHeaders } from '@kb-labs/e2e-shared/studio-guards.js';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js';
import { randomUUID } from 'node:crypto';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  expect(plugins.some(p => ['@kb-labs/agents', 'agents'].includes(p.pluginId))).toBe(true);
});

// Provision only empty chats through the installed service. All organization,
// navigation and draft changes go through the same controls as a user.
async function createChat(page: Page, label: string, project = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID) {
  await connectToInstalledStudio(page.request);
  const name = label + ' ' + randomUUID().slice(0, 8);
  const path = project ? projectServicePath(project, 'rest', 'plugins/agents/sessions') : '/api/v1/plugins/agents/sessions';
  const response = await page.request.post(GATEWAY + path, {
    headers: await buildStudioMutationHeaders(page, GATEWAY),
    data: { name, agentId: 'orchestrator' },
  });
  expect(response.ok(), 'Create an empty chat in the selected project').toBe(true);
  const { session } = unwrapGatewaySuccess<{ session: { id: string } }>(await response.json());
  expect(session.id).toBeTruthy();
  return { id: session.id, name };
}

async function chats(page: Page, pair = false) {
  const first = await createChat(page, 'First chat');
  const second = pair ? await createChat(page, 'Second chat') : undefined;
  await openInstalledStudio(page, '/p/agent?session=' + encodeURIComponent(first.id));
  await expect(page.getByRole('heading', { name: first.name, exact: true })).toBeVisible({ timeout: 15_000 });
  return { first, second };
}

test('one conversation follows chat selection and drafts @S-364.1 @S-364.5', async ({ page }) => {
  const { first, second } = await chats(page, true);
  await expect(page.getByRole('navigation', { name: 'Agent chats' })).toBeVisible();
  await page.getByPlaceholder('Message the agent...').fill('Draft for first');
  await page.getByRole('button', { name: second!.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp('session=' + second!.id));
  await expect(page.getByPlaceholder('Message the agent...')).toHaveValue('');
  await page.getByRole('button', { name: first.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp('session=' + first.id));
  await expect(page.getByPlaceholder('Message the agent...')).toHaveValue('Draft for first');
  await page.goBack();
  await expect(page.getByRole('heading', { name: second!.name })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: first.name })).toBeVisible();
  await page.getByPlaceholder('Message the agent...').evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File(['image'], 'screenshot.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
  });
  await expect(page.getByText('screenshot.png', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Remove screenshot.png' }).click();
  await expect(page.getByText('screenshot.png', { exact: true })).toHaveCount(0);
  await page.getByPlaceholder('Message the agent...').evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File(['binary'], 'unsupported.bin', { type: 'application/octet-stream' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
  });
  await expect(page.getByText(/unsupported.bin: only text or image files/)).toBeVisible();
  await expect(page.getByText('unsupported.bin', { exact: true })).toHaveCount(0);
});

test('organize and restore chats @S-364.2', async ({ page }) => {
  const { first } = await chats(page);
  const renamed = 'Renamed ' + first.id.slice(-8);
  await page.getByRole('button', { name: 'Chat actions for ' + first.name }).click();
  await page.getByRole('menuitem', { name: 'Pin chat' }).click();
  await expect(page.getByRole('region', { name: 'Pinned' }).getByRole('button', { name: first.name, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Chat actions for ' + first.name }).click();
  await page.getByRole('menuitem', { name: 'Rename chat' }).click();
  await page.getByRole('textbox', { name: 'Chat name' }).fill(renamed);
  await page.getByRole('button', { name: 'Save name' }).click();
  await page.getByPlaceholder('Search chats').fill('Renamed');
  await expect(page.getByRole('button', { name: renamed, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Chat actions for ' + renamed }).click();
  await page.getByRole('menuitem', { name: 'Archive chat' }).click();
  await expect(page.getByRole('button', { name: renamed, exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Archived chats' }).click();
  await page.getByRole('button', { name: 'Chat actions for ' + renamed }).click();
  await page.getByRole('menuitem', { name: 'Restore chat' }).click();
  await page.getByRole('button', { name: 'Active chats' }).click();
  await expect(page.getByRole('button', { name: renamed, exact: true })).toBeVisible();
});

test('chat controls and composer are keyboard accessible @S-364.8', async ({ page }) => {
  const { second } = await chats(page, true);
  const search = page.getByPlaceholder('Search chats');
  await search.focus();
  await expect(search).toBeFocused();
  await page.getByRole('button', { name: second!.name, exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp('session=' + second!.id));
  await page.getByPlaceholder('Message the agent...').focus();
  await expect(page.getByPlaceholder('Message the agent...')).toBeFocused();
});

test('switching project isolates chats and drafts @S-364.7', async ({ page }) => {
  const projectA = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID;
  const projectB = process.env.KB_STUDIO_PROJECT_B_ID;
  const nameA = process.env.KB_STUDIO_PROJECT_A_NAME;
  const nameB = process.env.KB_STUDIO_PROJECT_B_NAME;
  test.skip(!projectA || !projectB || !nameA || !nameB, 'Requires two registered Studio journey projects');
  const closed: string[] = [];
  const first = await createChat(page, 'Project A chat', projectA);
  const second = await createChat(page, 'Project B chat', projectB);
  page.on('websocket', socket => {
    const path = new URL(socket.url()).pathname;
    socket.on('close', () => closed.push(path));
  });
  await openInstalledStudio(page, '/p/agent?session=' + first.id);
  await expect(page.getByRole('heading', { name: first.name })).toBeVisible();
  await page.getByPlaceholder('Message the agent...').fill('Private draft A');
  const project = page.getByRole('button', { name: /Active project:/ });
  await project.click();
  await page.getByRole('menuitem', { name: nameB!, exact: true }).click();
  await expect(page.getByRole('button', { name: second.name, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: first.name, exact: true })).toHaveCount(0);
  await expect(page.getByPlaceholder('Message the agent...')).not.toHaveValue('Private draft A');
  await expect.poll(() => closed.some(path => path.endsWith('/session/' + first.id))).toBe(true);
  await project.click();
  await page.getByRole('menuitem', { name: nameA!, exact: true }).click();
  await page.getByRole('button', { name: first.name, exact: true }).click();
  await expect(page.getByPlaceholder('Message the agent...')).toHaveValue('Private draft A');
});

test('composer stays within the workspace viewport @S-364.8', async ({ page }) => {
  await page.setViewportSize({ width: 1250, height: 740 });
  await chats(page);
  const composer = page.getByPlaceholder('Message the agent...');
  await expect(composer).toBeInViewport();
  const box = await composer.boundingBox();
  expect(box!.y + box!.height).toBeLessThan(740);
  expect(box!.y).toBeGreaterThan(300);
});

test('new chat suggestions populate an editable draft without sending @S-364.9', async ({ page }) => {
  await chats(page);
  await page.getByRole('button', { name: 'New chat' }).click();
  await expect(page.getByRole('heading', { name: 'What are we working on?' })).toBeVisible();
  const prompt = page.getByRole('region', { name: 'Suggested starting prompts' }).getByRole('button', { name: /Review changes/ });
  await prompt.click();
  const composer = page.getByPlaceholder('Message the agent...');
  await expect(composer).toHaveValue(/Review the recent changes/);
  await expect(composer).toBeFocused();
  await composer.fill('Review only the changed tests');
  await expect(composer).toHaveValue('Review only the changed tests');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
});

test('named chat identifies its transcript and keeps the composer below it @S-364.10', async ({ page }) => {
  const { first } = await chats(page);
  await expect(page.getByRole('heading', { name: first.name, exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Project conversations', { exact: true })).toHaveCount(0);
  const title = await page.getByRole('heading', { name: first.name, exact: true }).boundingBox();
  const composer = await page.getByPlaceholder('Message the agent...').boundingBox();
  expect(composer!.y).toBeGreaterThan(title!.y);
});

for (const theme of ['light', 'dark']) {
  test(`narrow workspace keeps chat search and composer controls visible in ${theme} @S-364.11`, async ({ page }) => {
    await page.setViewportSize({ width: 760, height: 800 });
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme);
    const { first } = await chats(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.getByTestId('studio-context-trigger').click();
    await page.getByPlaceholder('Search chats').fill('First');
    const firstChatButton = page.getByRole('button', { name: first.name, exact: true });
    await expect(firstChatButton).toBeVisible();
    await firstChatButton.click();
    await expect(page.getByTestId('studio-context-drawer-body')).toBeHidden();
    await expect(page.getByPlaceholder('Message the agent...')).toBeInViewport();
    await page.getByRole('button', { name: 'Model settings' }).focus();
    await expect(page.getByRole('button', { name: 'Model settings' })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
  });
}

test('chat actions open and close without displacing the transcript @S-364.12', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { first } = await chats(page);
  await page.getByPlaceholder('Message the agent...').fill('Keep this draft');
  const toggle = page.locator('header').getByRole('button', { name: /^(Toggle|Close) inspector$/ });
  await expect(toggle).toHaveAttribute('aria-label', 'Toggle inspector');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-label', 'Close inspector');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const inspector = page.getByRole('complementary', { name: 'Inspector' });
  await expect(inspector).toBeVisible();
  const planTab = inspector.getByRole('tab', { name: 'Plan' });
  const runsTab = inspector.getByRole('tab', { name: 'Runs' });
  await expect(planTab).toBeVisible();
  await expect(runsTab).toBeVisible();
  await planTab.click();
  await expect(planTab).toHaveAttribute('aria-selected', 'true');
  await expect(inspector.getByText('No plan in this session yet.')).toBeVisible();
  await runsTab.click();
  await expect(runsTab).toHaveAttribute('aria-selected', 'true');
  await expect(inspector.getByText('No runs recorded in this session yet.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(inspector).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-label', 'Toggle inspector');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByPlaceholder('Message the agent...')).toHaveValue('Keep this draft');
  await expect(page.getByRole('heading', { name: first.name })).toBeVisible();
});

test('file drops attach to the draft without navigation or sending @S-364.13', async ({ page }) => {
  await chats(page);
  const runs: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/plugins\/agents\/run(?:\?|$)/.test(request.url())) runs.push(request.url());
  });
  const url = page.url();
  const composer = page.getByPlaceholder('Message the agent...');
  const transfer = await composer.evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File(['file content'], 'notes.txt', { type: 'text/plain' }));
    element.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: data }));
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data });
    element.dispatchEvent(over);
    return over.defaultPrevented;
  });
  expect(transfer).toBe(true);
  await expect(page.getByText('Drop files to attach')).toBeVisible();
  await composer.evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File(['file content'], 'notes.txt', { type: 'text/plain' }));
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data });
    element.dispatchEvent(drop);
  });
  await expect(page.getByText('notes.txt', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(url);
  expect(runs).toHaveLength(0);
  await page.getByRole('button', { name: 'Remove notes.txt' }).click();
  await expect(page.getByText('notes.txt', { exact: true })).toHaveCount(0);
  const add = page.getByRole('button', { name: 'Add to conversation' });
  await add.focus();
  await page.keyboard.press('Enter');
  const attach = page.getByRole('menuitem', { name: 'Attach files' });
  await expect(attach).toBeVisible();
  await attach.focus();
  await expect(attach).toBeFocused();
  const chooserPromise = page.waitForEvent('filechooser');
  await page.keyboard.press('Enter');
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: 'picker.txt', mimeType: 'text/plain', buffer: Buffer.from('picked') });
  await expect(page.getByText('picker.txt', { exact: true })).toBeVisible();
  expect(runs).toHaveLength(0);
});

test('chat header actions remain distinct at narrow widths @S-364.12', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 800 });
  const { first } = await chats(page);
  const title = page.getByRole('heading', { name: first.name, exact: true });
  const toggle = page.getByRole('button', { name: 'Toggle inspector' });
  await expect(title).toBeVisible();
  await expect(toggle).toBeVisible();
  await toggle.hover();
  await expect(page.getByRole('tooltip').filter({ hasText: 'Inspector' })).toBeVisible();
  const [titleBox, toggleBox] = await Promise.all([title.boundingBox(), toggle.boundingBox()]);
  expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(toggleBox!.x);
  await toggle.focus();
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog', { name: 'Inspector' });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('tab', { name: 'Plan' })).toBeVisible();
  await expect(drawer.getByRole('tab', { name: 'Runs' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('chat keeps the composer fixed while history scrolls @S-364.28', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 600 });
  test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured provider');
  test.setTimeout(120_000);
  const { first } = await chats(page);
  const composer = page.getByPlaceholder('Message the agent...');
  const heading = page.getByRole('heading', { name: first.name, exact: true });
  await composer.fill('List 50 short numbered lines about testing, one per line. Do not use tools.');
  await composer.press('Enter');
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(2, { timeout: 90000 });
  const before = await composer.boundingBox();
  const result = await page.getByRole('button', { name: 'Copy message' }).last().evaluate(element => {
    let scroller = element.parentElement;
    while (scroller && !(getComputedStyle(scroller).overflowY === 'auto' && scroller.scrollHeight > scroller.clientHeight)) {
      scroller = scroller.parentElement;
    }
    if (!scroller) return { scrolled: false, pageMoved: true };
    const pageTop = document.scrollingElement!.scrollTop;
    scroller.scrollTop = 0;
    const top = scroller.scrollTop;
    scroller.scrollTop = scroller.scrollHeight;
    return { scrolled: scroller.scrollTop > top, pageMoved: document.scrollingElement!.scrollTop !== pageTop };
  });
  expect(result.scrolled).toBe(true);
  expect(result.pageMoved).toBe(false);
  await expect(heading).toBeInViewport();
  await expect(composer).toBeInViewport();
  const after = await composer.boundingBox();
  expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
});

for (const theme of ['light', 'dark']) {
  test(`formatted answers wrap and expose details on demand in ${theme} @S-364.14 @S-364.15`, async ({ page, context }) => {
    test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured provider');
    test.setTimeout(120000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme);
    await chats(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const prompt = 'Write a Markdown heading followed by a single 150-word paragraph about testing. Do not use tools.';
    const composer = page.getByPlaceholder('Message the agent...');
    await composer.fill(prompt);
    await composer.press('Enter');
    const copy = page.getByRole('button', { name: 'Copy message' });
    await expect(copy).toHaveCount(2, { timeout: 90000 });
    const paragraph = page.locator('.kb-md p').last();
    await expect(paragraph).toBeVisible();
    const layout = await paragraph.evaluate(element => ({
      color: getComputedStyle(element).color,
      inherited: getComputedStyle(element.parentElement!).color,
      wraps: element.scrollWidth <= element.clientWidth && element.clientHeight > parseFloat(getComputedStyle(element).lineHeight),
      fits: document.documentElement.scrollWidth <= window.innerWidth,
    }));
    expect(layout.color).toBe(layout.inherited);
    expect(layout.wraps).toBe(true);
    expect(layout.fits).toBe(true);
    await copy.first().focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);
    await copy.last().click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe(prompt);
    await expect(page.getByText('Routing reason', { exact: true })).toHaveCount(0);
    const details = page.getByRole('button', { name: 'Response details' });
    await details.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Routing reason', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(details).toBeFocused();
    await expect(page.getByText('Routing reason', { exact: true })).toBeHidden();
  });
}
