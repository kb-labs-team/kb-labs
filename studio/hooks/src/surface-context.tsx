import * as React from 'react';
import type { StudioSurfaceDescriptor, StudioSurfacePlacement } from '@kb-labs/plugin-contracts';

/** Ephemeral, non-authoritative attention hint reported by a mounted surface (`ADR-0073 §4`, `S-478.9`). */
export type StudioSurfaceAttention = 'idle' | 'needs_input' | 'needs_approval';

/** Draft-only host bridge plus ephemeral attention hint exposed to mounted plugin surfaces (`ADR-0073 §4`, `S-478.8`, `S-478.9`). */
export interface StudioSurfaceHostBridge {
  /** Propose or append draft text into the host composer. Never auto-sends or executes tools. */
  insertDraft?: (text: string) => void;
  /** Optional hint asking the host to open a surface inside its inspector widget tabs. */
  openInspector?: (descriptor?: StudioSurfaceDescriptor) => void;
  /** Optional ephemeral semantic attention state. Host owns localized copy, priority, and cleanup. */
  onAttentionChange?: (state: StudioSurfaceAttention) => void;
}

export interface StudioSurfaceContextValue {
  descriptor: StudioSurfaceDescriptor;
  bridge: StudioSurfaceHostBridge;
}

export interface StudioSurfaceSlotProps {
  descriptor: StudioSurfaceDescriptor;
  placement?: StudioSurfacePlacement;
  bridge?: StudioSurfaceHostBridge;
  fallback?: React.ReactNode;
}

export type StudioSurfaceHostRenderer = (props: StudioSurfaceSlotProps) => React.ReactNode;

const StudioSurfaceContext = React.createContext<StudioSurfaceContextValue | null>(null);
const StudioSurfaceHostContext = React.createContext<StudioSurfaceHostRenderer | null>(null);

export function StudioSurfaceProvider({
  value,
  children,
}: {
  value: StudioSurfaceContextValue;
  children: React.ReactNode;
}) {
  return (
    <StudioSurfaceContext.Provider value={value}>
      {children}
    </StudioSurfaceContext.Provider>
  );
}

/**
 * Read the validated descriptor and draft-only bridge for the currently mounted
 * Studio plugin surface (`ADR-0073 §4`, `S-478.2`).
 */
export function useStudioSurface(): StudioSurfaceContextValue {
  const ctx = React.useContext(StudioSurfaceContext);
  if (!ctx) {
    throw new Error('useStudioSurface() must be called inside a mounted Studio surface.');
  }
  return ctx;
}

export function StudioSurfaceHostProvider({
  renderSurface,
  children,
}: {
  renderSurface: StudioSurfaceHostRenderer;
  children: React.ReactNode;
}) {
  return (
    <StudioSurfaceHostContext.Provider value={renderSurface}>
      {children}
    </StudioSurfaceHostContext.Provider>
  );
}

export function useStudioSurfaceHost(): StudioSurfaceHostRenderer | null {
  return React.useContext(StudioSurfaceHostContext);
}

/**
 * Host-neutral slot for mounting opt-in rich plugin surfaces (`kb.studio-surface/1`).
 * Never leaks raw descriptor props when no host renderer is installed.
 */
export function UISurfaceSlot({ descriptor, placement, bridge, fallback = null }: StudioSurfaceSlotProps) {
  const renderSurface = useStudioSurfaceHost();
  if (!renderSurface) {
    return <>{fallback}</>;
  }
  return <>{renderSurface({ descriptor, placement, bridge, fallback })}</>;
}
