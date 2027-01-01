/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { StudioSurfaceHostProvider } from '@kb-labs/studio-hooks';
import type { ActivityInteraction, ActivityRecord } from '@kb-labs/core-platform';
import type { ActivitySource, DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { ActivityPage } from '../pages/activity-page';

const timestamp = '2026-12-31T10:00:00.000Z';

const validSurface = {
  schema: 'kb.studio-surface/1',
  provider: 'plugin',
  ownerId: '@kb-labs/agent-desk',
  surfaceId: 'session-card',
  instanceId: 'br_demo',
  placement: 'inspector',
  propsVersion: 1,
  props: { sessionId: 'br_demo' },
  fallback: { title: 'Agent Desk' },
};

function makeParent(): ActivityRecord {
  return {
    recordType: 'activity',
    id: 'act-1',
    schemaVersion: 1,
    source: '@kb-labs/agent-desk',
    owner: '@kb-labs/agent-desk',
    rootId: 'act-1',
    title: 'Browser login',
    status: 'waiting',
    startedAt: timestamp,
    updatedAt: timestamp,
    version: 1,
    references: [],
    supportedActions: [],
  };
}

function makeInteraction(overrides: Partial<ActivityInteraction> = {}): ActivityInteraction {
  return {
    recordType: 'interaction',
    id: 'req-1',
    schemaVersion: 1,
    activityId: 'act-1',
    owner: '@kb-labs/agent-desk',
    kind: 'acknowledgement',
    prompt: 'Sign in to continue',
    inputSchema: { type: 'boolean' },
    operatorOnly: true,
    status: 'open',
    version: 1,
    surface: validSurface,
    ...overrides,
  };
}

function createSource(overrides: Partial<ActivitySource> = {}): ActivitySource {
  return {
    snapshot: vi.fn(async () => ({ records: [], cursor: 'cursor-1' })),
    read: vi.fn(async (id) => ({
      record: id === 'act-1' ? makeParent() : makeInteraction(),
      actions: [],
      interactionAction: { enabled: true },
    })),
    children: vi.fn(async () => ({ records: [], count: 0 })),
    changes: vi.fn(async (cursor) => ({ transitions: [], cursor, more: false })),
    answer: vi.fn(async () => ({})),
    control: vi.fn(async () => ({})),
    subscribe: vi.fn(async () => ({})),
    unsubscribe: vi.fn(async () => ({})),
    subscriptions: vi.fn(async () => ({ records: [] })),
    notifications: vi.fn(async () => ({ records: [] })),
    markRead: vi.fn(async (id) => ({ id, activityId: 'act-1', type: 'interaction.opened', createdAt: timestamp })),
    resolve: vi.fn(async (reference) => ({ available: false, reference, reason: 'Unavailable' })),
    ...overrides,
  };
}

function renderInspector(source: ActivitySource, renderSurface: ReturnType<typeof vi.fn>) {
  window.localStorage.setItem('kb-studio-active-project', 'project-a');
  return render(
    <MemoryRouter initialEntries={['/p/activity?record=req-1']}>
      <StudioSurfaceHostProvider renderSurface={renderSurface}>
        <DataSourcesContext.Provider value={{ activity: source } as DataSources}>
          <ProjectContextProvider>
            <ActivityPage />
          </ProjectContextProvider>
        </DataSourcesContext.Provider>
      </StudioSurfaceHostProvider>
    </MemoryRouter>,
  );
}

describe('ActivityPage Inspector surface gating (S-355.7)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('mounts UISurfaceSlot with placement=inspector when interaction is open and enabled', async () => {
    const renderSurface = vi.fn(({ descriptor, placement }) => (
      <div data-testid="mounted-surface">{descriptor.ownerId}:{descriptor.surfaceId}:{placement}</div>
    ));
    renderInspector(createSource(), renderSurface);

    expect(await screen.findByTestId('mounted-surface')).toBeTruthy();
    expect(screen.getByTestId('mounted-surface').textContent).toBe('@kb-labs/agent-desk:session-card:inspector');
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
  });

  it('does not mount UISurfaceSlot when interactionAction.enabled is false', async () => {
    const renderSurface = vi.fn(() => <div data-testid="mounted-surface" />);
    const source = createSource({
      read: vi.fn(async (id) => ({
        record: id === 'act-1' ? makeParent() : makeInteraction(),
        actions: [],
        interactionAction: { enabled: false, reason: 'Permission required.' },
      })),
    });
    renderInspector(source, renderSurface);

    expect(await screen.findByText('Permission required.')).toBeTruthy();
    expect(screen.queryByTestId('mounted-surface')).toBeNull();
    expect(renderSurface).not.toHaveBeenCalled();
  });

  it('unmounts UISurfaceSlot immediately after acceptance or expiry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const renderSurface = vi.fn(() => <div data-testid="mounted-surface" />);
    const expiresAt = new Date(Date.now() + 2000).toISOString();
    const source = createSource({
      read: vi.fn(async (id) => ({
        record: id === 'act-1' ? makeParent() : makeInteraction({ expiresAt }),
        actions: [],
        interactionAction: { enabled: true },
      })),
    });
    renderInspector(source, renderSurface);

    expect(await screen.findByTestId('mounted-surface')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(2500);
    });

    await waitFor(() => expect(screen.queryByTestId('mounted-surface')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('ignores malformed surface descriptors without breaking the interaction form', async () => {
    const renderSurface = vi.fn(() => <div data-testid="mounted-surface" />);
    const source = createSource({
      read: vi.fn(async (id) => ({
        record: id === 'act-1' ? makeParent() : makeInteraction({ surface: { schema: 'wrong' } }),
        actions: [],
        interactionAction: { enabled: true },
      })),
    });
    renderInspector(source, renderSurface);

    expect(await screen.findByRole('button', { name: 'Acknowledge' })).toBeTruthy();
    expect(screen.queryByTestId('mounted-surface')).toBeNull();
    expect(renderSurface).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(source.answer).toHaveBeenCalled());
  });
});
