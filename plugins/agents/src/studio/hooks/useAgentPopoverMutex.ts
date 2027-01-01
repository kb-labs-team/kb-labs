import { useCallback, useState } from 'react';

export type AgentPopoverId = 'add' | 'access' | 'model' | 'workspace' | 'profile';

/**
 * Single mutex ensuring at most one composer popover is open at a time (`S-484.3`).
 */
export function useAgentPopoverMutex() {
  const [activePopover, setActivePopover] = useState<AgentPopoverId | null>(null);

  const isOpen = useCallback((id: AgentPopoverId) => activePopover === id, [activePopover]);

  const setOpen = useCallback((id: AgentPopoverId, open: boolean) => {
    setActivePopover((prev) => {
      if (open) { return id; }
      return prev === id ? null : prev;
    });
  }, []);

  const closeAll = useCallback(() => setActivePopover(null), []);

  return { activePopover, isOpen, setOpen, closeAll };
}
