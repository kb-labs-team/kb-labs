import type { Connection, NodeTypes, EdgeTypes } from '@xyflow/react';
import type * as React from 'react';
import type { UIActionBarGroup } from '../composite/UIActionBar';

export type UIGraphDirection = 'TB' | 'LR';

export type UIGraphEdgeVariant =
  | 'default'
  | 'primary'
  | 'trigger'
  | 'data'
  | 'artifact'
  | 'loop'
  | 'skip';

export interface UIGraphLayoutPoint {
  x: number;
  y: number;
}

export interface UIGraphNodeInput<TData extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  /** Registered custom ReactFlow node type key (falls back to 'default') */
  type?: string;
  /** Explicit box dimensions used by ELK for guaranteed zero-overlap layout */
  width: number;
  height: number;
  data: TData;
  /** Optional layer pinning (e.g. 'FIRST' for entry/trigger nodes) */
  layerConstraint?: 'FIRST' | 'LAST' | 'NONE';
  /** Allow dragging this node manually (default true) */
  draggable?: boolean;
  /** Allow selecting this node (default true) */
  selectable?: boolean;
  /** Optional CSS class on node wrapper */
  className?: string;
  /** Optional test ID forwarded as wrapper data attribute if needed */
  testId?: string;
}

export interface UIGraphEdgeInput<TData extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  variant?: UIGraphEdgeVariant;
  label?: string;
  /** Optional subtle flow animation (disabled when prefers-reduced-motion is set) */
  animated?: boolean;
  /** Optional back-edge flag (loops/restarts) so primary DAG layering stays clean */
  isBackEdge?: boolean;
  /** Optional overlay flag (hover/focus data or artifact edges) excluded from ELK layout */
  layoutIgnore?: boolean;
  /** Optional disconnect handler rendered as a crisp hover × pill on the edge */
  onRemove?: () => void;
  /** Optional insert handler rendered as a crisp hover + pill on the edge */
  onInsert?: () => void;
  /** Accessible label for disconnect action */
  removeLabel?: string;
  /** Accessible label for insert action */
  insertLabel?: string;
  /** Optional domain payload */
  data?: TData;
}

export interface UIGraphLayoutResult {
  positions: Record<string, UIGraphLayoutPoint>;
  edgeRoutes: Record<string, UIGraphLayoutPoint[]>;
}

export interface UIGraphLayoutOptions {
  direction: UIGraphDirection;
  /** Spacing between sibling nodes in the same layer (default: 56) */
  nodeGap?: number;
  /** Spacing between consecutive layers (default: 80) */
  layerGap?: number;
  /** Spacing between parallel routed edges (default: 18) */
  edgeGap?: number;
}

export interface UIGraphCanvasLabels {
  zoomOut?: string;
  zoomIn?: string;
  resetZoom?: string;
  fitToView?: string;
  autoLayout?: string;
  directionTB?: string;
  directionLR?: string;
  minimapToggle?: string;
  ariaLabel?: string;
}

export interface UIGraphCanvasProps<
  TNodeData extends Record<string, unknown> = Record<string, unknown>,
  TEdgeData extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Logical nodes; ELK computes conflict-free positions automatically */
  nodes: readonly UIGraphNodeInput<TNodeData>[];
  /** Logical edges; ELK computes orthogonal bend-points avoiding nodes */
  edges: readonly UIGraphEdgeInput<TEdgeData>[];
  /** Custom ReactFlow node renderers */
  nodeTypes?: NodeTypes;
  /** Optional override/extension edge renderers */
  edgeTypes?: EdgeTypes;
  /** Controlled or initial layout direction */
  direction?: UIGraphDirection;
  /** Default layout direction when uncontrolled (default: 'TB') */
  defaultDirection?: UIGraphDirection;
  onDirectionChange?: (direction: UIGraphDirection) => void;
  /** Currently selected node ID (optional controlled sync) */
  selectedNodeId?: string | null;
  /** Currently hovered/focused node ID override */
  hoveredNodeId?: string | null;
  onNodeClick?: (nodeId: string, event: React.MouseEvent) => void;
  /** Called when a focused node is activated with Enter or Space (falls back to onNodeClick) */
  onNodeActivate?: (nodeId: string, event: React.KeyboardEvent) => void;
  onNodeHover?: (nodeId: string | null) => void;
  onPaneClick?: () => void;
  onConnect?: (connection: Connection) => void;
  /** Allow interactive drag-to-connect handles */
  connectable?: boolean;
  /** Allow dragging nodes to adjust layout temporarily */
  draggable?: boolean;
  /** Toggleable minimap default (default: false) */
  defaultMinimapOpen?: boolean;
  /** Show bottom-left UIActionBar controls (default: true) */
  showToolbar?: boolean;
  /** Extra action groups appended to the canvas UIActionBar (e.g. "+ Add Job") */
  toolbarExtra?: readonly UIActionBarGroup[];
  /** Custom layout spacing overrides */
  layoutOptions?: Omit<UIGraphLayoutOptions, 'direction'>;
  /** Key that triggers re-fit when changed (e.g. workflowId) */
  fitKey?: string;
  /** Theme override ('light' | 'dark' | 'system') */
  colorMode?: 'light' | 'dark' | 'system';
  /** Localized toolbar & ARIA labels */
  labels?: UIGraphCanvasLabels;
  /** Optional floating overlays rendered inside the canvas frame */
  children?: React.ReactNode;
  className?: string;
  testId?: string;
  /** Minimum auto-fit zoom so labels remain legible on desktop (default: 0.65) */
  minFitZoom?: number;
}
