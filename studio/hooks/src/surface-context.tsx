import * as React from 'react';
import type { StudioSurfaceDescriptor, StudioSurfacePlacement } from '@kb-labs/plugin-contracts';

/** Ephemeral, non-authoritative attention hint reported by a mounted surface (`ADR-0075 §4`, `S-495.9`). */
export type StudioSurfaceAttention = 'idle' | 'needs_input' | 'needs_approval';

/** Ephemeral lifecycle state reported by a mounted surface (`S-510.2`). */
export type StudioSurfaceLifecycleState = 'active' | 'reconnecting' | 'ended' | 'error';

/** Structured, host-sanitized context item pinned from a mounted surface (`S-510.1`). */
export interface StudioSurfacePinnedContext {
  id: string;
  label: string;
  kind?: 'element' | 'selection' | 'region';
  selector?: string;
  sourceUrl?: string;
  excerpt?: string;
  bounds?: string;
}

/** Draft-only host bridge plus ephemeral attention/lifecycle hints exposed to mounted plugin surfaces (`ADR-0075 §4`, `S-495.8`, `S-495.9`, `S-510`). */
export interface StudioSurfaceHostBridge {
  /** Propose or append draft text into the host composer. Never auto-sends or executes tools. */
  insertDraft?: (text: string) => void;
  /** Pin a structured context chip (e.g. a DOM element from Agent Desk) into the composer without auto-sending. */
  pinContext?: (item: StudioSurfacePinnedContext) => void;
  /** Optional hint asking the host to open a surface inside its inspector widget tabs. */
  openInspector?: (descriptor?: StudioSurfaceDescriptor) => void;
  /** Optional ephemeral semantic attention state. Host owns localized copy, priority, and cleanup. */
  onAttentionChange?: (state: StudioSurfaceAttention) => void;
  /** Optional ephemeral lifecycle state for honest surface toolbar/launcher indicators. */
  onLifecycleChange?: (state: StudioSurfaceLifecycleState) => void;
  /** Optional hint asking the host to close this surface tab. */
  requestClose?: () => void;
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
 * Studio plugin surface (`ADR-0075 §4`, `S-495.2`).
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
