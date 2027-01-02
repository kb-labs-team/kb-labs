// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAgentHotkeys } from '../useAgentHotkeys.js';

function Harness({
  onNewChat = vi.fn(),
  onToggleInspector = vi.fn(),
  onTogglePlanMode = vi.fn(),
  onEscapeLayer = vi.fn(() => false),
}: {
  onNewChat?: () => void;
  onToggleInspector?: () => void;
  onTogglePlanMode?: () => void;
  onEscapeLayer?: () => boolean;
}) {
  useAgentHotkeys({
    enabled: true,
    onNewChat,
    onToggleInspector,
    onTogglePlanMode,
    onEscapeLayer,
  });

  return (
    <div>
      <textarea data-agent-composer="true" aria-label="composer" />
      <input aria-label="other-input" />
      <div role="dialog">
        <textarea data-agent-composer="true" aria-label="dialog-composer" />
      </div>
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe('useAgentHotkeys', () => {
  // case: S-484.5
  it('toggles inspector on Mod+. even when focus is inside the composer textarea', () => {
    const onToggleInspector = vi.fn();
    render(<Harness onToggleInspector={onToggleInspector} />);

    const composer = screen.getByLabelText('composer');
    composer.focus();
    fireEvent.keyDown(composer, { key: '.', metaKey: true });
    fireEvent.keyDown(composer, { key: '.', ctrlKey: true });

    expect(onToggleInspector).toHaveBeenCalledTimes(2);
  });

  // case: S-484.5
  it('ignores Mod+. when focus is inside a regular input or a dialog', () => {
    const onToggleInspector = vi.fn();
    render(<Harness onToggleInspector={onToggleInspector} />);

    const otherInput = screen.getByLabelText('other-input');
    otherInput.focus();
    fireEvent.keyDown(otherInput, { key: '.', metaKey: true });

    const dialogComposer = screen.getByLabelText('dialog-composer');
    dialogComposer.focus();
    fireEvent.keyDown(dialogComposer, { key: '.', metaKey: true });

    expect(onToggleInspector).not.toHaveBeenCalled();
  });
});
