import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ReliabilityExecutionDetail } from '../../../src/contracts/schema/reliability.schema.js';

vi.mock('@kb-labs/sdk/studio', () => ({
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, unknown>, fallback?: string) => fallback ?? _key,
  }),
  formatShortSha: (sha: string, len = 7) => sha.slice(0, len),
  UIAccordion: ({ items }: { items: Array<{ key: string; label: string; children: React.ReactNode }> }) =>
    React.createElement(
      'div',
      { 'data-ui': 'accordion' },
      items.map((item) => React.createElement('div', { key: item.key }, item.label, item.children)),
    ),
  UIAlert: ({ message, description }: { message?: string; description?: string }) =>
    React.createElement('div', { 'data-ui': 'alert' }, message, description),
  UICodeBlock: ({ code }: { code: string }) => React.createElement('pre', null, code),
  UICopyButton: () => null,
  UIDrawer: ({
    open,
    title,
    children,
  }: {
    open: boolean;
    title?: string;
    children?: React.ReactNode;
  }) =>
    open
      ? React.createElement('aside', { 'data-ui': 'drawer' }, React.createElement('h2', null, title), children)
      : null,
  UIEmptyState: ({ description }: { description?: string }) =>
    React.createElement('div', { 'data-ui': 'empty' }, description),
  UIIcon: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name }),
  UIKeyValueList: ({ items }: { items: Array<{ key: string; label: string; value: React.ReactNode }> }) =>
    React.createElement(
      'dl',
      null,
      items.map((item) => React.createElement('div', { key: item.key }, item.label, ':', item.value)),
    ),
  UIStatusMark: ({ label }: { label?: string }) =>
    React.createElement('span', { 'data-ui': 'status-mark' }, label),
  UITag: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('span', { 'data-ui': 'tag' }, children),
  UITimestamp: ({ value }: { value: string }) =>
    React.createElement('time', { dateTime: value }, value),
}));

import { ReleaseExecutionDrawer } from '../../../src/studio/components/ReleaseExecutionDrawer.js';

const RECOVERED_EXECUTION: ReliabilityExecutionDetail = {
  executionId: 'exec_777001',
  projectScope: 'root',
  provider: 'github-actions',
  repo: 'acme/demo',
  externalRunId: '777001',
  workflow: 'publish-packages.yml',
  operation: 'publish',
  track: 'npm',
  channel: 'canary',
  version: '2.1.0-canary.3',
  commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
  runUrl: 'https://github.com/acme/demo/actions/runs/777001',
  startedAt: '2026-12-26T10:00:00.000Z',
  completedAt: '2026-12-26T10:12:00.000Z',
  durationMs: 720_000,
  attemptCount: 2,
  firstAttemptOutcome: 'failure',
  finalOutcome: 'success',
  recoveredOnRetry: true,
  isRollback: false,
  failureClass: 'ci-infrastructure',
  failureSummary: 'Transient runner disconnect on attempt 1',
  syncedAt: '2026-12-27T12:00:00.000Z',
  attempts: [
    {
      attemptId: 'att_1',
      executionId: 'exec_777001',
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/demo',
      externalRunId: '777001',
      attempt: 1,
      status: 'completed',
      outcome: 'failure',
      startedAt: '2026-12-26T10:00:00.000Z',
      completedAt: '2026-12-26T10:05:00.000Z',
      durationMs: 300_000,
      failureClass: 'ci-infrastructure',
      failureSummary: 'Runner lost heartbeat',
      classifierVersion: '1',
      syncedAt: '2026-12-27T12:00:00.000Z',
    },
    {
      attemptId: 'att_2',
      executionId: 'exec_777001',
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/demo',
      externalRunId: '777001',
      attempt: 2,
      status: 'completed',
      outcome: 'success',
      startedAt: '2026-12-26T10:07:00.000Z',
      completedAt: '2026-12-26T10:12:00.000Z',
      durationMs: 300_000,
      classifierVersion: '1',
      syncedAt: '2026-12-27T12:00:00.000Z',
    },
  ],
  events: [
    {
      eventId: 'evt_1',
      executionId: 'exec_777001',
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/demo',
      externalRunId: '777001',
      attempt: 2,
      kind: 'retried',
      occurredAt: '2026-12-26T10:07:00.000Z',
      summary: 'Retry attempt #2 started',
      syncedAt: '2026-12-27T12:00:00.000Z',
    },
  ],
};

describe('ReleaseExecutionDrawer (S-465.5)', () => {
  it('renders nothing when closed or without an execution', () => {
    expect(
      renderToStaticMarkup(
        React.createElement(ReleaseExecutionDrawer, {
          execution: RECOVERED_EXECUTION,
          open: false,
          onClose: () => undefined,
        }),
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        React.createElement(ReleaseExecutionDrawer, {
          execution: null,
          open: true,
          onClose: () => undefined,
        }),
      ),
    ).toBe('');
  });

  it('shows attempt #1 failure and attempt #2 recovery distinctly along with technical details', () => {
    const html = renderToStaticMarkup(
      React.createElement(ReleaseExecutionDrawer, {
        execution: RECOVERED_EXECUTION,
        open: true,
        onClose: () => undefined,
      }),
    );

    expect(html).toContain('Execution v2.1.0-canary.3');
    expect(html).toContain('Recovered on retry');
    expect(html).toContain('Transient runner disconnect on attempt 1');
    expect(html).toContain('Attempt #1');
    expect(html).toContain('Attempt #2');
    expect(html).toContain('Runner lost heartbeat');
    expect(html).toContain('Retry attempt #2 started');
    expect(html).toContain('kb release reliability show --window 30d --channel canary --operation publish');
    expect(html).toContain('abcdef1');
    expect(html).toContain('Commit SHA');
  });
});
