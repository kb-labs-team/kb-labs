import { useEffect } from 'react';

interface UseAgentHotkeysOptions {
  enabled: boolean;
  onNewChat: () => void;
  onToggleInspector?: () => void;
  onTogglePlanMode: () => void;
  onEscapeLayer: () => boolean;
}

/**
 * Conflict-free keyboard shortcuts (`S-484.5`):
 * - `Shift+Tab` toggles Plan mode ONLY when focus is inside the composer textarea.
 * - `Mod+N` starts a new chat.
 * - `Mod+.` toggles Right Inspector.
 * - `Escape` closes only the topmost open layer (never rejects proposals or stops runs).
 */
export function useAgentHotkeys({
  enabled,
  onNewChat,
  onToggleInspector,
  onTogglePlanMode,
  onEscapeLayer,
}: UseAgentHotkeysOptions) {
  useEffect(() => {
    if (!enabled) { return; }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) { return; }
      const mod = event.metaKey || event.ctrlKey;
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        target && (
          target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.isContentEditable
          || target.closest?.('[contenteditable="true"]')
        ),
      );
      const inDialog = Boolean(target?.closest?.('[role="dialog"], .ant-modal-wrap, .ant-drawer'));

      if (mod && event.key.toLowerCase() === 'n' && !event.shiftKey && !event.altKey) {
        if (inEditable || inDialog) { return; }
        event.preventDefault();
        onNewChat();
        return;
      }

      if (mod && event.key === '.' && !event.shiftKey && !event.altKey && onToggleInspector) {
        const isComposer = target?.dataset?.agentComposer === 'true';
        if ((inEditable && !isComposer) || inDialog) { return; }
        event.preventDefault();
        onToggleInspector();
        return;
      }

      if (event.key === 'Tab' && event.shiftKey && !mod && !event.altKey) {
        if (target?.dataset?.agentComposer === 'true') {
          event.preventDefault();
          onTogglePlanMode();
        }
        return;
      }

      if (event.key === 'Escape') {
        if (onEscapeLayer()) {
          event.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [enabled, onNewChat, onToggleInspector, onTogglePlanMode, onEscapeLayer]);
}
