import * as React from 'react';

export interface UseScopedHotkeyOptions {
  enabled?: boolean;
  allowInInput?: boolean;
  preventDefault?: boolean;
  target?: React.RefObject<HTMLElement | null>;
}

interface ParsedCombo {
  mod: boolean;
  meta: boolean;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

function detectMac(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  return /mac|iphone|ipad|ipod/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function parseCombo(combo: string): ParsedCombo {
  const tokens = combo.split('+').map((part) => part.trim()).filter(Boolean);
  let mod = false;
  let meta = false;
  let ctrl = false;
  let shift = false;
  let alt = false;
  let key = '';

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'mod' || lower === 'cmdorctrl') { mod = true; }
    else if (lower === 'meta' || lower === 'cmd') { meta = true; }
    else if (lower === 'ctrl' || lower === 'control') { ctrl = true; }
    else if (lower === 'shift') { shift = true; }
    else if (lower === 'alt' || lower === 'option') { alt = true; }
    else { key = token; }
  }

  return { mod, meta, ctrl, shift, alt, key };
}

function matchesCombo(event: KeyboardEvent, parsed: ParsedCombo, isMac: boolean): boolean {
  const expectMeta = parsed.meta || (parsed.mod && isMac);
  const expectCtrl = parsed.ctrl || (parsed.mod && !isMac);
  if (event.metaKey !== expectMeta) { return false; }
  if (event.ctrlKey !== expectCtrl) { return false; }
  if (event.shiftKey !== parsed.shift) { return false; }
  if (event.altKey !== parsed.alt) { return false; }

  const key = parsed.key;
  if (!key) { return false; }
  if (event.code === key) { return true; }
  if (key.length === 1 && event.code === `Key${key.toUpperCase()}`) { return true; }
  if (key.length === 1 && event.code === `Digit${key}`) { return true; }
  return event.key.toLowerCase() === key.toLowerCase();
}

export function formatKeyCombo(combo: string, isMac = detectMac()): string[] {
  const parsed = parseCombo(combo);
  const out: string[] = [];
  if (parsed.ctrl || (parsed.mod && !isMac)) { out.push(isMac ? '⌃' : 'Ctrl'); }
  if (parsed.alt) { out.push(isMac ? '⌥' : 'Alt'); }
  if (parsed.shift) { out.push(isMac ? '⇧' : 'Shift'); }
  if (parsed.meta || (parsed.mod && isMac)) { out.push('⌘'); }
  if (parsed.key) {
    if (/^Key[A-Z]$/i.test(parsed.key)) { out.push(parsed.key.slice(3).toUpperCase()); }
    else if (/^Digit[0-9]$/i.test(parsed.key)) { out.push(parsed.key.slice(5)); }
    else if (parsed.key === 'Escape') { out.push('Esc'); }
    else if (parsed.key === 'Enter') { out.push('↵'); }
    else { out.push(parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key); }
  }
  return out;
}

/**
 * Plugin-safe, layout-independent (`event.code`) hotkey hook that cooperates
 * with Studio's shell shortcuts via `event.defaultPrevented`.
 */
export function useScopedHotkey(
  combo: string,
  handler: (event: KeyboardEvent) => void,
  options: UseScopedHotkeyOptions = {},
): void {
  const { enabled = true, allowInInput = false, preventDefault = true, target } = options;
  const handlerRef = React.useRef(handler);
  handlerRef.current = handler;

  React.useEffect(() => {
    if (!enabled) {
      return;
    }
    const parsed = parseCombo(combo);
    const mac = detectMac();
    const element = target?.current ?? window;

    const listener = (rawEvent: Event) => {
      const event = rawEvent as KeyboardEvent;
      if (event.defaultPrevented) {
        return;
      }
      if (!allowInInput && isEditableTarget(event.target)) {
        return;
      }
      if (!matchesCombo(event, parsed, mac)) {
        return;
      }
      if (preventDefault) {
        event.preventDefault();
      }
      handlerRef.current(event);
    };

    element.addEventListener('keydown', listener);
    return () => element.removeEventListener('keydown', listener);
  }, [combo, enabled, allowInInput, preventDefault, target]);
}
