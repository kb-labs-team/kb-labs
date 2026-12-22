/**
 * @module @kb-labs/studio-app/utils/hotkeys
 * Standardized, layout-independent, plugin-safe keyboard shortcut registry.
 *
 * Two explicit tiers:
 * - Tier A (`shell-modifier`): `Mod` / `Alt` combinations. Uses physical `event.code`
 *   so shortcuts keep working across keyboard layouts (e.g. EN / RU). Always yields
 *   when a plugin or control already called `event.preventDefault()`.
 * - Tier B (`shell-core-only`): single-key (`?`) and `G + <key>` sequences. Completely
 *   disabled on plugin pages, inside `[data-kb-plugin-surface="true"]`, inside editable
 *   inputs/editors, and while overlays/palettes are open so plugins own their shortcuts.
 */

export type StudioShortcutScope = 'shell-modifier' | 'shell-core-only';
export type StudioShortcutGroup = 'general' | 'navigation' | 'go-to';

export interface StudioShortcutSpec {
  id:
    | 'commandPalette'
    | 'settings'
    | 'toggleSidebar'
    | 'navBack'
    | 'navForward'
    | 'toggleTheme'
    | 'shortcutsHelp'
    | 'goDashboard'
    | 'goActivity'
    | 'goProjects'
    | 'goWorkflows'
    | 'goMarketplace'
    | 'goLogs'
    | 'goSettings';
  label: string;
  group: StudioShortcutGroup;
  scope: StudioShortcutScope;
  /** Physical KeyboardEvent.code (or second key for a `G + <key>` sequence). */
  code: string;
  /** Optional prefix key code for sequential chords (e.g. `KeyG`). */
  sequencePrefix?: 'KeyG';
  /** Display labels for macOS vs Windows/Linux. */
  macDisplay: string;
  otherDisplay: string;
  /** Optional destination path for Go-to shortcuts. */
  path?: string;
}

export const STUDIO_SHORTCUTS: readonly StudioShortcutSpec[] = [
  {
    id: 'commandPalette',
    label: 'Search & commands',
    group: 'general',
    scope: 'shell-modifier',
    code: 'KeyK',
    macDisplay: '⌘K',
    otherDisplay: 'Ctrl+K',
  },
  {
    id: 'settings',
    label: 'Settings',
    group: 'general',
    scope: 'shell-modifier',
    code: 'Comma',
    macDisplay: '⌘,',
    otherDisplay: 'Ctrl+,',
    path: '/settings',
  },
  {
    id: 'toggleSidebar',
    label: 'Toggle sidebar',
    group: 'general',
    scope: 'shell-modifier',
    code: 'Backslash',
    macDisplay: '⌘\\',
    otherDisplay: 'Ctrl+\\',
  },
  {
    id: 'toggleTheme',
    label: 'Toggle theme',
    group: 'general',
    scope: 'shell-modifier',
    code: 'KeyL',
    macDisplay: '⌘⇧L',
    otherDisplay: 'Ctrl+Shift+L',
  },
  {
    id: 'shortcutsHelp',
    label: 'Keyboard shortcuts',
    group: 'general',
    scope: 'shell-core-only',
    code: 'Slash',
    macDisplay: '?',
    otherDisplay: '?',
  },
  {
    id: 'navBack',
    label: 'Go back',
    group: 'navigation',
    scope: 'shell-modifier',
    code: 'BracketLeft',
    macDisplay: '⌘[',
    otherDisplay: 'Alt+←',
  },
  {
    id: 'navForward',
    label: 'Go forward',
    group: 'navigation',
    scope: 'shell-modifier',
    code: 'BracketRight',
    macDisplay: '⌘]',
    otherDisplay: 'Alt+→',
  },
  {
    id: 'goDashboard',
    label: 'Dashboard',
    group: 'go-to',
    scope: 'shell-core-only',
    sequencePrefix: 'KeyG',
    code: 'KeyD',
    macDisplay: 'G D',
    otherDisplay: 'G D',
    path: '/',
  },
  {
    id: 'goActivity',
    label: 'Activity',
    group: 'go-to',
    scope: 'shell-core-only',
    sequencePrefix: 'KeyG',
    code: 'KeyA',
    macDisplay: 'G A',
    otherDisplay: 'G A',
    path: '/p/activity',
  },
  {
    id: 'goProjects',
    label: 'Projects',
    group: 'go-to',
    scope: 'shell-core-only',
    sequencePrefix: 'KeyG',
    code: 'KeyP',
    macDisplay: 'G P',
    otherDisplay: 'G P',
    path: '/projects',
  },
  {
    id: 'goWorkflows',
    label: 'Workflows',
    group: 'go-to',
    scope: 'shell-core-only',
    sequencePrefix: 'KeyG',
    code: 'KeyW',
    macDisplay: 'G W',
    otherDisplay: 'G W',
    path: '/p/workflows/runs',
  },
  {
    id: 'goMarketplace',
    label: 'Marketplace',
    group: 'go-to',
    scope: 'shell-core-only',
    sequencePrefix: 'KeyG',
    code: 'KeyM',
    macDisplay: 'G M',
    otherDisplay: 'G M',
    path: '/marketplace',
  },
  {
    id: 'goLogs',
    label: 'Logs',
    group: 'go-to',
    scope: 'shell-core-only',
    sequencePrefix: 'KeyG',
    code: 'KeyL',
    macDisplay: 'G L',
    otherDisplay: 'G L',
    path: '/observability/logs',
  },
  {
    id: 'goSettings',
    label: 'Settings',
    group: 'go-to',
    scope: 'shell-core-only',
    sequencePrefix: 'KeyG',
    code: 'KeyS',
    macDisplay: 'G S',
    otherDisplay: 'G S',
    path: '/settings',
  },
] as const;

export const SHORTCUT_BY_ID = new Map<StudioShortcutSpec['id'], StudioShortcutSpec>(
  STUDIO_SHORTCUTS.map((spec) => [spec.id, spec]),
);

export const GO_TO_SEQUENCE_MAP = new Map<string, StudioShortcutSpec>(
  STUDIO_SHORTCUTS.filter((spec) => spec.sequencePrefix === 'KeyG').map((spec) => [spec.code, spec]),
);

export function isMacPlatform(): boolean {
  if (typeof window !== 'undefined') {
    const hostPlatform = window.__KB_HOST__?.platform;
    if (hostPlatform === 'macos' || hostPlatform === 'ios') {
      return true;
    }
    if (hostPlatform === 'windows' || hostPlatform === 'linux') {
      return false;
    }
  }
  if (typeof navigator !== 'undefined') {
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  }
  return false;
}

export function formatShortcut(
  specOrId: StudioShortcutSpec | StudioShortcutSpec['id'],
  mac = isMacPlatform(),
): string {
  const spec = typeof specOrId === 'string' ? SHORTCUT_BY_ID.get(specOrId) : specOrId;
  if (!spec) {
    return '';
  }
  return mac ? spec.macDisplay : spec.otherDisplay;
}

export interface KeyEventLike {
  code: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  target: EventTarget | null;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }
  const el = target as HTMLElement;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  if (typeof el.closest === 'function') {
    return Boolean(
      el.closest('[contenteditable="true"], .monaco-editor, .cm-editor, .xterm, [role="textbox"]'),
    );
  }
  return false;
}

export function isInsidePluginSurface(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }
  const el = target as HTMLElement;
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[data-kb-plugin-surface="true"], [data-kb-hotkeys="disabled"]'));
  }
  return false;
}

/**
 * Matches Tier A (`shell-modifier`) shortcuts using physical `event.code` so EN/RU
 * layouts behave identically. Returns `null` when the event was already handled by
 * a plugin (`defaultPrevented`) or targets an editable field (except `commandPalette`).
 */
export function matchModifierShortcut(
  event: KeyEventLike,
  mac = isMacPlatform(),
): StudioShortcutSpec['id'] | null {
  if (event.defaultPrevented) {
    return null;
  }

  const hasMod = mac
    ? event.metaKey && !event.ctrlKey && !event.altKey
    : event.ctrlKey && !event.metaKey && !event.altKey;

  if (hasMod && !event.shiftKey && event.code === 'KeyK') {
    return 'commandPalette';
  }

  if (isEditableTarget(event.target)) {
    return null;
  }

  if (hasMod && !event.shiftKey) {
    if (event.code === 'Comma') {
      return 'settings';
    }
    if (event.code === 'Backslash') {
      return 'toggleSidebar';
    }
    if (mac && event.code === 'BracketLeft') {
      return 'navBack';
    }
    if (mac && event.code === 'BracketRight') {
      return 'navForward';
    }
  }

  if (!mac && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    if (event.code === 'ArrowLeft') {
      return 'navBack';
    }
    if (event.code === 'ArrowRight') {
      return 'navForward';
    }
  }

  if (hasMod && event.shiftKey && event.code === 'KeyL') {
    return 'toggleTheme';
  }

  return null;
}

export interface CoreShortcutContext {
  isPluginPage: boolean;
  overlayOpen: boolean;
}

/**
 * Checks whether Tier B (`?` and `G + <key>`) shortcuts are allowed to run.
 */
export function canRunCoreShortcut(event: KeyEventLike, ctx: CoreShortcutContext): boolean {
  if (event.defaultPrevented || ctx.isPluginPage || ctx.overlayOpen) {
    return false;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) {
    return false;
  }
  if (isEditableTarget(event.target) || isInsidePluginSurface(event.target)) {
    return false;
  }
  return true;
}

/** Matches the standalone `?` help shortcut. */
export function isHelpShortcut(event: KeyEventLike): boolean {
  return event.key === '?' || (event.shiftKey && event.code === 'Slash');
}
