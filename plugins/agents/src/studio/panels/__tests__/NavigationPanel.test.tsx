// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NavigationPanel from '../NavigationPanel.js';

vi.mock('../../components/ChatList', () => ({
  ChatList: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSelect('session-2')}>
      Switch to chat 2
    </button>
  ),
}));

afterEach(() => {
  cleanup();
});

describe('NavigationPanel', () => {
  const destinations = [
    { id: 'agents', label: 'Agents', path: '/p/agent', queryKeys: ['session', 'view', 'inspector'] },
  ];

  // case: S-484.12
  it.each(['changes', 'plan', 'runs', 'context'])(
    'preserves valid core ?inspector=%s when switching sessions',
    (tab) => {
      const navigate = vi.fn();
      render(
        <NavigationPanel
          projectId="proj-1"
          destinations={destinations as never}
          search={`?session=session-1&inspector=${tab}`}
          navigate={navigate}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Switch to chat 2' }));
      expect(navigate).toHaveBeenCalledWith('agents', {
        session: 'session-2',
        inspector: tab,
      });
    },
  );

  // case: S-484.12
  it.each(['surface:agent-desk:1', 'unknown-tab'])(
    'drops non-core ?inspector=%s when switching sessions',
    (tab) => {
      const navigate = vi.fn();
      render(
        <NavigationPanel
          projectId="proj-1"
          destinations={destinations as never}
          search={`?session=session-1&inspector=${tab}`}
          navigate={navigate}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Switch to chat 2' }));
      expect(navigate).toHaveBeenCalledWith('agents', {
        session: 'session-2',
      });
    },
  );
});
