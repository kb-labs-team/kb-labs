import * as React from 'react';
import clsx from 'clsx';
import styles from './UIKbd.module.css';

export interface UIKbdProps {
  /** Key combo string (e.g. "mod+K", "G D") or array of keys (e.g. ["mod", "shift", "P"]). */
  keys?: string | string[];
  /** Custom key content when not using `keys`. */
  children?: React.ReactNode;
  size?: 'sm' | 'md';
  /** Override platform detection for deterministic rendering/tests. */
  isMac?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

function detectMac(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const source = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
  return /mac|iphone|ipad|ipod/i.test(source);
}

function formatKeyToken(token: string, isMac: boolean): string {
  const normalized = token.trim().toLowerCase();
  if (normalized === 'mod' || normalized === 'cmdorctrl') {
    return isMac ? '⌘' : 'Ctrl';
  }
  if (normalized === 'meta' || normalized === 'cmd') {
    return isMac ? '⌘' : 'Meta';
  }
  if (normalized === 'ctrl' || normalized === 'control') {
    return isMac ? '⌃' : 'Ctrl';
  }
  if (normalized === 'shift') {
    return isMac ? '⇧' : 'Shift';
  }
  if (normalized === 'alt' || normalized === 'option') {
    return isMac ? '⌥' : 'Alt';
  }
  if (normalized === 'enter' || normalized === 'return') {
    return '↵';
  }
  if (normalized === 'esc' || normalized === 'escape') {
    return 'Esc';
  }
  if (normalized === 'backspace') {
    return '⌫';
  }
  if (normalized === 'arrowup' || normalized === 'up') {
    return '↑';
  }
  if (normalized === 'arrowdown' || normalized === 'down') {
    return '↓';
  }
  if (normalized === 'arrowleft' || normalized === 'left') {
    return '←';
  }
  if (normalized === 'arrowright' || normalized === 'right') {
    return '→';
  }
  if (/^key[a-z]$/i.test(token.trim())) {
    return token.trim().slice(3).toUpperCase();
  }
  if (/^digit[0-9]$/i.test(token.trim())) {
    return token.trim().slice(5);
  }
  return token.trim().length === 1 ? token.trim().toUpperCase() : token.trim();
}

export function UIKbd({
  keys,
  children,
  size = 'md',
  isMac,
  className,
  style,
}: UIKbdProps) {
  const mac = isMac ?? detectMac();

  if (!keys) {
    return (
      <kbd className={clsx(styles.key, size === 'sm' && styles.sm, className)} style={style}>
        {children}
      </kbd>
    );
  }

  const parts = Array.isArray(keys)
    ? keys
    : keys
        .split('+')
        .flatMap((chunk) => chunk.trim().split(/\s+/))
        .filter(Boolean);

  if (parts.length === 1) {
    return (
      <kbd className={clsx(styles.key, size === 'sm' && styles.sm, className)} style={style}>
        {formatKeyToken(parts[0]!, mac)}
      </kbd>
    );
  }

  return (
    <span className={clsx(styles.group, className)} style={style}>
      {parts.map((part, idx) => (
        <kbd key={`${part}-${idx}`} className={clsx(styles.key, size === 'sm' && styles.sm)}>
          {formatKeyToken(part, mac)}
        </kbd>
      ))}
    </span>
  );
}
