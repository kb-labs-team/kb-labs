/** @vitest-environment jsdom */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ActivityEvent, ActivityInteraction, ActivityRecord } from '@kb-labs/core-platform';
import type { ActivitySource, DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider, useProjectContext } from '@/providers/project-context-provider';
import { ActivityPage } from '../pages/activity-page';

const timestamp = '2026-12-15T10:00:00.000Z';

function activity(id: string, title: string, parentId?: string): ActivityRecord {
  return {
    recordType: 'activity', id, schemaVersion: 1, source: 'test-publisher', owner: 'test-publisher',
    ...(parentId ? { parentId } : {}), rootId: parentId ?? id, title, status: 'running',
    startedAt: timestamp, updatedAt: timestamp, version: 1, references: [], supportedActions: [],
    progress: { completed: 3, total: 10, message: 'Delivering' },
  };
}

function createActivitySource(overrides: Partial<ActivitySource> = {}): ActivitySource {
  return {
    snapshot: vi.fn(async () => ({ records: [], cursor: 'cursor-1' })),
    read: vi.fn(async id => ({ record: activity(id, id), actions: [] })),
    children: vi.fn(async () => ({ records: [], count: 0 })),
    changes: vi.fn(async cursor => ({ transitions: [], cursor, more: false })),
    answer: vi.fn(async () => ({})), control: vi.fn(async () => ({})),
    subscribe: vi.fn(async () => ({})), unsubscribe: vi.fn(async () => ({})),
    subscriptions: vi.fn(async () => ({ records: [] })), notifications: vi.fn(async () => ({ records: [] })),
    markRead: vi.fn(async id => ({ id, activityId: 'campaign', type: 'interaction.opened', createdAt: timestamp })),
    resolve: vi.fn(async reference => ({ available: false, reference, reason: 'Unavailable' })),
    ...overrides,
  };
}

function renderActivity(source: ActivitySource, path = '/p/activity') {
  window.localStorage.setItem('kb-studio-active-project', 'project-a');
  const sources = { activity: source } as DataSources;
  return render(
    <MemoryRouter initialEntries={[path]}>
      <DataSourcesContext.Provider value={sources}>
        <ProjectContextProvider><ActivityPage /></ProjectContextProvider>
      </DataSourcesContext.Provider>
    </MemoryRouter>,
  );
}

function ProjectSwitcher() {
  const { setProjectId } = useProjectContext();
  return <button type="button" onClick={() => setProjectId('project-b')}>Switch project</button>;
}

describe('ActivityPage with an injected ActivitySource', () => {
  // case: S-354.1
  it('shows standalone events and opens campaign outcome details in History', async () => {
    const campaign = { ...activity('campaign', 'Telegram campaign'), status: 'failed' as const,
      outcome: 'failed', summary: '12 failed deliveries', references: [{ label: 'Delivery report', entityRef: { kind: 'report', id: 'report-1' } }] };
    const event: ActivityEvent = {
      recordType: 'event', id: 'event-1', schemaVersion: 1, source: 'scheduler', owner: 'scheduler',
      type: 'schedule.changed', occurredAt: timestamp, summary: 'Cron schedule changed', references: [],
    };
    const source = createActivitySource({
      snapshot: vi.fn(async ({ view }) => ({ records: view === 'history' ? [event, campaign] : [], cursor: 'cursor-1' })),
      read: vi.fn(async () => ({ record: campaign, actions: [] })),
    });
    renderActivity(source);
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    await waitFor(() => expect(screen.getByText('Cron schedule changed')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /^Telegram campaign/ }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Telegram campaign' })).toBeTruthy());
    expect(screen.getByText('12 failed deliveries')).toBeTruthy();
  });

  // case: S-354.2
  it('loads real ActivityPage records, expands children, and shows their progress', async () => {
    const parent = activity('campaign', 'Process campaign');
    const child = { ...activity('child-3', 'Delivery task 3', parent.id), progress: { completed: 3, message: 'Delivering' } };
    const source = createActivitySource({
      snapshot: vi.fn(async ({ view }) => ({ records: view === 'live' ? [parent] : [], cursor: 'cursor-1' })),
      read: vi.fn(async id => ({ record: id === child.id ? child : parent, actions: [] })),
      children: vi.fn(async () => ({ records: [child], count: 1 })),
    });

    renderActivity(source);
    fireEvent.click(screen.getByRole('tab', { name: 'Live' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Expand Process campaign' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Expand Process campaign' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Delivery task 3/ })).toBeTruthy());
    const childRow = screen.getByRole('button', { name: /^Delivery task 3/ });
    expect(childRow.textContent).toContain('Delivering');
    expect(childRow.parentElement?.textContent).not.toMatch(/\d+%/);
    expect(source.children).toHaveBeenCalledWith(parent.id);
    fireEvent.click(screen.getByRole('button', { name: /^Delivery task 3/ }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Delivery task 3' })).toBeTruthy());
  });

  // case: S-354.3
  it('keeps an unresolved inbox request after marking its notification read and returning', async () => {
    const request: ActivityInteraction = {
      recordType: 'interaction', id: 'request-1', schemaVersion: 1, activityId: 'campaign', owner: 'test-publisher',
      kind: 'choice', prompt: 'Approve campaign?', choices: ['Approve', 'Reject'], inputSchema: {},
      status: 'open', version: 1,
    };
    const source = createActivitySource({
      snapshot: vi.fn(async ({ view }) => ({ records: view === 'inbox' ? [request] : [], cursor: 'cursor-1' })),
      read: vi.fn(async () => ({ record: request, actions: [], interactionAction: { enabled: true } })),
      notifications: vi.fn(async () => ({ records: [{ id: 'notice-1', activityId: request.activityId, interactionId: request.id, type: 'interaction.opened', createdAt: timestamp }] })),
      markRead: vi.fn(async id => ({ id, activityId: request.activityId, interactionId: request.id, type: 'interaction.opened', createdAt: timestamp, readAt: timestamp })),
    });
    renderActivity(source);
    fireEvent.click(screen.getByRole('tab', { name: 'For you' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Approve campaign/ })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Approve campaign/ }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Approve campaign?' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Mark notification read' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Live' }));
    fireEvent.click(screen.getByRole('tab', { name: 'For you' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Approve campaign/ })).toBeTruthy());
    expect(source.markRead).toHaveBeenCalledOnce();
    expect(source.answer).not.toHaveBeenCalled();
  });

  // case: S-354.4
  it('retains the history source filter and explains an unavailable reference', async () => {
    const campaign = { ...activity('campaign', 'Telegram campaign'), status: 'failed' as const,
      outcome: 'failed', summary: '12 failed deliveries', references: [{ label: 'Delivery report', entityRef: { kind: 'report', id: 'report-1' } }] };
    const source = createActivitySource({
      snapshot: vi.fn(async ({ view }) => ({ records: view === 'history' ? [campaign] : [], cursor: 'cursor-1' })),
      read: vi.fn(async () => ({ record: campaign, actions: [] })),
      resolve: vi.fn(async reference => ({ available: false, reference, reason: 'This reference is unavailable.' })),
    });
    renderActivity(source);
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Telegram campaign/ })).toBeTruthy());
    fireEvent.click(screen.getByRole('textbox', { name: 'Source' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Source' }), { target: { value: 'test-publisher' } });
    await waitFor(() => expect(source.snapshot).toHaveBeenCalledWith(expect.objectContaining({ filters: expect.objectContaining({ source: 'test-publisher' }) })));
    fireEvent.click(screen.getByRole('button', { name: /^Telegram campaign/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delivery report' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Delivery report' }));
    await waitFor(() => expect(screen.getByText('This reference is unavailable.')).toBeTruthy());
    expect(screen.getByDisplayValue('test-publisher')).toBeTruthy();
  });

  // case: S-358.3
  it('validates required interaction fields and records a completed form answer', async () => {
    const request: ActivityInteraction = {
      recordType: 'interaction', id: 'request-form', schemaVersion: 1, activityId: 'campaign', owner: 'test-publisher',
      kind: 'form', prompt: 'Enter delivery details', inputSchema: {
        type: 'object', properties: { reason: { type: 'string', title: 'Reason' }, action: { type: 'string', title: 'Action' } },
        required: ['reason', 'action'],
      }, status: 'open', version: 1,
    };
    let accepted = false;
    const answer = vi.fn(async (_input: Parameters<ActivitySource['answer']>[0]) => { accepted = true; return {}; });
    const source = createActivitySource({
      snapshot: vi.fn(async () => ({ records: [], cursor: 'cursor-1' })),
      read: vi.fn(async () => ({ record: accepted ? { ...request, status: 'accepted' as const } : request, actions: [], interactionAction: { enabled: true } })),
      answer,
    });
    renderActivity(source, '/p/activity?record=request-form');
    await waitFor(() => expect(screen.getByText('Enter delivery details')).toBeTruthy());
    fireEvent.click(await screen.findByRole('button', { name: 'Submit answer' }));
    expect(screen.getByRole('alert').textContent).toContain('Required field: reason');
    expect(answer).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: /Reason/ }), { target: { value: 'Reviewed' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Action/ }), { target: { value: 'approve' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Submit answer' }));
    await waitFor(() => expect(screen.getByText(/^accepted$/i)).toBeTruthy());
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ answer: { reason: 'Reviewed', action: 'approve' } }));
  });

  // case: S-358.4
  it('updates the visible subscription state after subscribing and unsubscribing', async () => {
    const parent = activity('campaign', 'Process campaign');
    let subscribed = false;
    const source = createActivitySource({
      snapshot: vi.fn(async ({ view }) => ({ records: view === 'live' ? [parent] : [], cursor: 'cursor-1' })),
      read: vi.fn(async () => ({ record: parent, actions: [] })),
      subscriptions: vi.fn(async () => ({ records: subscribed ? [{ id: parent.id, subscribed: true }] : [] })),
      subscribe: vi.fn(async () => { subscribed = true; return {}; }),
      unsubscribe: vi.fn(async () => { subscribed = false; return {}; }),
    });
    renderActivity(source);
    fireEvent.click(screen.getByRole('tab', { name: 'Live' }));
    const row = await screen.findByRole('button', { name: /^Process campaign/ });
    fireEvent.click(row);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Subscribe' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Unsubscribe' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Subscribe' })).toBeTruthy());
    expect(source.subscribe).toHaveBeenCalledOnce();
    expect(source.unsubscribe).toHaveBeenCalledOnce();
  });

  // case: S-354.5
  it('clears the selected activity when the active project changes', async () => {
    const parent = activity('campaign', 'Process campaign');
    const child = activity('child-3', 'Delivery task 3', parent.id);
    const source = createActivitySource({
      snapshot: vi.fn(async ({ view }) => ({ records: view === 'live' ? [parent] : [], cursor: 'cursor-1' })),
      read: vi.fn(async id => ({ record: id === child.id ? child : parent, actions: [] })),
    });
    window.localStorage.setItem('kb-studio-active-project', 'project-a');
    render(
      <MemoryRouter initialEntries={['/p/activity?record=child-3']}>
        <DataSourcesContext.Provider value={{ activity: source } as DataSources}>
          <ProjectContextProvider><ProjectSwitcher /><ActivityPage /></ProjectContextProvider>
        </DataSourcesContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Delivery task 3' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Switch project' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Delivery task 3' })).toBeNull());
    fireEvent.click(screen.getByRole('tab', { name: 'Live' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Expand Process campaign' })).toBeTruthy());
  });

  // case: S-354.7
  it('navigates from a child to the failed parent and its workflow reference', async () => {
    const parent = { ...activity('parent', 'Process campaign'), status: 'failed' as const,
      references: [{ label: 'Workflow step', entityRef: { kind: 'workflow-step', id: 'step-1' } }] };
    const child = { ...activity('child', 'Delivery task', parent.id),
      references: [{ label: 'Session', entityRef: { kind: 'session', id: 'session-1' } }] };
    renderActivity(createActivitySource({
      read: async id => ({ record: id === child.id ? child : parent, actions: [] }),
    }), '/p/activity?record=child');
    expect(await screen.findByRole('button', { name: 'Session' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Parent activity' }));
    expect(await screen.findByRole('heading', { name: parent.title })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Workflow step' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Session' })).toBeNull();
    expect(within(screen.getByLabelText('Activity details')).getByText(/^failed$/i)).toBeTruthy();
  });

  // case: S-358.1
  it('waits for the matching owner receipt before offering resume', async () => {
    const record = activity('campaign', 'Process campaign');
    let acknowledged = false;
    const source = createActivitySource({
      control: vi.fn(async () => ({ id: 'pause-1' })),
      read: async () => acknowledged ? {
        record: { ...record, status: 'paused', version: 2 },
        actions: [{ action: 'resume', enabled: true }],
        lastControl: { id: 'pause-1', activityId: record.id, status: 'acknowledged', version: 2, createdAt: timestamp },
      } : { record, actions: [{ action: 'pause', enabled: true }] },
    });
    renderActivity(source, '/p/activity?record=campaign');
    fireEvent.click(await screen.findByRole('button', { name: /^pause$/i }));
    expect(await screen.findByText(/Waiting for the owner/)).toBeTruthy();
    expect(within(screen.getByLabelText('Activity details')).getByText(/^running$/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^resume$/i })).toBeNull();
    expect(source.control).toHaveBeenCalledWith(expect.objectContaining({ action: 'pause', expectedVersion: 1 }));
    acknowledged = true;
    expect(await screen.findByRole('button', { name: /^resume$/i }, { timeout: 4200 })).toBeTruthy();
    expect(screen.queryByText(/Waiting for the owner/)).toBeNull();
  });

  // case: S-369.14
  it('retains the owner session after answering and reports a removed session', async () => {
    const owner = { ...activity('campaign', 'Process campaign'),
      references: [{ label: 'Open agent session', entityRef: { kind: 'session', id: 'chat-one' } }] };
    const request: ActivityInteraction = {
      recordType: 'interaction', id: 'request', schemaVersion: 1, activityId: owner.id, owner: 'test-publisher',
      kind: 'choice', prompt: 'Approve campaign?', choices: ['Approve', 'Reject'], inputSchema: {},
      status: 'open', version: 1,
    };
    let answered = false;
    const source = createActivitySource({
      read: async id => ({ record: id === owner.id ? owner : answered ? { ...request, status: 'accepted' } : request,
        actions: [], interactionAction: { enabled: true } }),
      answer: async () => { answered = true; },
      resolve: async reference => ({ reference, available: false, reason: 'Session unavailable' }),
    });
    renderActivity(source, '/p/activity?record=request');
    expect(await screen.findByRole('button', { name: 'Open agent session' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/^accepted$/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open agent session' }));
    expect(await screen.findByText('Session unavailable')).toBeTruthy();
  });

  // case: S-354.8
  it('shows the normalized external host and full destination and permits cancellation', async () => {
    const record = { ...activity('campaign', 'Process campaign'),
      references: [{ label: 'Delivery report', entityRef: { kind: 'report', id: 'report-1' } }] };
    const source = createActivitySource({
      read: async () => ({ record, actions: [] }),
      resolve: async reference => ({ reference, available: true,
        href: 'https://REPORTS.example.test:8443/folder/../report?item=one%20two#details' }),
    });
    renderActivity(source, '/p/activity?record=campaign');
    fireEvent.click(await screen.findByRole('button', { name: 'Delivery report' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Open external link?' }));
    expect(dialog.getByText('reports.example.test:8443')).toBeTruthy();
    expect(dialog.getByText('https://reports.example.test:8443/report?item=one%20two#details')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { name: record.title })).toBeTruthy();
  });
});
