import * as React from 'react';

export interface ShellBackConfig {
  /** Explicit destination route (shell renders an accessible link). */
  to?: string;
  /** Custom back handler (takes precedence over `to`, e.g. state-based subviews or unsaved guards). */
  onBack?: () => void;
  /** Accessible label and tooltip, e.g. "Back to Runs" or "Back to Marketplace". */
  label?: string;
  /** Explicitly hide the shell back control for this view. */
  hidden?: boolean;
}

interface ShellBackEntry {
  id: symbol;
  config: ShellBackConfig;
}

interface ShellBackActions {
  register: (id: symbol, config: ShellBackConfig) => void;
  unregister: (id: symbol) => void;
}

const ShellBackActionsContext = React.createContext<ShellBackActions | null>(null);
const ShellBackActiveContext = React.createContext<ShellBackConfig | null>(null);

/**
 * Provides a shared shell back-button registry consumed by the desktop/tablet
 * workspace bar and mobile top bar. Uses a LIFO stack so nested detail views
 * cleanly override parent registrations and restore them on unmount.
 *
 * Actions and active state live in separate contexts so registrants never
 * re-run their effect when the active entry changes.
 */
export function ShellBackProvider({ children }: { children: React.ReactNode }) {
  const [entries, setEntries] = React.useState<ShellBackEntry[]>([]);

  const register = React.useCallback((id: symbol, config: ShellBackConfig) => {
    setEntries((prev) => {
      const idx = prev.findIndex((entry) => entry.id === id);
      if (idx >= 0) {
        const current = prev[idx]!;
        if (
          current.config.to === config.to &&
          current.config.label === config.label &&
          current.config.hidden === config.hidden &&
          current.config.onBack === config.onBack
        ) {
          return prev;
        }
        const next = prev.slice();
        next[idx] = { id, config };
        return next;
      }
      return [...prev, { id, config }];
    });
  }, []);

  const unregister = React.useCallback((id: symbol) => {
    setEntries((prev) => {
      if (!prev.some((entry) => entry.id === id)) {
        return prev;
      }
      return prev.filter((entry) => entry.id !== id);
    });
  }, []);

  const actions = React.useMemo<ShellBackActions>(
    () => ({ register, unregister }),
    [register, unregister],
  );

  const active = entries.length > 0 ? entries[entries.length - 1]!.config : null;

  return (
    <ShellBackActionsContext.Provider value={actions}>
      <ShellBackActiveContext.Provider value={active}>
        {children}
      </ShellBackActiveContext.Provider>
    </ShellBackActionsContext.Provider>
  );
}

/**
 * Read the currently active shell back registration (if any).
 */
export function useActiveShellBack(): ShellBackConfig | null {
  return React.useContext(ShellBackActiveContext);
}

/**
 * Configure the shared Studio top-bar back control for the current page or plugin view.
 *
 * Pass `null`/`undefined` to leave default shell behavior untouched, or `{ hidden: true }`
 * to suppress the automatic sub-route back arrow.
 */
export function useShellBack(config: ShellBackConfig | null | undefined): void {
  const actions = React.useContext(ShellBackActionsContext);
  const idRef = React.useRef<symbol | null>(null);
  if (!idRef.current) {
    idRef.current = Symbol('shell-back');
  }

  const onBackRef = React.useRef(config?.onBack);
  onBackRef.current = config?.onBack;
  const hasOnBack = typeof config?.onBack === 'function';
  const to = config?.to;
  const label = config?.label;
  const hidden = config?.hidden;
  const hasConfig = Boolean(config && (to || hasOnBack || label || hidden));

  const stableOnBack = React.useCallback(() => {
    onBackRef.current?.();
  }, []);

  React.useEffect(() => {
    if (!actions) {
      return;
    }
    const id = idRef.current!;
    if (!hasConfig) {
      actions.unregister(id);
      return;
    }
    actions.register(id, {
      ...(to !== undefined ? { to } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(hidden !== undefined ? { hidden } : {}),
      ...(hasOnBack ? { onBack: stableOnBack } : {}),
    });
    return () => {
      actions.unregister(id);
    };
  }, [actions, hasConfig, to, label, hidden, hasOnBack, stableOnBack]);
}
