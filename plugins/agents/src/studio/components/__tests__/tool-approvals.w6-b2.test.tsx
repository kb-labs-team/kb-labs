// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectToolApproval, ToolConfirmation } from '../../../contracts/index.js';
import { CommandPermissions } from '../CommandPermissions.js';
import { ToolApprovals } from '../ToolApprovals.js';

const approvalsFixture = vi.hoisted(() => ({
  version: 0,
  listeners: new Set<() => void>(),
  saved: [] as ProjectToolApproval[],
  answers: [] as Array<{ input: unknown; endpoint: string }>,
  mutations: [] as Array<{ input: unknown; endpoint: string }>,
  answerHandler: undefined as ((input: unknown) => Promise<void>) | undefined,
  subscribe(listener: () => void) {
    approvalsFixture.listeners.add(listener);
    return () => { approvalsFixture.listeners.delete(listener); };
  },
  changed() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  },
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  const react = await import('react');
  return {
    ...actual,
    useData: (endpoint: string) => {
      react.useSyncExternalStore(approvalsFixture.subscribe, () => approvalsFixture.version);
      return {
        data: endpoint.endsWith('/tool-approvals') ? { approvals: approvalsFixture.saved } : undefined,
        isLoading: false,
        isError: false,
        error: null,
        isFetching: false,
        refetch: async () => {
          approvalsFixture.changed();
          return { data: { approvals: approvalsFixture.saved } };
        },
      };
    },
    useMutateData: (endpoint: string | ((input: unknown) => string)) => {
      const [isLoading, setLoading] = react.useState(false);
      const target = (input: unknown) => typeof endpoint === 'string' ? endpoint : endpoint(input);
      const mutateAsync = async (input: unknown) => {
        const path = target(input);
        approvalsFixture.mutations.push({ input, endpoint: path });
        if (path === '/v1/plugins/agents/settings/tool-approvals') {
          const item = input as Pick<ProjectToolApproval, 'command' | 'cwd'>;
          if (item.command.includes('*')) throw new Error('Wildcards are not allowed.');
          if (item.cwd.startsWith('/') || item.cwd === '..' || item.cwd.startsWith('../')) {
            throw new Error('Working directory must stay inside the project.');
          }
          if (item.command !== 'git status --short' || item.cwd !== 'tools') {
            throw new Error('Unsupported or risky command.');
          }
          approvalsFixture.saved = [{ id: 'approval-1', ...item }];
          approvalsFixture.changed();
          return { approval: approvalsFixture.saved[0] };
        }
        if (path.startsWith('/v1/plugins/agents/settings/tool-approvals/')) {
          const id = decodeURIComponent(path.split('/').pop() ?? '');
          approvalsFixture.saved = approvalsFixture.saved.filter(item => item.id !== id);
          approvalsFixture.changed();
          return { removed: true };
        }
        return {};
      };
      return {
        isLoading,
        mutate: (input: unknown, options?: { onError?: (error: unknown) => void }) => {
          setLoading(true);
          approvalsFixture.answers.push({ input, endpoint: target(input) });
          void (approvalsFixture.answerHandler?.(input) ?? Promise.resolve())
            .then(() => setLoading(false))
            .catch(error => {
              setLoading(false);
              options?.onError?.(error);
            });
        },
        mutateAsync,
      };
    },
  };
});

function request(overrides: Partial<ToolConfirmation> = {}): ToolConfirmation {
  return {
    id: 'request-1', version: 3, rememberable: true, toolName: 'shell_exec',
    command: 'git status --short', cwd: 'packages/app',
    prompt: 'Allow a shell command? Review the command in the agent chat.',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

function resetFixture() {
  approvalsFixture.saved = [];
  approvalsFixture.answers.length = 0;
  approvalsFixture.mutations.length = 0;
  approvalsFixture.answerHandler = undefined;
  approvalsFixture.changed();
}

afterEach(() => { cleanup(); resetFixture(); });

describe('tool approvals and project command permissions', () => {
  // case: S-369.5, S-369.7
  it('shows the requested command and sends deny, one-time, and remembered decisions', async () => {
    const view = render(<ToolApprovals requests={[request()]} />);
    const panel = screen.getByRole('region', { name: 'Tool approval' });
    expect(within(panel).getByText('Allow this command?')).toBeTruthy();
    expect(within(panel).getByText('git status --short')).toBeTruthy();
    expect(within(panel).getByText('packages/app')).toBeTruthy();
    expect(within(panel).getByRole('status').textContent).toContain('Waiting for approval');
    expect(within(panel).getByRole('checkbox', { name: 'Remember for this project' })).not.toBeChecked();

    fireEvent.click(within(panel).getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(approvalsFixture.answers).toHaveLength(1));
    expect(approvalsFixture.answers[0]?.input).toMatchObject({ id: 'request-1', expectedVersion: 3, answer: 'decline' });
    expect(approvalsFixture.answers[0]?.endpoint).toBe('/v1/activity/activity.interaction.answer');

    view.rerender(<ToolApprovals requests={[request({ id: 'request-2' })]} />);
    const oncePanel = screen.getByRole('region', { name: 'Tool approval' });
    fireEvent.click(within(oncePanel).getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(approvalsFixture.answers).toHaveLength(2));
    expect(approvalsFixture.answers[1]?.input).toMatchObject({ id: 'request-2', answer: 'approve' });

    view.rerender(<ToolApprovals requests={[request({ id: 'request-3' })]} />);
    const projectPanel = screen.getByRole('region', { name: 'Tool approval' });
    fireEvent.click(within(projectPanel).getByRole('checkbox', { name: 'Remember for this project' }));
    fireEvent.click(within(projectPanel).getByRole('button', { name: 'Allow for project' }));
    await waitFor(() => expect(approvalsFixture.answers).toHaveLength(3));
    expect(approvalsFixture.answers[2]?.input).toMatchObject({ id: 'request-3', answer: 'approve_project' });
  });

  // case: S-369.13
  it('keeps non-command requests readable and omits the project-root directory', () => {
    render(<ToolApprovals requests={[request({
      command: undefined, cwd: '.', rememberable: false, prompt: 'Approve this operation?',
    })]} />);
    const panel = screen.getByRole('region', { name: 'Tool approval' });
    expect(within(panel).getByText('Allow this operation?')).toBeTruthy();
    expect(within(panel).getByText('Approve this operation?')).toBeTruthy();
    expect(within(panel).queryByText('Working directory')).toBeNull();
    expect(within(panel).queryByRole('checkbox', { name: 'Remember for this project' })).toBeNull();
    expect(within(panel).getByRole('status').textContent).toContain('Waiting for approval');
  });

  // case: S-369.13
  it('explains uncertain risk without offering a project grant', () => {
    render(<ToolApprovals requests={[request({ risk: 'uncertain', rememberable: false, cwd: '.' })]} />);
    expect(screen.getByRole('status')).toHaveTextContent('uncertain risk');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText('Working directory')).toBeNull();
  });

  // case: S-369.15
  it('hides a pending answer, restores it safely on failure, and leaves another request usable', async () => {
    let rejectFirst!: () => void;
    const firstAnswer = new Promise<void>((_resolve, reject) => { rejectFirst = () => reject(new Error('private server detail')); });
    approvalsFixture.answerHandler = input => (input as { id: string }).id === 'first' ? firstAnswer : Promise.resolve();
    render(<ToolApprovals requests={[
      request({ id: 'first', command: 'git status', prompt: 'First request' }),
      request({ id: 'second', command: 'pwd', prompt: 'Second request', rememberable: false }),
    ]} />);
    const panel = screen.getByRole('region', { name: 'Tool approval' });
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Remember for this project' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Allow for project' }));
    expect(within(panel).queryByText('git status', { exact: true })).toBeNull();
    expect(within(panel).getByText('pwd', { exact: true })).toBeTruthy();

    rejectFirst();
    await waitFor(() => expect(within(panel).getByText('git status', { exact: true })).toBeTruthy());
    expect(within(panel).getByText(/Could not send the decision/)).toHaveTextContent('Try again.');
    expect(within(panel).queryByText('private server detail')).toBeNull();
    expect(within(panel).getByRole('checkbox', { name: 'Remember for this project' })).toBeChecked();

    approvalsFixture.answerHandler = undefined;
    fireEvent.click(within(panel).getByRole('button', { name: 'Allow for project' }));
    await waitFor(() => expect(within(panel).queryByText('git status', { exact: true })).toBeNull());
    fireEvent.click(within(panel).getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(within(panel).queryByText('pwd', { exact: true })).toBeNull());
    expect(screen.getByRole('region', { name: 'Tool approval' }).className).toContain('containerHidden');
    expect(approvalsFixture.answers.map(answer => (answer.input as { id: string }).id)).toEqual(['first', 'first', 'second']);
  });

  // case: S-369.8
  it('reviews a saved exact command and revokes it from the project list', async () => {
    approvalsFixture.saved = [{ id: 'approval-1', command: 'git status --short', cwd: 'tools' }];
    render(<CommandPermissions />);
    expect(screen.getByText('git status --short', { exact: true })).toBeTruthy();
    expect(screen.getByText('tools', { exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke git status --short in tools' }));
    await waitFor(() => expect(screen.getByText('No saved command permissions yet')).toBeTruthy());
    expect(approvalsFixture.mutations).toContainEqual({
      endpoint: '/v1/plugins/agents/settings/tool-approvals/approval-1', input: 'approval-1',
    });
  });

  // case: S-369.9
  it('rejects wildcard and outside-project grants, then adds a precise permission that survives remount', async () => {
    const view = render(<CommandPermissions />);
    const command = screen.getByRole('textbox', { name: 'Exact command' });
    const directory = screen.getByRole('textbox', { name: 'Working directory' });
    fireEvent.change(command, { target: { value: 'git *' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add permission' }));
    expect(await screen.findByText('Wildcards are not allowed.')).toBeTruthy();
    expect(approvalsFixture.saved).toHaveLength(0);

    fireEvent.change(command, { target: { value: 'git status --short' } });
    fireEvent.change(directory, { target: { value: '../outside' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add permission' }));
    expect(await screen.findByText('Working directory must stay inside the project.')).toBeTruthy();
    expect(approvalsFixture.saved).toHaveLength(0);

    fireEvent.change(directory, { target: { value: 'tools' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add permission' }));
    expect(await screen.findByText('git status --short', { exact: true })).toBeTruthy();
    expect(screen.getByText('tools', { exact: true })).toBeTruthy();
    expect(approvalsFixture.mutations).toContainEqual({
      endpoint: '/v1/plugins/agents/settings/tool-approvals',
      input: { command: 'git status --short', cwd: 'tools' },
    });

    view.unmount();
    render(<CommandPermissions />);
    expect(screen.getByText('git status --short', { exact: true })).toBeTruthy();
    expect(screen.getByText('tools', { exact: true })).toBeTruthy();
  });
});
