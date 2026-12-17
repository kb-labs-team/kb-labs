import { test, expect, type Page } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';
import { transcriptTurns, transcriptUserText } from '../../../fixtures/agent-transcript';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

async function chats(page: Page, transcript = false) {
  const now = '2026-12-15T10:00:00Z';
  const diffRequests: string[] = [];
  const sessions = [
    { id: 'chat-a', name: 'First chat', agentId: 'orchestrator', lastActivityAt: now, runCount: 1, pinned: false, archived: false, unread: false },
    { id: 'chat-b', name: 'Second chat', agentId: 'orchestrator', lastActivityAt: now, runCount: 1, pinned: false, archived: false, unread: true },
  ];
  await page.route(/\/plugins\/agents\//, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions, total: sessions.length } });
    if (path.endsWith('/turns')) {
      const first = path.includes('chat-a');
      return route.fulfill({ json: { total: 1, turns: [{
        id: first ? 'turn-a' : 'turn-b', type: 'user', sequence: 1, startedAt: now, completedAt: now,
        status: 'completed', metadata: { agentId: 'user' },
        steps: [{ id: 'text', type: 'text', timestamp: now, role: 'user', content: first ? 'First history' : 'Second history' }],
      }] } });
    }
    if (path.endsWith('/diff')) {
      diffRequests.push(request.url());
      return route.fulfill({ json: { diff: '+ revised line' } });
    }
    if (path.endsWith('/runs')) return route.fulfill({ json: { runs: [{
      id: 'parent', task: 'Parent task', status: 'running', startedAt: now, children: [
        { id: 'child-a', parentId: 'parent', task: 'Check types', status: 'failed', startedAt: now, children: [], summary: 'Type check failed' },
        { id: 'child-b', parentId: 'parent', task: 'Review files', status: 'completed', startedAt: now, children: [] },
      ],
    }] } });
    if (path.endsWith('/runs/child-a')) return route.fulfill({ json: { run: { id: 'child-a', task: 'Check types', status: 'failed', summary: 'Type check failed' }, events: [] } });
    const session = sessions.find(s => path.endsWith('/sessions/' + s.id + '/organization') || path.endsWith('/sessions/' + s.id + '/read'));
    if (session && request.method() !== 'GET') {
      Object.assign(session, request.postDataJSON());
      return route.fulfill({ json: { session } });
    }
    return route.fulfill({ status: 500, json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => {
    const sessionId = new URL(ws.url()).pathname.split('/').pop();
    ws.send(JSON.stringify({ type: 'conversation:snapshot', timestamp: 1, payload: {
      sessionId, completedTurns: transcript && sessionId === 'chat-a' ? transcriptTurns.filter(t => t.status !== 'streaming') : sessionId === 'chat-a' ? [{
        id: 'turn-change', type: 'assistant', sequence: 2, startedAt: now, completedAt: now, status: 'completed',
        metadata: { agentId: 'orchestrator', runId: 'run-change', fileChanges: [{
          changeId: 'change-1', filePath: 'src/example.ts', operation: 'patch', timestamp: now, isNew: false, sizeAfter: 10,
        }] }, steps: [],
      }] : [], activeTurns: transcript && sessionId === 'chat-a' ? transcriptTurns.filter(t => t.status === 'streaming') : [], pendingMessages: [], queueRevision: 0,
      totalTurns: 0, seq: 0, timestamp: now,
    } }));
  });
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  return { diffRequests };
}

test('one conversation follows chat selection and drafts @S-364.1 @S-364.5', async ({ page }) => {
  await chats(page);
  await expect(page.getByRole('navigation', { name: 'Agent chats' })).toBeVisible();
  await page.getByPlaceholder('Message the agent...').fill('Draft for first');
  await page.getByRole('button', { name: 'Second chat', exact: true }).click();
  await expect(page).toHaveURL(/session=chat-b/);
  await expect(page.getByPlaceholder('Message the agent...')).toHaveValue('');
  await page.getByRole('button', { name: 'First chat', exact: true }).click();
  await expect(page).toHaveURL(/session=chat-a/);
  await expect(page.getByPlaceholder('Message the agent...')).toHaveValue('Draft for first');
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

test('organize and restore chats @S-364.2 @S-364.3', async ({ page }) => {
  await chats(page);
  await expect(page.getByText('Unread', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Chat actions for First chat' }).click();
  await page.getByRole('menuitem', { name: 'Pin chat' }).click();
  await page.getByRole('button', { name: 'Chat actions for First chat' }).click();
  await page.getByRole('menuitem', { name: 'Rename chat' }).click();
  await page.getByRole('textbox', { name: 'Chat name' }).fill('Renamed chat');
  await page.getByRole('button', { name: 'Save name' }).click();
  await page.getByPlaceholder('Search chats').fill('Renamed');
  await expect(page.getByRole('button', { name: 'Renamed chat', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Chat actions for Renamed chat' }).click();
  await page.getByRole('menuitem', { name: 'Archive chat' }).click();
  await page.getByRole('button', { name: 'Archived chats' }).click();
  await page.getByRole('button', { name: 'Chat actions for Renamed chat' }).click();
  await page.getByRole('menuitem', { name: 'Restore chat' }).click();
  await page.getByRole('button', { name: 'Active chats' }).click();
  await expect(page.getByRole('button', { name: 'Renamed chat', exact: true })).toBeVisible();
});

test('nested work remains associated with its parent @S-364.4', async ({ page }) => {
  await chats(page);
  await page.getByRole('button', { name: 'Run activity' }).click();
  await expect(page.getByText('Parent task', { exact: true })).toBeVisible();
  await expect(page.getByText('Check types', { exact: true })).toBeVisible();
  await expect(page.getByText('Review files', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Inspect Check types' }).click();
  await expect(page.getByText('Type check failed', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Return to conversation' }).click();
  await expect(page.getByRole('navigation', { name: 'Agent chats' })).toBeVisible();
});

test('file diff is fetched only when expanded @S-364.6', async ({ page }) => {
  const fixture = await chats(page);
  await expect(page.getByText('1 file changed', { exact: true })).toBeVisible();
  expect(fixture.diffRequests).toHaveLength(0);
  await page.getByRole('button', { name: 'View diff for src/example.ts' }).click();
  await expect(page.getByText('+ revised line', { exact: false })).toBeVisible();
  expect(fixture.diffRequests[0]).toContain('turnId=turn-change');
  await page.getByRole('button', { name: 'View diff for src/example.ts' }).click();
  await expect(page.getByText('+ revised line', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Second chat', exact: true }).click();
  await page.getByRole('button', { name: 'First chat', exact: true }).click();
  await expect(page).toHaveURL(/session=chat-a/);
  await expect(page.getByText('1 file changed', { exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/session=chat-b/);
  await page.goForward();
  await expect(page).toHaveURL(/session=chat-a/);
  await expect(page.getByText('1 file changed', { exact: true })).toBeVisible();
});

test('chat controls and composer are keyboard accessible @S-364.8', async ({ page }) => {
  await chats(page);
  const search = page.getByPlaceholder('Search chats');
  await search.focus();
  await expect(search).toBeFocused();
  await page.getByRole('button', { name: 'Second chat', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/session=chat-b/);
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
  await page.route(/\/plugins\/agents\//, async route => {
    const path = new URL(route.request().url()).pathname;
    const first = path.includes(encodeURIComponent(projectA!));
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [{
      id: first ? 'project-a-chat' : 'project-b-chat', name: first ? 'Project A chat' : 'Project B chat',
      agentId: 'orchestrator', lastActivityAt: '2026-12-15T10:00:00Z', runCount: 1,
    }], total: 1 } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    if (path.endsWith('/settings')) return route.fulfill({ json: { modelSettings: { tier: 'auto', effort: 'default' } } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => {
    const sessionId = new URL(ws.url()).pathname.split('/').pop();
    ws.onClose(() => closed.push(sessionId ?? ''));
    ws.send(JSON.stringify({ type: 'conversation:snapshot', timestamp: 1, payload: {
      sessionId, activeRunId: 'live-run', completedTurns: [], activeTurns: [], pendingMessages: [], queueRevision: 0,
      totalTurns: 0, seq: 0, timestamp: '2026-12-15T10:00:00Z',
    } }));
  });
  await openInstalledStudio(page, '/p/agent?session=project-a-chat');
  await page.getByPlaceholder('Message the agent...').fill('Private draft A');
  const project = page.getByRole('button', { name: /Active project:/ });
  await project.click();
  await page.getByRole('menuitem', { name: nameB!, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Project B chat', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Project A chat', exact: true })).toHaveCount(0);
  await expect(page.getByPlaceholder('Message the agent...')).not.toHaveValue('Private draft A');
  await expect.poll(() => closed.includes('project-a-chat')).toBe(true);
  await project.click();
  await page.getByRole('menuitem', { name: nameA!, exact: true }).click();
  await page.getByRole('button', { name: 'Project A chat', exact: true }).click();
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
  const prompt = page.getByRole('button', { name: 'Review recent changes' });
  await prompt.click();
  const composer = page.getByPlaceholder('Message the agent...');
  await expect(composer).toHaveValue(/Review the recent changes/);
  await expect(composer).toBeFocused();
  await composer.fill('Review only the changed tests');
  await expect(composer).toHaveValue('Review only the changed tests');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
});

test('named chat identifies its transcript and keeps the composer below it @S-364.10', async ({ page }) => {
  await chats(page);
  await expect(page.getByRole('heading', { name: 'First chat', exact: true })).toBeVisible();
  await expect(page.getByText('1 file changed', { exact: true })).toBeVisible();
  await expect(page.getByText('Project conversations', { exact: true })).toHaveCount(0);
  const title = await page.getByRole('heading', { name: 'First chat', exact: true }).boundingBox();
  const composer = await page.getByPlaceholder('Message the agent...').boundingBox();
  expect(composer!.y).toBeGreaterThan(title!.y);
});

for (const theme of ['light', 'dark']) {
  test(`narrow workspace keeps chat search and composer controls visible in ${theme} @S-364.11`, async ({ page }) => {
    await page.setViewportSize({ width: 760, height: 800 });
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme);
    await chats(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.getByPlaceholder('Search chats').fill('First');
    await expect(page.getByRole('button', { name: 'First chat', exact: true })).toBeVisible();
    await expect(page.getByPlaceholder('Message the agent...')).toBeInViewport();
    await page.getByRole('button', { name: 'Model settings' }).focus();
    await expect(page.getByRole('button', { name: 'Model settings' })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
  });
}

test('chat actions open and close without displacing the transcript @S-364.12', async ({ page }) => {
  await chats(page);
  await page.getByPlaceholder('Message the agent...').fill('Keep this draft');
  const plan = page.getByRole('button', { name: 'Review plan' });
  await plan.click();
  const review = page.getByRole('dialog', { name: 'Review plan' });
  await expect(review).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(review).toBeHidden();
  await expect(plan).toBeFocused();
  const activity = page.getByRole('button', { name: 'Run activity' });
  await activity.click();
  const runs = page.getByRole('dialog', { name: 'Run activity' });
  await expect(runs).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(runs).toBeHidden();
  await expect(activity).toBeFocused();
  await expect(page.getByPlaceholder('Message the agent...')).toHaveValue('Keep this draft');
  await expect(page.getByRole('heading', { name: 'First chat' })).toBeVisible();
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
  await attach.focus();
  const chooserPromise = page.waitForEvent('filechooser');
  await page.keyboard.press('Enter');
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: 'picker.txt', mimeType: 'text/plain', buffer: Buffer.from('picked') });
  await expect(page.getByText('picker.txt', { exact: true })).toBeVisible();
  expect(runs).toHaveLength(0);
});

for (const theme of ['light', 'dark']) {
  test(`readable transcript and on-demand details in ${theme} @S-364.14 @S-364.15`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme);
    await chats(page, true);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByText(transcriptUserText, { exact: true })).toBeVisible();
    const viewer = page.locator('.kb-md').filter({ has: page.getByRole('heading', { name: 'Review summary' }) });
    await expect(viewer).toBeVisible();
    const paragraph = viewer.locator('p').last();
    const colors = await paragraph.evaluate(element => ({
      paragraph: getComputedStyle(element).color,
      viewer: getComputedStyle(element.parentElement!).color,
      wraps: element.scrollWidth <= element.clientWidth && element.clientHeight > parseFloat(getComputedStyle(element).lineHeight),
    }));
    expect(colors.paragraph).toBe(colors.viewer);
    expect(colors.wraps).toBe(true);
    await expect(page.getByText('Verbose Agent Name')).toHaveCount(0);
    await expect(page.getByText(/Effective model/)).toHaveCount(0);
    await expect(page.getByText('1 action', { exact: true })).toHaveCount(0);
    const copy = page.getByRole('button', { name: 'Copy message' });
    await expect(copy).toHaveCount(2);
    await copy.nth(0).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(transcriptUserText);
    await expect(page.getByRole('status').filter({ hasText: /copied/i })).toHaveText(/copied/i);
    await copy.nth(1).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('Review summary');
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: () => Promise.reject(new Error('Clipboard unavailable')) });
    });
    await copy.nth(1).click();
    await expect(page.getByRole('status').filter({ hasText: /could not copy/i })).toHaveText(/could not copy/i);
    const details = page.getByRole('button', { name: 'Response details' });
    await details.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText(/test-model-42/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(details).toBeFocused();
    await expect(page.getByText(/test-model-42/)).toBeHidden();
    await expect(page.getByRole('button', { name: /branch/i }).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test('tool disclosures and failed turns remain understandable @S-364.16 @S-364.17', async ({ page }) => {
  await chats(page, true);
  await expect(page.getByText('LLM call failed: Circular reference detected')).toBeVisible();
  const summary = page.getByRole('button', { name: /3 (tools|actions|tool calls)/i });
  await expect(summary).toBeVisible();
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
  await expect(summary).toContainText(/1 running\s*·\s*1 failed/);
  await expect(page.getByText('Permission denied')).toBeVisible();
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: 'Copy path src/example.ts' })).toBeVisible();
  await expect(page.getByText(/Permission denied/)).toBeVisible();
  await expect(page.getByText(/running|pending/i).last()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
});

test('chat header actions remain distinct at narrow widths @S-364.12', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 800 });
  await chats(page);
  const title = page.getByRole('heading', { name: 'First chat', exact: true });
  const plan = page.getByRole('button', { name: 'Review plan' });
  const activity = page.getByRole('button', { name: 'Run activity' });
  await expect(title).toBeVisible();
  for (const action of [plan, activity]) {
    await expect(action).toBeVisible();
    await action.hover();
    await expect(page.getByRole('tooltip').filter({ hasText: await action.getAttribute('aria-label') ?? '' })).toBeVisible();
    await action.focus();
    await expect(action).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(action).toBeFocused();
  }
  const [titleBox, planBox, activityBox] = await Promise.all([title.boundingBox(), plan.boundingBox(), activity.boundingBox()]);
  expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(planBox!.x);
  expect(planBox!.x + planBox!.width).toBeLessThanOrEqual(activityBox!.x);
});

test('chat keeps the composer fixed while history scrolls @S-364.28', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 600 });
  await chats(page, true);
  const composer = page.getByPlaceholder('Message the agent...');
  const heading = page.getByRole('heading', { name: 'First chat', exact: true });
  const before = await composer.boundingBox();
  const result = await page.getByRole('heading', { name: 'Review summary' }).evaluate(element => {
    let scroller = element.parentElement;
    while (scroller && !(getComputedStyle(scroller).overflowY === 'auto' && scroller.scrollHeight > scroller.clientHeight)) {
      scroller = scroller.parentElement;
    }
    if (!scroller) return { scrolled: false, pageMoved: true };
    const pageTop = document.scrollingElement!.scrollTop;
    scroller.scrollTop = scroller.scrollHeight;
    return { scrolled: scroller.scrollTop > 0, pageMoved: document.scrollingElement!.scrollTop !== pageTop };
  });
  expect(result.scrolled).toBe(true);
  expect(result.pageMoved).toBe(false);
  await expect(heading).toBeInViewport();
  await expect(composer).toBeInViewport();
  const after = await composer.boundingBox();
  expect(Math.abs(after!.y - before!.y)).toBeLessThan(1);
});
