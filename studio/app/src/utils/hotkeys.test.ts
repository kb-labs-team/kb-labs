/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import {
  canRunCoreShortcut,
  formatShortcut,
  isHelpShortcut,
  isInsidePluginSurface,
  matchModifierShortcut,
  type KeyEventLike,
} from './hotkeys';

function makeEvent(overrides: Partial<KeyEventLike> = {}): KeyEventLike {
  return {
    code: '',
    key: '',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    target: document.body,
    ...overrides,
  };
}

describe('Studio standardized hotkeys', () => {
  it('matches physical event.code on Russian keyboard layout', () => {
    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'KeyK', key: 'л' }), true)).toBe('commandPalette');
    expect(matchModifierShortcut(makeEvent({ ctrlKey: true, code: 'KeyK', key: 'л' }), false)).toBe('commandPalette');
    expect(matchModifierShortcut(makeEvent({ metaKey: true, shiftKey: true, code: 'KeyL', key: 'Д' }), true)).toBe('toggleTheme');
    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'Comma', key: 'б' }), true)).toBe('settings');
    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'Backslash', key: '\\' }), true)).toBe('toggleSidebar');
  });

  it('yields when a plugin already called event.preventDefault()', () => {
    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'KeyK', defaultPrevented: true }), true)).toBeNull();
    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'Comma', defaultPrevented: true }), true)).toBeNull();
  });

  it('disables Tier A non-palette shortcuts inside editable targets and editors', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    const monaco = document.createElement('div');
    monaco.className = 'monaco-editor';
    const editorChild = document.createElement('span');
    monaco.appendChild(editorChild);
    document.body.appendChild(monaco);

    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'KeyK', target: input }), true)).toBe('commandPalette');
    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'Comma', target: input }), true)).toBeNull();
    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'Backslash', target: editorChild }), true)).toBeNull();

    input.remove();
    monaco.remove();
  });

  it('blocks Tier B core-only shortcuts on plugin pages and inside plugin surfaces', () => {
    const pluginRoot = document.createElement('div');
    pluginRoot.setAttribute('data-kb-plugin-surface', 'true');
    const pluginBtn = document.createElement('button');
    pluginRoot.appendChild(pluginBtn);
    document.body.appendChild(pluginRoot);

    expect(isInsidePluginSurface(pluginBtn)).toBe(true);
    expect(canRunCoreShortcut(makeEvent({ code: 'KeyG', key: 'g' }), { isPluginPage: true, overlayOpen: false })).toBe(false);
    expect(canRunCoreShortcut(makeEvent({ code: 'KeyG', key: 'g', target: pluginBtn }), { isPluginPage: false, overlayOpen: false })).toBe(false);
    expect(canRunCoreShortcut(makeEvent({ code: 'KeyG', key: 'g' }), { isPluginPage: false, overlayOpen: true })).toBe(false);
    expect(canRunCoreShortcut(makeEvent({ code: 'KeyG', key: 'g' }), { isPluginPage: false, overlayOpen: false })).toBe(true);

    expect(isHelpShortcut(makeEvent({ shiftKey: true, code: 'Slash', key: '?' }))).toBe(true);
    expect(isHelpShortcut(makeEvent({ shiftKey: true, code: 'Slash', key: ',' }))).toBe(true);

    pluginRoot.remove();
  });

  it('formats shortcuts for macOS vs Windows/Linux conventions', () => {
    expect(formatShortcut('commandPalette', true)).toBe('⌘K');
    expect(formatShortcut('commandPalette', false)).toBe('Ctrl+K');
    expect(formatShortcut('navBack', true)).toBe('⌘[');
    expect(formatShortcut('navBack', false)).toBe('Alt+←');
    expect(matchModifierShortcut(makeEvent({ altKey: true, code: 'ArrowLeft' }), false)).toBe('navBack');
    expect(matchModifierShortcut(makeEvent({ metaKey: true, code: 'BracketLeft' }), true)).toBe('navBack');
  });
});
