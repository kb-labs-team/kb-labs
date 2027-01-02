// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { draftKey, writeDraft } from '../../chat-workspace';
import AgentsPage from '../AgentsPage';
import { ChatList } from '../../components/ChatList';
import { createSlashCommandRegistry } from '../../../shared/slash-commands';

const sessionId = 'chat-a';
const runId = 'run-a';
const base = '/v1/plugins/agents/sessions/' + sessionId;
const stamp = '2026-12-15T10:00:00Z';
const userTurn = {
  id: 'user', type: 'user', sequence: 1, startedAt: stamp, completedAt: stamp,
  status: 'completed', metadata: { agentId: 'user' },
  steps: [{ id: 'question', type: 'text', timestamp: stamp, role: 'user', content: 'Inspect files' }],
};
const assistant = {
  id: 'assistant', type: 'assistant', sequence: 2, startedAt: stamp, completedAt: null,
  status: 'streaming', metadata: { agentId: 'orchestrator', runId },
  steps: [{ id: 'reply', type: 'text', timestamp: stamp, role: 'assistant', content: 'Inspecting files' }],
};

type Input = { id: string; text: string };
const data = new Map<string, unknown>();
const queries = new Set<string>();
const failingUrls = new Set<string>();
const refetchBackends = vi.fn();
let backendFailed = false;
const mutate = vi.fn<(method: string, url: string, input: Input) => Promise<unknown>>();
let receive: (event: unknown) => void;

vi.mock('@kb-labs/sdk/studio', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/sdk/studio')>(),
  useProjectScope: () => 'project-a',
  useNavigation: () => ({ navigate: vi.fn() }),
  useNotification: () => ({ info: vi.fn() }),
  useData: (url: string, options?: { enabled?: boolean }) => {
    if (options?.enabled !== false) queries.add(url);
    return { data: data.get(url),
      isError: (url === '/v1/plugins/agents/backends' && backendFailed) || failingUrls.has(url),
      refetch: url === '/v1/plugins/agents/backends'
        ? refetchBackends
        : async () => ({ data: data.get(url), isError: failingUrls.has(url) }) };
  },
  useMutateData: (path: string | ((input: Input) => string), options: string | { method: string }) => ({
    mutateAsync: (input: Input) => mutate(typeof options === 'string' ? options : options.method,
      typeof path === 'string' ? path : path(input), input),
  }),
  useWebSocket: (_url: string, options: { onMessage: typeof receive }) => {
    receive = options.onMessage;
    return { status: 'connected' };
  },
}));

beforeEach(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  localStorage.clear();
  writeDraft(draftKey('project-a', null), { text: '', attachments: [] });
  writeDraft(draftKey('project-a', sessionId), { text: '', attachments: [] });
  data.clear();
  queries.clear();
  failingUrls.clear();
  backendFailed = false;
  refetchBackends.mockReset();
  mutate.mockReset().mockRejectedValue(new Error('Unexpected mutation'));
  data.set(base + '/turns', { turns: [], total: 0 });
  data.set('/v1/plugins/agents/sessions?limit=1000', { sessions: [{ id: sessionId, name: 'First chat' }] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function openChat() {
  const user = userEvent.setup({ delay: null });
  const view = render(<MemoryRouter initialEntries={['/p/agent?session=' + sessionId]}><AgentsPage /></MemoryRouter>);
  return { user, ...view };
}
function emit(type: string, payload: object) {
  act(() => receive({ type, timestamp: Date.now(), payload: { sessionId, ...payload } }));
}
function snapshot(overrides: object = {}) {
  emit('conversation:snapshot', {
    completedTurns: [userTurn], activeTurns: [assistant], activeRunId: runId,
    pendingMessages: [], queueRevision: 0, seq: 3, totalTurns: 2, timestamp: stamp, ...overrides,
  });
}
const button = (name: string) => screen.getByRole('button', { name });
const composer = () => screen.getByPlaceholderText(/^Message the agent/);
function enter(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: 'Enter' });
}

// case: S-364.3
it('marks only the newly opened unread chat as read', async () => {
  const sessions = [{ id: sessionId, name: 'First chat' }, { id: 'other', name: 'Second chat', unread: true }];
  data.set('/v1/plugins/agents/sessions?limit=1000', { sessions });
  mutate.mockResolvedValue({ session: sessions[1] });
  function Inbox() {
    const [selected, select] = React.useState(sessionId);
    return <ChatList selected={selected} onSelect={select} onNew={vi.fn()} onSettings={vi.fn()} settingsSelected={false} />;
  }
  render(<Inbox />);
  expect(screen.getByText('Unread')).toBeVisible();
  expect(button('First chat')).toHaveAttribute('aria-current', 'page');
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.click(button('Second chat'));
  expect(screen.queryByText('Unread')).toBeNull();
  expect(button('Second chat')).toHaveAttribute('aria-current', 'page');
  expect(mutate).toHaveBeenCalledWith('POST', '/v1/plugins/agents/sessions/other/read', { id: 'other' });
});

// case: S-364.4
it('drills down from a parent run to its failed child and returns to the chat', async () => {
  const child = { id: 'child', task: 'Check types', status: 'failed', children: [] };
  data.set(base + '/runs', { runs: [{ id: 'parent', task: 'Parent task', status: 'running',
    children: [child, { id: 'other', task: 'Review files', status: 'completed', children: [] }] }] });
  data.set(base + '/runs/child', { run: { ...child, summary: 'Type check failed' }, events: [] });
  const { user } = openChat();
  await user.click(button('Toggle inspector'));
  await waitFor(() => expect(screen.getByText('Parent task')).toBeVisible(), { timeout: 5000 });
  expect(screen.getByText('Review files')).toBeVisible();
  await user.click(button('Inspect Check types'));
  expect(await screen.findByText('Type check failed')).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Runs' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('button', { name: /Back to runs/ })).toBeVisible();
  expect(within(screen.getByRole('complementary', { name: 'Inspector' })).getByText('Check types')).toBeVisible();
  await user.click(within(screen.getByRole('complementary', { name: 'Inspector' })).getByRole('button', { name: 'Close inspector' }));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Inspector' })).toBeNull(), { timeout: 5000 });
  expect(composer()).toBeVisible();
});

// case: S-364.6
it('loads the selected change and turn only when expanded', async () => {
  const url = base + '/changes/change-a/diff?turnId=assistant';
  data.set(url, { diff: '+ revised line' });
  const { user } = openChat();
  snapshot({ activeTurns: [], activeRunId: undefined, completedTurns: [{ ...assistant,
    completedAt: stamp, status: 'completed', steps: [], metadata: { ...assistant.metadata, fileChanges: [
      { changeId: 'change-a', filePath: 'src/example.ts', operation: 'patch', timestamp: stamp, isNew: false, sizeAfter: 10 },
    ] } }] });
  expect(screen.getByText('1 file changed')).toBeVisible();
  expect([...queries].some(path => path.includes('/diff'))).toBe(false);
  const toggle = button('View diff for src/example.ts');
  await user.click(toggle);
  expect(queries.has(url)).toBe(true);
  expect(screen.getByText(/revised line/)).toBeVisible();
  await user.click(toggle);
  expect(screen.queryByText(/revised line/)).toBeNull();
});

// case: S-364.14, S-364.15, S-368.1
it('copies the public answer, handles denied clipboard access and discloses routing on demand', async () => {
  const { user } = openChat();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const answer = '## Review summary\n\nCheck **project isolation**.';
  snapshot({ activeTurns: [], activeRunId: undefined, completedTurns: [userTurn, { ...assistant,
    status: 'completed', completedAt: stamp, metadata: { ...assistant.metadata, agentName: 'Verbose Agent Name',
      model: { tier: 'small', effort: 'low', model: 'test-model-42', reason: 'Automatic routing' } },
    steps: [{ id: 'report', type: 'tool_use', timestamp: stamp, toolName: 'report', input: { answer }, status: 'done' }],
  }] });
  expect(await screen.findByRole('heading', { name: 'Review summary' })).toBeVisible();
  expect(screen.queryByText(/Verbose Agent Name|test-model-42|1 action/)).toBeNull();
  const copy = screen.getAllByRole('button', { name: 'Copy message' });
  expect(copy).toHaveLength(2);
  copy[0]!.focus();
  await user.keyboard('{Enter}');
  expect(write).toHaveBeenLastCalledWith('Inspect files');
  expect(await screen.findByText('Copied')).toBeInTheDocument();
  await user.click(copy[1]!);
  expect(write).toHaveBeenLastCalledWith(answer);
  write.mockRejectedValueOnce(new Error('Clipboard unavailable'));
  await user.click(copy[1]!);
  expect(await screen.findByText('Could not copy')).toBeInTheDocument();
  const details = button('Response details');
  details.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.getByText('test-model-42')).toBeVisible(), { timeout: 5000 });
  expect(screen.getByText('low')).toBeVisible();
  expect(screen.getByText('Automatic routing')).toBeVisible();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByText('test-model-42')).toBeNull(), { timeout: 5000 });
  expect(details).toHaveFocus();
  expect(screen.getAllByRole('button', { name: /branch/i })[0]).toBeVisible();
});

// case: S-364.16, S-364.17
it('retains failed turns and mixed tool outcomes while toggling disclosure', async () => {
  const { user } = openChat();
  const tool = { type: 'tool_use', timestamp: stamp };
  snapshot({ completedTurns: [{ ...assistant, id: 'failed', sequence: 1, status: 'failed', completedAt: stamp,
    steps: [], error: { code: 'LLM_ERROR', message: 'Circular reference detected' } }],
    activeTurns: [{ ...assistant, steps: [
      { ...tool, id: 'read', toolName: 'fs:read', input: { path: 'src/example.ts' }, status: 'done' },
      { ...tool, id: 'search', toolName: 'search', input: { query: 'session' }, status: 'pending' },
      { ...tool, id: 'write', toolName: 'fs:write', input: { path: 'src/failed.ts' }, status: 'error', error: 'Permission denied' },
    ] }] });
  expect(screen.getByRole('alert')).toHaveTextContent('Circular reference detected');
  const summary = screen.getByRole('button', { name: /3 actions/ });
  expect(summary).toHaveAttribute('aria-expanded', 'false');
  expect(summary).toHaveTextContent(/1 running\s*·\s*1 failed/);
  expect(screen.getByText('Permission denied')).toBeVisible();
  summary.focus();
  await user.keyboard('{Enter}');
  expect(summary).toHaveAttribute('aria-expanded', 'true');
  expect(button('Copy path src/example.ts')).toBeVisible();
  expect(screen.getByText(/Permission denied/)).toBeVisible();
  await user.keyboard('{Enter}');
  expect(summary).toHaveAttribute('aria-expanded', 'false');
});

// case: S-364.18
it('restores a failed draft and removes its optimistic turn', async () => {
  openChat();
  mutate.mockRejectedValueOnce(new Error('No runner available'));
  enter('Inspect files');
  await waitFor(() => expect(composer()).toHaveValue('Inspect files'));
  expect(screen.queryByText('Inspect files', { selector: 'div' })).toBeNull();
  expect(button('Send')).toBeEnabled();
  expect(await screen.findByText(/No runner available/)).toBeInTheDocument();
});

// case: S-364.21
it('renders the first response before a snapshot and survives an older projection', async () => {
  mutate.mockResolvedValueOnce({ sessionId, runId, userTurn });
  render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  enter('Inspect files');
  await screen.findByRole('heading', { name: 'First chat' });
  emit('turn:delta', { delta: { kind: 'turn:created', turn: { ...assistant, steps: [] }, seq: 1 } });
  emit('turn:delta', { delta: { kind: 'turn:step:appended', turnId: assistant.id, step: assistant.steps[0], seq: 2 } });
  expect(await screen.findByText('Inspecting files')).toBeVisible();
  snapshot({ seq: 1, activeTurns: [] });
  expect(screen.getAllByText('Inspect files')).toHaveLength(1);
  expect(screen.getAllByText('Inspecting files')).toHaveLength(1);
  expect(button('Stop')).toBeEnabled();
});

// case: S-364.33, S-365.1
it('distinguishes a routed correction from a matching applied acknowledgement', async () => {
  const { user } = openChat();
  snapshot();
  expect(button('Stop')).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Send correction' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'More message actions' })).toBeNull();
  mutate.mockResolvedValueOnce({ correctionId: 'corr', routedTo: ['orchestrator'], applied: false });
  await user.type(composer(), 'Narrow scope');
  await user.click(button('Send correction'));
  expect(composer()).toHaveValue('');
  expect(screen.getByText('Correction routed')).toBeVisible();
  expect(mutate).toHaveBeenCalledWith('POST', '/v1/plugins/agents/run/run-a/correct', { message: 'Narrow scope' });
  emit('correction:ack', { runId: 'other', correctionId: 'corr', applied: true });
  expect(screen.queryByText('Correction applied')).toBeNull();
  emit('correction:ack', { runId, correctionId: 'corr', applied: true });
  expect(screen.getByText('Correction applied')).toBeVisible();
  expect(button('Stop')).toBeEnabled();
});

// case: S-364.33, S-365.2
it('queues, edits and deletes a pending message and follows its successor once', async () => {
  const { user } = openChat();
  snapshot();
  const queue = base + '/queue';
  mutate.mockImplementationOnce(async (_method, _url, input) => ({
    outcome: 'queued', queueRevision: 1, pendingMessages: [input],
  }));
  await user.type(composer(), 'Next task');
  await user.click(button('More message actions'));
  const queueItem = await screen.findByRole('menuitem', { name: /Queue message/ });
  await waitFor(() => expect(queueItem).toBeVisible());
  await user.click(queueItem);
  expect(await screen.findByText('Next task')).toBeVisible();
  const id = mutate.mock.calls[0]![2].id;
  expect(mutate).toHaveBeenCalledWith('POST', queue, { id, text: 'Next task' });
  await user.click(button('Edit pending message'));
  fireEvent.change(screen.getByRole('textbox', { name: 'Edit pending message' }), { target: { value: 'Edited' } });
  mutate.mockResolvedValueOnce({ outcome: 'updated', queueRevision: 2, pendingMessages: [{ id, text: 'Edited' }] });
  await user.click(button('Save pending message'));
  expect(screen.getByText('Edited')).toBeVisible();
  expect(mutate).toHaveBeenCalledWith('PATCH', queue + '/' + id, { id, text: 'Edited' });
  mutate.mockResolvedValueOnce({ outcome: 'deleted', queueRevision: 3, pendingMessages: [] });
  await user.click(button('Delete pending message'));
  expect(screen.queryByText('Edited')).toBeNull();
  expect(mutate).toHaveBeenCalledWith('DELETE', queue + '/' + id, { id });
  await user.type(composer(), 'Follow up{Shift>}{Enter}{/Shift}');
  expect(composer()).toHaveValue('Follow up\n');
  mutate.mockImplementationOnce(async (_method, _url, input) => ({
    outcome: 'queued', queueRevision: 4, pendingMessages: [input],
  }));
  await user.keyboard('{Enter}');
  expect(await screen.findByText('Follow up')).toBeVisible();
  emit('run:completed', { runId, success: true, seq: 4 });
  emit('session:queue', { queueRevision: 5, pendingMessages: [] });
  const next = { runId: 'next', userTurn: { ...userTurn, id: 'next-message', sequence: 3,
    steps: [{ ...userTurn.steps[0], content: 'Follow up' }] } };
  emit('session:run', next);
  emit('session:run', next);
  expect(screen.getAllByText('Follow up')).toHaveLength(1);
  mutate.mockResolvedValueOnce({ runId: 'next', stopped: true, finalStatus: 'stopping' });
  await user.click(button('Stop'));
  expect(mutate).toHaveBeenLastCalledWith('POST', '/v1/plugins/agents/run/next/stop', expect.objectContaining({ reason: 'Stopped by user' }));
  expect(mutate.mock.calls.some(([, path]) => path.endsWith('/run'))).toBe(false);
});

// case: S-365.3
it('disables stop while work settles and waits for completion before showing stopped', async () => {
  const { user } = openChat();
  snapshot();
  mutate.mockResolvedValueOnce({ runId, stopped: true, finalStatus: 'stopping' });
  await user.click(button('Stop'));
  expect(screen.getByText('Stopping after current work settles')).toBeVisible();
  expect(button('Stop')).toBeDisabled();
  emit('run:completed', { runId, success: false, stopped: true, seq: 4 });
  expect(screen.getByText('Run stopped')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  expect(mutate).toHaveBeenCalledTimes(1);
});

// case: S-365.5
it('shows persisted history after an interruption without replaying the run', () => {
  const first = openChat();
  snapshot();
  expect(button('Stop')).toBeEnabled();
  first.unmount();
  openChat();
  snapshot({ activeTurns: [], activeRunId: undefined, recoveryStatus: 'interrupted' });
  expect(screen.getByText('Inspect files')).toBeVisible();
  expect(screen.getByText('Run interrupted')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  expect(mutate).not.toHaveBeenCalled();
});

// case: S-364.35, S-364.37
it('filters commands, resolves an extension locally and inserts enabled skills without sending', async () => {
  data.set('/v1/plugins/agents/commands', { commands: createSlashCommandRegistry([
    { name: 'outline', kind: 'client', target: 'plan', description: 'Draft an implementation outline' },
  ]) });
  data.set('/v1/plugins/agents/settings/skills', { skills: [
    { name: 'review', description: 'Review changes', enabled: true },
    { name: 'disabled', description: 'Disabled skill', enabled: false },
  ] });
  const { user } = openChat();
  expect(screen.queryByRole('button', { name: 'Workspace settings' })).toBeNull();
  await user.click(button('Add to conversation'));
  const attachItem = await screen.findByRole('menuitem', { name: 'Attach files' });
  await waitFor(() => expect(attachItem).toBeVisible());
  await user.click(screen.getByRole('menuitem', { name: /^Commands/ }));
  expect(screen.getByRole('option', { name: /\/outline/ })).toHaveTextContent('Draft an implementation outline');
  expect(screen.queryByRole('option', { name: /worktree|disabled/ })).toBeNull();
  expect(screen.getByRole('option', { name: /review/ })).toHaveTextContent('Review changes');
  await user.click(screen.getByRole('option', { name: /\/help/ }));
  // rc-util hardcodes useId() to 'test-id' in NODE_ENV=test, colliding aria-labelledby across AntD portals.
  let help!: HTMLElement;
  await waitFor(() => {
    const dialog = screen.getAllByRole('dialog').find(el => within(el).queryByText('Composer commands'));
    expect(dialog).toBeDefined();
    help = dialog!;
  });
  await waitFor(() => expect(help).toBeVisible());
  expect(help).toHaveTextContent('/outline');
  expect(help).not.toHaveTextContent('/worktree');
  await user.click(within(help).getByRole('button', { name: 'Close' }));
  enter('/out');
  expect(button('Remove plan mode')).toBeVisible();
  enter('/execute');
  expect(screen.queryByRole('button', { name: 'Remove plan mode' })).toBeNull();
  await user.type(composer(), '/rev{ArrowDown}{Enter}');
  expect(composer()).toHaveValue('$review ');
  expect(mutate).not.toHaveBeenCalled();
});

// case: S-364.36
it('previews the requested compaction and applies only the reviewed proposal', async () => {
  data.set(base + '/context', { sources: [], totalTokens: 1000, modelWindowTokens: 10000, cache: { status: 'unknown' } });
  const { user } = openChat();
  enter('/compact');
  expect(composer()).toHaveValue('/compact ');
  mutate.mockResolvedValueOnce({ proposalId: 'proposal', summary: 'Preserve findings', beforeTokens: 1000, afterTokens: 400 });
  enter('/compact Keep review');
  await waitFor(() => expect(screen.getByText('Preserve findings')).toBeVisible(), { timeout: 5000 });
  expect(screen.getByLabelText('Compaction instructions')).toHaveValue('Keep review');
  expect(mutate.mock.calls).toEqual([['POST', base + '/compaction', { instructions: 'Keep review' }]]);
  mutate.mockResolvedValueOnce({ applied: true });
  await user.click(button('Apply compaction'));
  expect(screen.queryByText('Preserve findings')).toBeNull();
  expect(mutate).toHaveBeenLastCalledWith('POST', base + '/compaction/proposal', { id: 'proposal', apply: true });
});

// case: S-368.1
it('resets unsupported effort when changing tier and reloads the saved choice for this chat', async () => {
  data.set('/v1/plugins/agents/models/capabilities', {
    tiers: ['auto', 'small', 'medium', 'large'],
    effortsByTier: { small: ['default', 'low'], medium: ['default'], large: ['default', 'high'] },
  });
  mutate.mockImplementation(async (_method, url, modelSettings) => {
    data.set(url, { modelSettings });
    return { session: { modelSettings } };
  });
  const { user, unmount } = openChat();
  await user.click(button('Model settings'));
  for (const name of ['Small', 'low', 'Medium', 'Large', 'high']) {
    const radio = await screen.findByRole('radio', { name });
    await user.click(radio.closest('label') ?? radio);
    expect(radio).toBeChecked();
    if (name === 'Small') expect(screen.queryByRole('radio', { name: 'high' })).toBeNull();
    if (name === 'Medium') expect(screen.queryByRole('radio', { name: 'low' })).toBeNull();
  }
  expect(mutate).toHaveBeenCalledWith('PATCH', base + '/settings', { tier: 'medium', effort: 'default' });
  expect(mutate).toHaveBeenLastCalledWith('PATCH', base + '/settings', { tier: 'large', effort: 'high' });
  unmount();
  openChat();
  expect(button('Model settings')).toHaveTextContent(/Large.*high/);
});

// case: S-368.3, S-368.4
it('invalidates approval on revision changes and executes only the approved revision', async () => {
  const plan = { plan: { id: 'plan', task: 'Review changes', phases: [] },
    specMarkdown: 'Change src/value.ts exactly.', revision: 'rev-1' };
  data.set(base + '/plan', plan);
  mutate.mockResolvedValue({ runId });
  const { user } = openChat();
  await user.click(button('Toggle inspector'));
  await user.click(await screen.findByRole('tab', { name: 'Plan' }));
  await waitFor(() => expect(screen.getByText('Change src/value.ts exactly.')).toBeVisible(), { timeout: 5000 });
  expect(screen.getByText('Review changes')).toBeVisible();
  expect(button('Execute approved plan')).toBeDisabled();
  await user.click(button('Decline plan'));
  expect(mutate.mock.calls).toEqual([['POST', base + '/plan/decline', { revision: 'rev-1' }]]);
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Inspector' })).toBeNull(), { timeout: 5000 });
  await user.click(button('Toggle inspector'));
  await waitFor(() => expect(button('Approve plan')).toBeVisible(), { timeout: 5000 });
  await user.click(button('Approve plan'));
  expect(button('Execute approved plan')).toBeEnabled();
  data.set(base + '/plan', { ...plan, revision: 'rev-2' });
  snapshot({ activeTurns: [], activeRunId: undefined });
  expect(button('Execute approved plan')).toBeDisabled();
  await user.click(button('Approve plan'));
  await user.click(button('Execute approved plan'));
  expect(mutate).toHaveBeenLastCalledWith('POST', base + '/plan/execute', expect.objectContaining({ revision: 'rev-2' }));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Inspector' })).toBeNull(), { timeout: 5000 });
  expect(button('Stop')).toBeVisible();
});

// case: S-370.3
it('branches from the selected earlier turn and opens the returned session', async () => {
  data.set('/v1/plugins/agents/sessions?limit=1000', { sessions: [
    { id: sessionId, name: 'First chat' }, { id: 'branch', name: 'Branched chat' },
  ] });
  data.set('/v1/plugins/agents/sessions/branch/turns', { turns: [userTurn] });
  mutate.mockResolvedValueOnce({ session: { id: 'branch' } });
  const { user } = openChat();
  snapshot({ activeTurns: [], activeRunId: undefined, completedTurns: [
    userTurn, { ...assistant, completedAt: stamp, status: 'completed' },
  ] });
  const actions = screen.getAllByRole('button', { name: 'Branch from turn' });
  expect(actions).toHaveLength(2);
  await user.click(actions[0]!);
  expect(mutate).toHaveBeenCalledWith('POST', base + '/branch', { turnId: userTurn.id });
  expect(await screen.findByRole('heading', { name: 'Branched chat' })).toBeVisible();
  expect(screen.queryByText('Inspecting files')).toBeNull();
});

// case: S-367.3, S-367.7, S-369.1, S-369.6
it('sends workspace only on creation, keeping the access policy separate on follow-up', async () => {
  const user = userEvent.setup({ delay: null });
  const view = render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  expect(button('Workspace settings')).toHaveTextContent('Current branch');
  enter('Inspect files');
  await waitFor(() => expect(composer()).toHaveValue('Inspect files'));
  expect(mutate.mock.calls[0]?.[2]).toMatchObject({ workspace: undefined, sessionId: undefined, toolPolicy: { mode: 'ask' } });
  await user.click(button('Workspace settings'));
  const worktreeRadio = await screen.findByRole('radio', { name: 'Isolated worktree' });
  await user.click(worktreeRadio.closest('label') ?? worktreeRadio);
  await user.type(screen.getByLabelText('Source ref'), 'main');
  await user.click(button('Tool access'));
  const autoRadio = await screen.findByRole('radio', { name: 'Auto' });
  await user.click(autoRadio.closest('label') ?? autoRadio);
  mutate.mockResolvedValueOnce({ sessionId, runId, userTurn });
  enter('Inspect files');
  expect(await screen.findByRole('heading', { name: 'First chat' })).toBeVisible();
  expect(mutate.mock.calls[1]?.[2]).toMatchObject({
    workspace: { mode: 'worktree', sourceRef: 'main' }, toolPolicy: { mode: 'auto' },
  });
  expect(screen.queryByRole('button', { name: 'Workspace settings' })).toBeNull();
  view.unmount();
  openChat();
  expect(button('Tool access')).toHaveTextContent('Ask');
  expect(screen.queryByRole('button', { name: 'Workspace settings' })).toBeNull();
  enter('Check for regressions');
  await waitFor(() => expect(composer()).toHaveValue('Check for regressions'));
  expect(mutate.mock.calls[2]?.[2]).toMatchObject({ sessionId, workspace: undefined, toolPolicy: { mode: 'ask' } });
});

// case: S-374.4
it('shows only this chat’s pending MCP changes and waits for an explicit decision after scope review', async () => {
  const proposal = {
    proposalId: 'new-server', sessionId, status: 'pending', scope: 'project', projectId: 'project-a',
    operation: 'add', serverId: 'search', config: {
      name: 'Search', transport: 'http', url: 'https://example.test/mcp', enabled: true,
      allowedTools: Array.from({ length: 42 }, (_, index) => 'tool-' + index),
    },
  };
  data.set('/v1/platform/mcp/proposals', { proposals: [
    proposal, { ...proposal, sessionId: 'other', proposalId: 'other' },
    { ...proposal, status: 'declined', proposalId: 'closed' },
  ] });
  mutate.mockResolvedValue({});
  const { user } = openChat();
  expect(screen.getByText('Confirmation can activate this server and start a connection.')).toBeVisible();
  expect(screen.getAllByRole('button', { name: 'Confirm change' })).toHaveLength(1);
  await user.click(screen.getByText('View all 42 allowed tools'));
  expect(await screen.findByText('tool-19')).toBeVisible();
  expect(screen.queryByText('tool-20')).toBeNull();
  await user.click(button('Next'));
  expect(screen.getByText('tool-20')).toBeVisible();
  await user.type(screen.getByLabelText('Filter allowed tools'), 'tool-41');
  expect(screen.getByText('tool-41')).toBeVisible();
  expect(screen.queryByText('tool-20')).toBeNull();
  expect(mutate).not.toHaveBeenCalled();
  await user.click(button('Decline change'));
  expect(mutate.mock.calls).toEqual([['POST', '/v1/platform/mcp/proposals/new-server/decline',
    { proposalId: 'new-server', decision: 'decline', scope: 'project', projectId: 'project-a' }]]);
  data.set('/v1/platform/mcp/proposals', { proposals: [{ ...proposal, proposalId: 'revised' }] });
  snapshot({ activeTurns: [], activeRunId: undefined });
  await user.click(button('Confirm change'));
  expect(mutate).toHaveBeenLastCalledWith('POST', '/v1/platform/mcp/proposals/revised/approve',
    { proposalId: 'revised', decision: 'approve', scope: 'project', projectId: 'project-a' });
});

// case: S-364.19, S-364.25, S-365.4
it('keeps newer streamed text across stale snapshots, tool activity and duplicate completion', async () => {
  openChat();
  snapshot({ activeTurns: [{ ...assistant, steps: [] }] });
  const patch = (seq: number, kind: string, step: object) =>
    emit('turn:delta', { delta: { seq, kind, turnId: assistant.id, step } });
  patch(4, 'turn:step:appended', assistant.steps[0]!);
  expect(await screen.findByText('Inspecting files')).toBeVisible();
  expect(screen.getAllByRole('button', { name: 'Copy message' })).toHaveLength(1);
  const tool = { id: 'read', type: 'tool_use', toolName: 'fs_read', timestamp: stamp,
    input: { path: 'example.ts' }, status: 'pending' };
  patch(5, 'turn:step:appended', tool);
  expect(screen.getByRole('button', { name: /1 action/ })).toBeVisible();
  const finalText = { ...assistant.steps[0], content: 'Inspecting files. All checked.' };
  patch(6, 'turn:step:updated', finalText);
  snapshot({ seq: 4 });
  expect(screen.getByText(finalText.content)).toBeVisible();
  expect(button('Stop')).toBeEnabled();
  patch(7, 'turn:step:updated', { ...tool, status: 'done', success: true });
  emit('turn:delta', { delta: { kind: 'turn:status', seq: 8, turnId: assistant.id, status: 'completed', completedAt: stamp } });
  emit('run:completed', { runId, seq: 9, success: true });
  emit('run:completed', { runId, seq: 9, success: true });
  expect(screen.getAllByRole('button', { name: 'Copy message' })).toHaveLength(2);
  expect(screen.getAllByText(finalText.content)).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
});

for (const [finalStatus, explanation] of [
  ['not_found', 'Run was not found'],
  ['already_completed', 'Run already finished'],
]) {
  // case: S-365.6
  it(`explains a recovered stop outcome of ${finalStatus} without reporting success`, async () => {
    const { user } = openChat();
    snapshot();
    mutate.mockResolvedValueOnce({ runId, stopped: false, finalStatus });
    await user.click(button('Stop'));
    expect(await screen.findByText(explanation!)).toBeInTheDocument();
    expect(screen.queryByText('Run stopped')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(mutate.mock.calls).toEqual([['POST', '/v1/plugins/agents/run/run-a/stop', { reason: 'Stopped by user' }]]);
  });
}

// case: S-488.1
it('retries the runner list after a failure and allows Codex with Ask', async () => {
  backendFailed = true;
  const page = () => <MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>;
  const view = render(page());
  const user = userEvent.setup({ delay: null });
  await user.click(button('Model settings'));
  await user.click(button('Retry loading runners'));
  expect(refetchBackends).toHaveBeenCalledOnce();
  backendFailed = false;
  data.set('/v1/plugins/agents/backends', { securedMode: false, backends: [
    { id: 'native', label: 'Native', kind: 'native', implemented: true, available: true, enabled: true },
    { id: 'codex', label: 'Codex CLI', kind: 'cli', implemented: true, available: true, enabled: true },
  ] });
  view.rerender(page());
  expect(screen.queryByRole('button', { name: 'Retry loading runners' })).toBeNull();
  await user.click(screen.getByText('Codex'));
  await waitFor(() => expect(screen.getByText('Codex uses the selected KB Labs tool permissions.')).toBeVisible());
  expect(button('Tool access')).toHaveTextContent('Ask');
});

// case: S-369.5, S-413.3
it('exposes exactly three switchable Tool access modes (Ask, Auto, Full) without Read-only or Open Activity', async () => {
  const page = () => <MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>;
  render(page());
  const user = userEvent.setup({ delay: null });
  await user.click(button('Tool access'));
  expect(screen.queryByRole('link', { name: 'Open Activity' })).toBeNull();
  expect(await screen.findByRole('button', { name: 'Manage command permissions' })).toBeInTheDocument();
  expect(screen.queryByRole('radio', { name: 'Read-only' })).toBeNull();
  expect(screen.getByRole('radio', { name: 'Ask' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Auto' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Full access' })).toBeInTheDocument();
});

// case: S-413.3
it('locks Tool access to Read-only when the opened session has accessProfileId read-only', async () => {
  data.set('/v1/plugins/agents/sessions?limit=1000', {
    sessions: [{ id: sessionId, name: 'Read-only chat', accessProfileId: 'read-only' }],
  });
  const { user } = openChat();
  snapshot({ activeRunId: null, activeTurns: [], runStatus: 'idle' });
  await waitFor(() => expect(button('Tool access')).toHaveTextContent('Read-only'));
  await user.click(button('Tool access'));
  expect(screen.queryByRole('radio', { name: 'Ask' })).toBeNull();
  expect(screen.queryByRole('radio', { name: 'Auto' })).toBeNull();
  expect(screen.queryByRole('radio', { name: 'Full access' })).toBeNull();
  expect(screen.getByText(/started in Read-only mode/i)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Manage command permissions' })).toBeNull();
});

// case: S-492.13
it('hides Read-only in Tool access when active runner has controlledReadOnly false', async () => {
  data.set('/v1/plugins/agents/backends', {
    securedMode: false,
    backends: [
      {
        id: 'native', label: 'Native', kind: 'native', implemented: true, available: true, enabled: true,
        controlledReadOnly: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
      },
      {
        id: 'agy', label: 'Antigravity (AGY)', kind: 'cli', implemented: true, available: true, enabled: true,
        controlledReadOnly: false, supportsExecuteWithPolicy: ['full'],
      },
    ],
  });
  render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  const user = userEvent.setup({ delay: null });
  await user.click(button('Model settings'));
  await user.click(screen.getByText('AGY'));
  await user.click(button('Tool access'));
  expect(screen.queryByRole('radio', { name: 'Read-only' })).toBeNull();
  expect(screen.getByRole('radio', { name: 'Full access' })).toBeInTheDocument();
});

// case: S-492.11
it('renders UISelect model picker with context windows for Codex CLI and updates efforts', async () => {
  data.set('/v1/plugins/agents/backends', {
    securedMode: false,
    backends: [
      {
        id: 'native', label: 'Native', kind: 'native', implemented: true, available: true, enabled: true,
        supportsTierRouting: true, supportsAutoEscalation: true, supportsResponseMode: true, supportsCompaction: true,
        supportsModelSelection: false, supportsEffortSelection: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
      },
      {
        id: 'codex', label: 'Codex CLI', kind: 'cli', implemented: true, available: true, enabled: true,
        supportsTierRouting: false, supportsAutoEscalation: false, supportsResponseMode: false, supportsCompaction: false,
        supportsModelSelection: true, supportsEffortSelection: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
        defaultModel: 'gpt-6.3-astra', defaultEffort: 'medium',
        models: [
          { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', defaultEffort: 'low', supportedEfforts: ['low', 'medium', 'high', 'persistent'], contextWindow: 272000 },
          { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', defaultEffort: 'low', supportedEfforts: ['low', 'medium', 'high'], contextWindow: 500000 },
        ],
      },
    ],
  });
  render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  const user = userEvent.setup({ delay: null });
  await user.click(button('Model settings'));
  await user.click(screen.getByText('Codex'));
  expect(screen.getByRole('combobox', { name: 'Model' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Persistent' })).toBeInTheDocument();
  expect(screen.getByText('Persistent')).toBeInTheDocument();
  const selector = document.querySelector('.ant-popover .ant-select-selector') as HTMLElement;
  expect(selector).toBeTruthy();
  fireEvent.mouseDown(selector);
  const solOption = await screen.findByText('GPT-6.2-Sol');
  expect(await screen.findByText('500K')).toBeInTheDocument();
  await user.click(solOption);
  expect(screen.queryByRole('radio', { name: 'Persistent' })).toBeNull();
  expect(button('Model settings')).toHaveTextContent('GPT-6.2-Sol · Medium');
});

// case: S-492.11
it('renders UISelect instead of UISegmented when an external model exposes more than 4 effort levels', async () => {
  data.set('/v1/plugins/agents/backends', {
    securedMode: false,
    backends: [
      {
        id: 'native', label: 'Native', kind: 'native', implemented: true, available: true, enabled: true,
        supportsTierRouting: true, supportsAutoEscalation: true, supportsResponseMode: true, supportsCompaction: true,
        supportsModelSelection: false, supportsEffortSelection: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
      },
      {
        id: 'codex', label: 'Codex CLI', kind: 'cli', implemented: true, available: true, enabled: true,
        supportsTierRouting: false, supportsAutoEscalation: false, supportsResponseMode: false, supportsCompaction: false,
        supportsModelSelection: true, supportsEffortSelection: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
        defaultModel: 'gpt-6.3-astra', defaultEffort: 'medium',
        models: [
          {
            id: 'gpt-6.3-astra',
            label: 'GPT-6.3-Astra',
            defaultEffort: 'medium',
            supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
            contextWindow: 272000,
          },
        ],
      },
    ],
  });
  render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  const user = userEvent.setup({ delay: null });
  await user.click(button('Model settings'));
  await user.click(screen.getByText('Codex'));
  expect(screen.getByRole('combobox', { name: 'Reasoning effort' })).toBeInTheDocument();
  expect(screen.queryByRole('radio', { name: 'Persistent' })).toBeNull();
  expect(button('Model settings')).toHaveTextContent('GPT-6.3-Astra · Medium');
  const effortSelector = document.querySelectorAll('.ant-popover .ant-select-selector')[1] as HTMLElement;
  expect(effortSelector).toBeTruthy();
  fireEvent.mouseDown(effortSelector);
  expect(await screen.findByText('Extra high')).toBeInTheDocument();
  expect(screen.getByText('Max')).toBeInTheDocument();
  const ultraOption = screen.getByText('Ultra');
  expect(screen.getByText('Persistent')).toBeInTheDocument();
  await user.click(ultraOption);
  expect(button('Model settings')).toHaveTextContent('GPT-6.3-Astra · Ultra');
});

// case: S-492.14
it('never leaks an in-flight AGY limits refresh into Codex when switching runners', async () => {
  let resolveAgyRefresh!: (value: unknown) => void;
  mutate.mockImplementation((_method, url) => {
    if (url.includes('/backends/agy/limits/refresh')) {
      return new Promise((resolve) => { resolveAgyRefresh = resolve; });
    }
    return Promise.reject(new Error(`Unexpected mutation: ${url}`));
  });
  data.set('/v1/plugins/agents/backends', {
    securedMode: false,
    backends: [
      {
        id: 'native', label: 'Native', kind: 'native', implemented: true, available: true, enabled: true,
        supportsTierRouting: true, supportsAutoEscalation: true, supportsResponseMode: true, supportsCompaction: true,
        supportsModelSelection: false, supportsEffortSelection: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
      },
      {
        id: 'codex', label: 'Codex CLI', kind: 'cli', implemented: true, available: true, enabled: true,
        supportsTierRouting: false, supportsAutoEscalation: false, supportsResponseMode: false, supportsCompaction: false,
        supportsModelSelection: true, supportsEffortSelection: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
        defaultModel: 'gpt-6.3-astra', defaultEffort: 'medium',
        models: [
          { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'], contextWindow: 272000 },
        ],
      },
      {
        id: 'agy', label: 'Antigravity (AGY)', kind: 'cli', implemented: true, available: true, enabled: true,
        supportsTierRouting: false, supportsAutoEscalation: false, supportsResponseMode: false, supportsCompaction: false,
        supportsModelSelection: true, supportsEffortSelection: false, supportsExecuteWithPolicy: ['full'],
        defaultModel: 'gemini-3-flash',
        models: [
          { id: 'gemini-3-flash', label: 'Gemini 3 Flash', contextWindow: 1000000 },
        ],
      },
    ],
  });
  data.set('/v1/plugins/agents/limits?backendId=agy&modelId=gemini-3-flash', {
    schemaVersion: 1,
    snapshots: [{
      schemaVersion: 1, source: 'agy', scope: 'runner', enforcement: 'advisory', backendId: 'agy',
      status: 'unavailable', stale: false, windows: [], code: 'limits_not_checked',
    }],
    effective: { state: 'unknown', bottlenecks: [] },
  });
  data.set('/v1/plugins/agents/limits?backendId=codex&modelId=gpt-6.3-astra', {
    schemaVersion: 1,
    snapshots: [{
      schemaVersion: 1, source: 'codex', scope: 'runner', enforcement: 'advisory', backendId: 'codex',
      status: 'unsupported', stale: false, windows: [], code: 'limits_unsupported',
    }],
    effective: { state: 'unknown', bottlenecks: [] },
  });

  render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  const user = userEvent.setup({ delay: null });
  await user.click(button('Model settings'));
  await user.click(screen.getByText('AGY'));
  await waitFor(() => expect(resolveAgyRefresh).toBeTypeOf('function'));

  await user.click(screen.getByText('Codex'));
  await act(async () => {
    resolveAgyRefresh({
      schemaVersion: 1,
      snapshots: [
        {
          schemaVersion: 1, source: 'agy', scope: 'runner', enforcement: 'advisory', backendId: 'agy', modelGroup: 'gemini',
          status: 'ok', stale: false,
          windows: [{ id: 'weekly', metric: 'provider-capacity', period: 'unknown', balance: { kind: 'percentage', remainingPercent: 34 } }],
        },
        {
          schemaVersion: 1, source: 'agy', scope: 'runner', enforcement: 'advisory', backendId: 'agy', modelGroup: 'claude-gpt',
          status: 'ok', stale: false,
          windows: [{ id: 'weekly', metric: 'provider-capacity', period: 'unknown', balance: { kind: 'percentage', remainingPercent: 90 } }],
        },
      ],
      effective: { state: 'available', bottlenecks: [{ source: 'agy', scope: 'runner', windowId: 'weekly', modelGroup: 'gemini', remainingPercent: 34 }] },
    });
  });

  expect(screen.getByText('Provider does not report remaining quota.')).toBeInTheDocument();
  expect(screen.queryByText('Limits · Antigravity (AGY)')).toBeNull();
  expect(screen.queryByText('Gemini')).toBeNull();
  expect(screen.queryByText('Claude & GPT')).toBeNull();
  expect(screen.queryByText('34%')).toBeNull();
});

// case: S-495.2, S-495.8
it('renders inline plugin surfaces via UISurfaceSlot and inserts draft text without auto-sending', async () => {
  const { StudioSurfaceHostProvider } = await import('@kb-labs/sdk/studio');
  const surface = {
    schema: 'kb.studio-surface/1' as const,
    instanceId: 'agent-desk:br_1',
    provider: 'plugin' as const,
    ownerId: '@kb-labs/agent-desk',
    surfaceId: 'agent-desk.session-card',
    propsVersion: 1,
    placement: 'inline' as const,
    props: { sessionId: 'br_1', url: 'http://localhost:3040/p/agent' },
    fallback: { title: 'Agent Desk', summary: 'http://localhost:3040/p/agent' },
  };
  data.set(base + '/turns', {
    turns: [{
      id: 'assistant-surface',
      type: 'assistant',
      sequence: 2,
      startedAt: stamp,
      completedAt: stamp,
      status: 'completed',
      metadata: { agentId: 'orchestrator', runId },
      steps: [
        {
          id: 'tool-1',
          type: 'tool_use',
          timestamp: stamp,
          toolName: 'agent-desk:open',
          input: { url: 'http://localhost:3040/p/agent' },
          status: 'done',
          success: true,
          metadata: { surfaces: [surface] },
        },
        { id: 'txt-1', type: 'text', timestamp: stamp, role: 'assistant', content: 'Opened browser session.' },
      ],
    }],
    total: 1,
  });
  const user = userEvent.setup({ delay: null });
  render(
    <StudioSurfaceHostProvider renderSurface={({ descriptor, bridge }) => (
      <div data-testid="mounted-surface">
        <span>{descriptor.surfaceId}</span>
        <button type="button" onClick={() => bridge?.insertDraft?.('Checked ' + String(descriptor.props.url))}>
          Insert draft
        </button>
      </div>
    )}>
      <MemoryRouter initialEntries={['/p/agent?session=' + sessionId]}>
        <AgentsPage />
      </MemoryRouter>
    </StudioSurfaceHostProvider>,
  );
  expect(await screen.findByTestId('mounted-surface')).toHaveTextContent('agent-desk.session-card');
  await user.click(screen.getByRole('button', { name: 'Insert draft' }));
  expect(composer()).toHaveValue('Checked http://localhost:3040/p/agent');
  expect(mutate).not.toHaveBeenCalled();
});

// case: S-495.2
it('docks multiple plugin surfaces as tabs inside RightInspector and switches cleanly', async () => {
  const { StudioSurfaceHostProvider } = await import('@kb-labs/sdk/studio');
  const surfaceA = {
    schema: 'kb.studio-surface/1' as const,
    instanceId: 'agent-desk:br_1',
    provider: 'plugin' as const,
    ownerId: '@kb-labs/agent-desk',
    surfaceId: 'agent-desk.session-card',
    propsVersion: 1,
    placement: 'inline' as const,
    props: { sessionId: 'br_1' },
    fallback: { title: 'Stand Desktop' },
  };
  const surfaceB = {
    schema: 'kb.studio-surface/1' as const,
    instanceId: 'agent-desk:br_2',
    provider: 'plugin' as const,
    ownerId: '@kb-labs/agent-desk',
    surfaceId: 'agent-desk.session-card',
    propsVersion: 1,
    placement: 'inline' as const,
    props: { sessionId: 'br_2' },
    fallback: { title: 'Stand Mobile' },
  };
  data.set(base + '/turns', {
    turns: [{
      id: 'assistant-multi-surface',
      type: 'assistant',
      sequence: 2,
      startedAt: stamp,
      completedAt: stamp,
      status: 'completed',
      metadata: { agentId: 'orchestrator', runId },
      steps: [
        {
          id: 'tool-1',
          type: 'tool_use',
          timestamp: stamp,
          toolName: 'agent-desk:open',
          input: {},
          status: 'done',
          success: true,
          metadata: { surfaces: [surfaceA, surfaceB] },
        },
        { id: 'txt-1', type: 'text', timestamp: stamp, role: 'assistant', content: 'Opened two sessions.' },
      ],
    }],
    total: 1,
  });
  const user = userEvent.setup({ delay: null });
  render(
    <StudioSurfaceHostProvider renderSurface={({ descriptor, placement, bridge }) => {
      const effectivePlacement = placement ?? descriptor.placement;
      if (effectivePlacement === 'inspector') {
        return (
          <div data-testid="inspector-surface">
            {descriptor.instanceId} ({effectivePlacement})
          </div>
        );
      }
      return (
        <button type="button" onClick={() => bridge?.openInspector?.(descriptor)}>
          Dock {descriptor.fallback?.title ?? descriptor.instanceId}
        </button>
      );
    }}>
      <MemoryRouter initialEntries={['/p/agent?session=' + sessionId]}>
        <AgentsPage />
      </MemoryRouter>
    </StudioSurfaceHostProvider>,
  );

  await user.click(await screen.findByRole('button', { name: 'Dock Stand Desktop' }));
  expect(await screen.findByTestId('inspector-surface')).toHaveTextContent('agent-desk:br_1 (inspector)');

  await user.click(screen.getByRole('button', { name: 'Dock Stand Mobile' }));
  expect(await screen.findByTestId('inspector-surface')).toHaveTextContent('agent-desk:br_2 (inspector)');

  // Both widget tabs coexist in the unified browser tab strip
  const widgetTabA = screen.getByRole('tab', { name: 'Stand Desktop' });
  const widgetTabB = screen.getByRole('tab', { name: 'Stand Mobile' });
  expect(widgetTabB).toHaveAttribute('aria-selected', 'true');
  expect(widgetTabA).toHaveAttribute('aria-selected', 'false');

  // Switch to always-visible core Changes tab in 1 click, then back to Stand Desktop widget tab
  await user.click(screen.getByRole('tab', { name: 'Changes' }));
  expect(screen.queryByTestId('inspector-surface')).toBeNull();
  await user.click(widgetTabA);
  expect(await screen.findByTestId('inspector-surface')).toHaveTextContent('agent-desk:br_1 (inspector)');

  // Close Stand Desktop tab — automatically falls back to Stand Mobile
  const closeStandDesktopBtn = screen.getByRole('button', { name: 'Close Stand Desktop' });
  await user.click(closeStandDesktopBtn);
  expect(await screen.findByTestId('inspector-surface')).toHaveTextContent('agent-desk:br_2 (inspector)');
  expect(screen.queryByRole('tab', { name: 'Stand Desktop' })).toBeNull();
});

// case: S-484.11, S-484.12
it('supports Tab completion in the floating command palette and opens an agent tab from ComposerDock', async () => {
  data.set('/v1/plugins/agents/commands', { commands: createSlashCommandRegistry() });
  data.set(base + '/turns', {
    turns: [{
      id: 'assistant-swarm',
      type: 'assistant',
      sequence: 2,
      startedAt: stamp,
      completedAt: null,
      status: 'streaming',
      metadata: { agentId: 'orchestrator', runId },
      steps: [
        { type: 'subagent', id: 's1', turnId: 's1', timestamp: stamp, agentName: 'Perf Scanner', task: 'Profile renders', status: 'running' },
        { type: 'subagent', id: 's2', turnId: 's2', timestamp: stamp, agentName: 'Bundle Verifier', task: 'Build remote', status: 'failed', summary: 'Hex fallback found' },
      ],
    }],
    total: 1,
  });
  const { user } = openChat();

  // Floating command palette: Tab selects highlighted command; Escape dismisses without clearing draft
  await user.type(composer(), '/comp');
  expect(screen.getByRole('listbox', { name: 'Composer suggestions' })).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('listbox', { name: 'Composer suggestions' })).toBeNull();
  expect(composer()).toHaveValue('/comp');
  await user.type(composer(), 'a');
  await user.keyboard('{Tab}');
  expect(composer()).toHaveValue('/compact ');

  // ComposerDock: click priority failing worker opens drill-down directly inside Runs tab
  await user.click(screen.getByRole('button', { name: 'Bundle Verifier' }));
  expect(await screen.findByRole('tab', { name: 'Runs' })).toHaveAttribute('aria-selected', 'true');
  const inspectorEl = screen.getByRole('complementary', { name: 'Inspector' });
  expect(within(inspectorEl).getByText('Bundle Verifier')).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('Hex fallback found');
});

// case: S-492.13
it('never silently escalates Ask to Full access when selecting AGY and preserves unsent draft', async () => {
  data.set('/v1/plugins/agents/backends', {
    securedMode: false,
    backends: [
      {
        id: 'native', label: 'Native', kind: 'native', implemented: true, available: true, enabled: true,
        controlledReadOnly: true, supportsTierRouting: true, supportsAutoEscalation: true,
        supportsResponseMode: true, supportsCompaction: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
      },
      {
        id: 'agy', label: 'Antigravity (AGY)', kind: 'cli', implemented: true, available: true, enabled: true,
        controlledReadOnly: false, supportsTierRouting: false, supportsAutoEscalation: false,
        supportsResponseMode: false, supportsCompaction: false, supportsModelSelection: true,
        supportsEffortSelection: false, supportsExecuteWithPolicy: ['full'],
        models: [{ id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' }],
      },
    ],
  });
  render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  const user = userEvent.setup({ delay: null });

  await user.type(composer(), 'Draft stays safe');
  await user.click(button('Model settings'));
  await user.click(screen.getByText('AGY'));

  // P0 invariant: Tool access MUST stay on Ask, never silently escalate to Full.
  expect(button('Tool access')).toHaveTextContent('Ask');
  expect(button('Send')).toBeDisabled();
  expect(composer()).toHaveValue('Draft stays safe');
  expect(screen.getByText(/was kept unchanged/)).toBeVisible();
  expect(button('Switch to Full access')).toBeVisible();
  expect(button('Use KB Labs Native')).toBeVisible();
});

it('remembers explicit Full access choice for AGY across remounts without escalating Native', async () => {
  data.set('/v1/plugins/agents/backends', {
    securedMode: false,
    backends: [
      {
        id: 'native', label: 'Native', kind: 'native', implemented: true, available: true, enabled: true,
        controlledReadOnly: true, supportsTierRouting: true, supportsAutoEscalation: true,
        supportsResponseMode: true, supportsCompaction: true, supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
      },
      {
        id: 'agy', label: 'Antigravity (AGY)', kind: 'cli', implemented: true, available: true, enabled: true,
        controlledReadOnly: false, supportsTierRouting: false, supportsAutoEscalation: false,
        supportsResponseMode: false, supportsCompaction: false, supportsModelSelection: true,
        supportsEffortSelection: false, supportsExecuteWithPolicy: ['full'],
        models: [{ id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' }],
      },
    ],
  });
  const first = render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  const user = userEvent.setup({ delay: null });

  await user.click(button('Model settings'));
  await user.click(screen.getByText('AGY'));
  expect(button('Tool access')).toHaveTextContent('Ask');
  expect(button('Switch to Full access')).toBeVisible();
  await user.click(button('Switch to Full access'));
  expect(button('Tool access')).toHaveTextContent('Full access');
  expect(screen.queryByRole('button', { name: 'Switch to Full access' })).toBeNull();
  first.unmount();

  data.set('/v1/plugins/agents/sessions?limit=1000', {
    sessions: [{ id: sessionId, name: 'AGY chat', backendId: 'agy' }],
  });
  const second = render(<MemoryRouter initialEntries={[`/p/agent?session=${sessionId}`]}><AgentsPage /></MemoryRouter>);
  await waitFor(() => expect(button('Tool access')).toHaveTextContent('Full access'));
  expect(screen.queryByRole('button', { name: 'Switch to Full access' })).toBeNull();
  second.unmount();

  render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  await user.click(button('Model settings'));
  await user.click(screen.getByText('AGY'));
  expect(button('Tool access')).toHaveTextContent('Full access');

  // Switching back to Native resets safely to Ask instead of leaking AGY's Full access.
  await user.click(screen.getByText('Native'));
  expect(button('Tool access')).toHaveTextContent('Ask');
});

// case: S-413.3
it('locks Tool access to Read-only from authoritative /approvals when session is absent from the capped list', async () => {
  data.set('/v1/plugins/agents/sessions?limit=1000', { sessions: [] });
  data.set(`/v1/plugins/agents/sessions/${sessionId}/approvals`, {
    acceptEdits: false,
    allowDevCommands: false,
    commands: [],
    accessProfile: 'read-only',
  });
  openChat();
  snapshot({ activeRunId: null, activeTurns: [], runStatus: 'idle' });
  await waitFor(() => expect(button('Tool access')).toHaveTextContent('Read-only'));
});

// case: S-369.21, S-369.22
it('clears Ask · Edits immediately on reset even if the follow-up GET fails', async () => {
  data.set('/v1/plugins/agents/sessions?limit=1000', {
    sessions: [{ id: sessionId, name: 'Edits chat', accessProfileId: 'all' }],
  });
  const approvalsUrl = `/v1/plugins/agents/sessions/${sessionId}/approvals`;
  data.set(approvalsUrl, {
    acceptEdits: true,
    allowDevCommands: false,
    commands: [],
    accessProfile: 'all',
  });
  mutate.mockImplementation((method, url) => {
    if (method === 'DELETE' && url.includes('/approvals')) {
      failingUrls.add(approvalsUrl);
      return Promise.resolve({ removed: 1 });
    }
    return Promise.resolve({});
  });
  const { user } = openChat();
  snapshot({ activeRunId: null, activeTurns: [], runStatus: 'idle' });
  await waitFor(() => expect(button('Tool access')).toHaveTextContent('Ask · Edits'));
  await user.click(button('Tool access'));
  await user.click(await screen.findByRole('button', { name: 'Reset for this chat' }));
  await waitFor(() => expect(button('Tool access')).toHaveTextContent('Ask'));
  expect(button('Tool access')).not.toHaveTextContent('Edits');
  expect(await screen.findByText('Could not refresh chat permissions.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
});

// case: S-413.4, S-413.5
it('allows selecting Codex Auto and submits toolPolicy mode auto', async () => {
  data.set('/v1/plugins/agents/backends', {
    securedMode: false,
    backends: [
      {
        id: 'native', label: 'Native', kind: 'native', implemented: true, available: true, enabled: true,
        supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
      },
      {
        id: 'codex', label: 'Codex CLI', kind: 'cli', implemented: true, available: true, enabled: true,
        supportsModelSelection: true, supportsEffortSelection: true,
        supportsExecuteWithPolicy: ['ask', 'auto', 'full'],
        defaultModel: 'gpt-6.3-astra', defaultEffort: 'medium',
        models: [
          { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'], contextWindow: 272000 },
        ],
      },
    ],
  });
  render(<MemoryRouter initialEntries={['/p/agent']}><AgentsPage /></MemoryRouter>);
  const user = userEvent.setup({ delay: null });
  await user.click(button('Model settings'));
  await user.click(screen.getByText('Codex'));
  await user.click(button('Tool access'));
  const autoRadio = await screen.findByRole('radio', { name: 'Auto' });
  await user.click(autoRadio.closest('label') ?? autoRadio);
  expect(button('Tool access')).toHaveTextContent('Auto');
  mutate.mockResolvedValueOnce({ sessionId, runId, userTurn });
  enter('Run checks in Codex Auto');
  await waitFor(() => expect(mutate).toHaveBeenCalled());
  expect(mutate.mock.calls.at(-1)?.[2]).toMatchObject({
    backendId: 'codex',
    toolPolicy: { mode: 'auto' },
  });
});
