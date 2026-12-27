/**
 * UIGraphCanvas — Unified KB Labs Studio Graph Canvas Engine
 *
 * Built on `@xyflow/react` v12 + lazy `elkjs` orthogonal layered layout.
 * Reuses `UIActionBar` for floating controls and `@kb-labs/studio-ui-core`
 * CSS variables for seamless Dark & Light themes.
 */

import * as React from 'react';
import {
  Background,
  BackgroundVariant,
  ConnectionLineType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  useUpdateNodeInternals,
  useViewport,
  type Connection,
  type Edge,
  type EdgeTypes,
  type Node,
  type NodeChange,
  type NodeTypes,
  type OnNodeDrag,
} from '@xyflow/react';
import clsx from 'clsx';
import { UIActionBar, type UIActionBarGroup } from '../composite/UIActionBar';
import {
  computeElkGraphLayout,
  computeFallbackGraphLayout,
  resolveNodeOverlap,
} from './layout-elk';
import { UIGraphEdge, type UIGraphEdgeInternalData } from './UIGraphEdge';
import type {
  UIGraphCanvasProps,
  UIGraphDirection,
  UIGraphLayoutPoint,
} from './types';
import styles from './UIGraphCanvas.module.css';

function MinusGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function FitGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.5 6V3.5a1 1 0 0 1 1-1H6M10 2.5h2.5a1 1 0 0 1 1 1V6M13.5 10v2.5a1 1 0 0 1-1 1H10M6 13.5H3.5a1 1 0 0 1-1-1V10"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function AutoLayoutGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="5" height="4" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9" y="2" width="5" height="4" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="5.5" y="10" width="5" height="4" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <path d="M4.5 6v2h7V6M8 8v2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function DirectionGlyph({ direction }: { direction: UIGraphDirection }) {
  return direction === 'TB' ? (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 2.5v11M4.5 10L8 13.5 11.5 10"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ) : (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.5 8h11M10 4.5L13.5 8 10 11.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function MinimapGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <rect x="4" y="4.5" width="3.5" height="2.5" rx="0.6" fill="currentColor" />
      <rect x="8.5" y="9" width="3.5" height="2.5" rx="0.6" fill="currentColor" opacity="0.65" />
    </svg>
  );
}

const DEFAULT_EDGE_TYPES: EdgeTypes = {
  kbEdge: UIGraphEdge,
};

function subscribeDocumentTheme(callback: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {};
  }
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'class'],
  });
  return () => observer.disconnect();
}

function getDocumentColorModeSnapshot(): 'light' | 'dark' {
  if (typeof document === 'undefined') {
    return 'dark';
  }
  const root = document.documentElement;
  const dataTheme = root.getAttribute('data-theme');
  if (dataTheme === 'light' || root.classList.contains('light')) {
    return 'light';
  }
  return 'dark';
}

function useDocumentColorMode(): 'light' | 'dark' {
  return React.useSyncExternalStore(
    subscribeDocumentTheme,
    getDocumentColorModeSnapshot,
    () => 'dark',
  );
}

function UIGraphCanvasInner<
  TNodeData extends Record<string, unknown>,
  TEdgeData extends Record<string, unknown>,
>({
  nodes: inputNodes,
  edges: inputEdges,
  nodeTypes,
  edgeTypes,
  direction: controlledDirection,
  defaultDirection = 'TB',
  onDirectionChange,
  selectedNodeId,
  hoveredNodeId: controlledHoveredNodeId,
  onNodeClick,
  onNodeActivate,
  onNodeHover,
  onPaneClick,
  onConnect,
  connectable = true,
  draggable = true,
  defaultMinimapOpen = false,
  showToolbar = true,
  toolbarExtra,
  layoutOptions,
  fitKey,
  colorMode,
  labels,
  children,
  className,
  testId,
  minFitZoom = 0.3,
}: UIGraphCanvasProps<TNodeData, TEdgeData>) {
  const reactFlow = useReactFlow();
  const updateNodeInternals = useUpdateNodeInternals();
  const documentColorMode = useDocumentColorMode();
  const resolvedColorMode = colorMode ?? documentColorMode;
  const { zoom } = useViewport();

  const [uncontrolledDirection, setUncontrolledDirection] =
    React.useState<UIGraphDirection>(defaultDirection);
  const direction = controlledDirection ?? uncontrolledDirection;

  const [minimapOpen, setMinimapOpen] = React.useState(defaultMinimapOpen);
  const [internalHoveredNodeId, setInternalHoveredNodeId] = React.useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = React.useState<string | null>(null);
  const [useElkRoutes, setUseElkRoutes] = React.useState(false);
  const [edgeRoutes, setEdgeRoutes] = React.useState<Record<string, UIGraphLayoutPoint[]>>({});
  const [layoutNonce, setLayoutNonce] = React.useState(0);
  const [isLayouting, setIsLayouting] = React.useState(false);

  const activeHoveredNodeId = controlledHoveredNodeId ?? internalHoveredNodeId;
  const draggedNodesRef = React.useRef<Set<string>>(new Set());
  const layoutDraggedNodesRef = React.useRef<Set<string>>(new Set());
  const layoutGenerationRef = React.useRef(0);
  const userInteractionSeqRef = React.useRef(0);
  const fitTimerRef = React.useRef<number | null>(null);
  const autoFittedSignatureRef = React.useRef<string | null>(null);

  const cancelPendingFit = React.useCallback(() => {
    if (fitTimerRef.current !== null) {
      window.clearTimeout(fitTimerRef.current);
      fitTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => cancelPendingFit, [cancelPendingFit]);

  // Topology signature drives ELK recomputation when graph structure, direction, or spacing changes.
  const topologySignature = React.useMemo(() => {
    const nodeSig = inputNodes
      .map((n) => `${n.id}:${Math.round(n.width)}x${Math.round(n.height)}:${n.layerConstraint ?? ''}`)
      .join('|');
    const edgeSig = inputEdges
      .filter((e) => !e.layoutIgnore)
      .map((e) => `${e.id}:${e.source}->${e.target}:${e.isBackEdge ? 1 : 0}`)
      .join('|');
    const gapSig = `${layoutOptions?.nodeGap ?? ''}:${layoutOptions?.layerGap ?? ''}:${layoutOptions?.edgeGap ?? ''}`;
    return `${direction}::${layoutNonce}::${gapSig}::${nodeSig}::${edgeSig}`;
  }, [
    direction,
    inputEdges,
    inputNodes,
    layoutNonce,
    layoutOptions?.edgeGap,
    layoutOptions?.layerGap,
    layoutOptions?.nodeGap,
  ]);

  // Synchronous fallback positions for instant first frame & jsdom tests.
  const fallbackLayout = React.useMemo(
    () =>
      computeFallbackGraphLayout(
        inputNodes,
        inputEdges,
        direction,
        layoutOptions?.nodeGap,
        layoutOptions?.layerGap,
      ),
    [direction, inputEdges, inputNodes, layoutOptions?.layerGap, layoutOptions?.nodeGap],
  );

  const [rfNodes, setRfNodes, onNodesChangeInternal] = useNodesState<Node>([]);

  // Sync nodes with fallback positions immediately whenever topology changes.
  const positionsRef = React.useRef<Record<string, UIGraphLayoutPoint>>({});

  React.useEffect(() => {
    const nextNodes: Node[] = inputNodes.map((item) => {
      const cachedPos =
        draggedNodesRef.current.has(item.id)
          ? positionsRef.current[item.id]
          : positionsRef.current[item.id] ?? fallbackLayout.positions[item.id] ?? { x: 0, y: 0 };
      const pos = cachedPos ?? { x: 0, y: 0 };
      positionsRef.current[item.id] = pos;
      return {
        id: item.id,
        type: item.type ?? 'default',
        position: pos,
        width: item.width,
        height: item.height,
        measured: { width: item.width, height: item.height },
        selected: selectedNodeId ? item.id === selectedNodeId : undefined,
        draggable: item.draggable ?? draggable,
        selectable: item.selectable ?? true,
        className: item.className,
        data: {
          ...item.data,
          __direction: direction,
        },
      };
    });
    setRfNodes(nextNodes);
  }, [direction, draggable, fallbackLayout.positions, inputNodes, selectedNodeId, setRfNodes]);

  const nodeIdsSignature = React.useMemo(
    () => inputNodes.map((n) => n.id).join('|'),
    [inputNodes],
  );

  // Re-measure handle positions whenever layout direction or node set changes
  // (ReactFlow v12 caches handle bounds and does not detect dynamic Handle side changes).
  React.useEffect(() => {
    const ids = inputNodes.map((n) => n.id);
    if (ids.length === 0) {
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      updateNodeInternals(ids);
    });
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direction, nodeIdsSignature, updateNodeInternals]);

  // Run ELK.js asynchronously on topology/direction/spacing changes or explicit Auto-Layout click.
  React.useEffect(() => {
    let cancelled = false;
    const generation = layoutGenerationRef.current + 1;
    layoutGenerationRef.current = generation;
    const layoutStartInteractionSeq = userInteractionSeqRef.current;
    const draggedDuringLayout = new Set<string>();
    layoutDraggedNodesRef.current = draggedDuringLayout;
    setIsLayouting(true);

    void computeElkGraphLayout(inputNodes, inputEdges, {
      direction,
      nodeGap: layoutOptions?.nodeGap,
      layerGap: layoutOptions?.layerGap,
      edgeGap: layoutOptions?.edgeGap,
    })
      .then((layout) => {
        if (cancelled || generation !== layoutGenerationRef.current) {
          return;
        }
        const preservedAny = draggedDuringLayout.size > 0;
        const nextPositions: Record<string, UIGraphLayoutPoint> = {};
        for (const item of inputNodes) {
          const currentPos = positionsRef.current[item.id];
          const layoutPos = layout.positions[item.id];
          if (draggedDuringLayout.has(item.id) && currentPos) {
            nextPositions[item.id] = currentPos;
          } else if (layoutPos) {
            nextPositions[item.id] = layoutPos;
          } else if (currentPos) {
            nextPositions[item.id] = currentPos;
          }
        }
        positionsRef.current = nextPositions;
        setEdgeRoutes(layout.edgeRoutes);
        setUseElkRoutes(!preservedAny);
        setRfNodes((prev) =>
          prev.map((node) => {
            if (draggedDuringLayout.has(node.id)) {
              return node;
            }
            return {
              ...node,
              position: layout.positions[node.id] ?? node.position,
            };
          }),
        );

        const ids = inputNodes.map((n) => n.id);
        const nextFitSig = `${fitKey ?? ''}:${direction}:${layoutNonce}`;
        const userMovedDuringLayout =
          userInteractionSeqRef.current !== layoutStartInteractionSeq;
        const shouldFit =
          autoFittedSignatureRef.current !== nextFitSig && !userMovedDuringLayout;
        if (shouldFit) {
          autoFittedSignatureRef.current = nextFitSig;
        }

        window.requestAnimationFrame(() => {
          if (cancelled || generation !== layoutGenerationRef.current) {
            return;
          }
          if (ids.length > 0) {
            updateNodeInternals(ids);
          }
          if (shouldFit) {
            window.requestAnimationFrame(() => {
              if (
                !cancelled &&
                generation === layoutGenerationRef.current &&
                userInteractionSeqRef.current === layoutStartInteractionSeq
              ) {
                void reactFlow.fitView({
                  padding: 0.14,
                  minZoom: minFitZoom,
                  maxZoom: 1,
                  duration: 240,
                });
              }
            });
          }
        });
      })
      .catch(() => {
        if (!cancelled && generation === layoutGenerationRef.current) {
          setUseElkRoutes(false);
        }
      })
      .finally(() => {
        if (!cancelled && generation === layoutGenerationRef.current) {
          setIsLayouting(false);
        }
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topologySignature]);

  // Gently re-center viewport when host panels toggle via `fitKey`,
  // unless the user manually interacts with the viewport or drags a node before it fires.
  const prevFitKeyRef = React.useRef(fitKey);
  React.useEffect(() => {
    if (prevFitKeyRef.current === fitKey) {
      return;
    }
    prevFitKeyRef.current = fitKey;
    cancelPendingFit();
    if (fitKey === undefined) {
      return;
    }
    const scheduledSeq = userInteractionSeqRef.current;
    fitTimerRef.current = window.setTimeout(() => {
      fitTimerRef.current = null;
      if (userInteractionSeqRef.current !== scheduledSeq) {
        return;
      }
      void reactFlow.fitView({
        padding: 0.14,
        minZoom: minFitZoom,
        maxZoom: 1,
        duration: 180,
      });
    }, 180);
    return cancelPendingFit;
  }, [cancelPendingFit, fitKey, minFitZoom, reactFlow]);

  const handleNodesChange = React.useCallback(
    (changes: NodeChange<Node>[]) => {
      let moved = false;
      for (const ch of changes) {
        if (ch.type === 'position' && ch.position) {
          positionsRef.current[ch.id] = ch.position;
          if (ch.dragging) {
            draggedNodesRef.current.add(ch.id);
            layoutDraggedNodesRef.current.add(ch.id);
            moved = true;
          }
        }
      }
      if (moved) {
        // Drop cached ELK bend-points while user drags manually so edges follow handles smoothly.
        setUseElkRoutes(false);
      }
      onNodesChangeInternal(changes);
    },
    [onNodesChangeInternal],
  );

  const handleNodeDragStart = React.useCallback<OnNodeDrag<Node>>(
    (_event, node) => {
      draggedNodesRef.current.add(node.id);
      layoutDraggedNodesRef.current.add(node.id);
      userInteractionSeqRef.current += 1;
      cancelPendingFit();
      setUseElkRoutes(false);
    },
    [cancelPendingFit],
  );

  const handleNodeDrag = React.useCallback<OnNodeDrag<Node>>((_event, node) => {
    positionsRef.current[node.id] = { x: node.position.x, y: node.position.y };
    draggedNodesRef.current.add(node.id);
    layoutDraggedNodesRef.current.add(node.id);
  }, []);

  const handleNodeDragStop = React.useCallback<OnNodeDrag<Node>>(
    (_event, node) => {
      const sizes: Record<string, { width: number; height: number }> = {};
      for (const n of inputNodes) {
        sizes[n.id] = { width: n.width, height: n.height };
      }
      const nextPositions: Record<string, UIGraphLayoutPoint> = {
        ...positionsRef.current,
        [node.id]: { x: node.position.x, y: node.position.y },
      };
      const resolved = resolveNodeOverlap(node.id, nextPositions, sizes, 24);
      if (
        Math.abs(resolved.x - node.position.x) > 0.5 ||
        Math.abs(resolved.y - node.position.y) > 0.5
      ) {
        positionsRef.current[node.id] = resolved;
        setRfNodes((prev) =>
          prev.map((item) => (item.id === node.id ? { ...item, position: resolved } : item)),
        );
      } else {
        positionsRef.current[node.id] = { x: node.position.x, y: node.position.y };
      }
    },
    [inputNodes, setRfNodes],
  );

  const mergedEdgeTypes = React.useMemo<EdgeTypes>(
    () => ({ ...DEFAULT_EDGE_TYPES, ...edgeTypes }),
    [edgeTypes],
  );

  const connectedEdgeIds = React.useMemo(() => {
    if (!activeHoveredNodeId) {
      return null;
    }
    const set = new Set<string>();
    for (const e of inputEdges) {
      if (e.source === activeHoveredNodeId || e.target === activeHoveredNodeId) {
        set.add(e.id);
      }
    }
    return set;
  }, [activeHoveredNodeId, inputEdges]);

  const rfEdges = React.useMemo<Edge[]>(
    () =>
      inputEdges.map((edge) => {
        const isHighlighted =
          hoveredEdgeId === edge.id ||
          Boolean(connectedEdgeIds && connectedEdgeIds.has(edge.id));
        const isDimmed =
          (hoveredEdgeId !== null && hoveredEdgeId !== edge.id) ||
          (connectedEdgeIds !== null && !connectedEdgeIds.has(edge.id));
        const data: UIGraphEdgeInternalData = {
          ...(edge.data ?? {}),
          variant: edge.variant ?? 'default',
          label: edge.label,
          animated: edge.animated,
          highlighted: isHighlighted,
          dimmed: isDimmed,
          elkPoints: edgeRoutes[edge.id],
          useElkRoute: useElkRoutes && !edge.layoutIgnore,
          onRemove: edge.onRemove,
          onInsert: edge.onInsert,
          removeLabel: edge.removeLabel,
          insertLabel: edge.insertLabel,
          onHoverChange: setHoveredEdgeId,
        };
        return {
          id: edge.id,
          type: 'kbEdge',
          source: edge.source,
          target: edge.target,
          sourceHandle: edge.sourceHandle,
          targetHandle: edge.targetHandle,
          zIndex: isHighlighted ? 5 : 1,
          data,
        };
      }),
    [connectedEdgeIds, edgeRoutes, hoveredEdgeId, inputEdges, useElkRoutes],
  );

  const handleToggleDirection = React.useCallback(() => {
    const next: UIGraphDirection = direction === 'TB' ? 'LR' : 'TB';
    if (controlledDirection === undefined) {
      setUncontrolledDirection(next);
    }
    onDirectionChange?.(next);
  }, [controlledDirection, direction, onDirectionChange]);

  const handleAutoLayout = React.useCallback(() => {
    cancelPendingFit();
    draggedNodesRef.current.clear();
    layoutDraggedNodesRef.current.clear();
    autoFittedSignatureRef.current = null;
    setLayoutNonce((n) => n + 1);
  }, [cancelPendingFit]);

  const toolbarGroups = React.useMemo<UIActionBarGroup[]>(() => {
    const base: UIActionBarGroup[] = [
      {
        id: 'zoom',
        items: [
          {
            id: 'zoom-out',
            label: labels?.zoomOut ?? 'Zoom out',
            icon: <MinusGlyph />,
            iconOnly: true,
            pin: true,
            testId: 'canvas-zoom-out',
            onClick: () => {
              userInteractionSeqRef.current += 1;
              cancelPendingFit();
              void reactFlow.zoomOut({ duration: 150 });
            },
          },
          {
            id: 'zoom-reset',
            label: `${Math.round(zoom * 100)}%`,
            tooltip: labels?.resetZoom ?? 'Reset zoom',
            pin: true,
            testId: 'canvas-zoom-reset',
            onClick: () => {
              userInteractionSeqRef.current += 1;
              cancelPendingFit();
              void reactFlow.zoomTo(1, { duration: 180 });
            },
          },
          {
            id: 'zoom-in',
            label: labels?.zoomIn ?? 'Zoom in',
            icon: <PlusGlyph />,
            iconOnly: true,
            pin: true,
            testId: 'canvas-zoom-in',
            onClick: () => {
              userInteractionSeqRef.current += 1;
              cancelPendingFit();
              void reactFlow.zoomIn({ duration: 150 });
            },
          },
        ],
      },
      {
        id: 'view',
        items: [
          {
            id: 'fit',
            label: labels?.fitToView ?? 'Fit to view',
            icon: <FitGlyph />,
            iconOnly: true,
            priority: 40,
            testId: 'canvas-fit-btn',
            onClick: () => {
              cancelPendingFit();
              void reactFlow.fitView({ padding: 0.14, minZoom: minFitZoom, maxZoom: 1, duration: 220 });
            },
          },
          {
            id: 'auto-layout',
            label: labels?.autoLayout ?? 'Auto-layout',
            icon: <AutoLayoutGlyph />,
            iconOnly: true,
            priority: 30,
            testId: 'canvas-auto-layout-btn',
            onClick: handleAutoLayout,
          },
          {
            id: 'direction',
            label:
              direction === 'TB'
                ? labels?.directionLR ?? 'Horizontal layout'
                : labels?.directionTB ?? 'Vertical layout',
            icon: <DirectionGlyph direction={direction} />,
            iconOnly: true,
            priority: 35,
            testId: 'canvas-direction-btn',
            onClick: handleToggleDirection,
          },
          {
            id: 'minimap',
            label: labels?.minimapToggle ?? 'Toggle minimap',
            icon: <MinimapGlyph />,
            iconOnly: true,
            active: minimapOpen,
            priority: 10,
            testId: 'canvas-minimap-btn',
            onClick: () => setMinimapOpen((prev) => !prev),
          },
        ],
      },
    ];
    if (toolbarExtra && toolbarExtra.length > 0) {
      base.push(...toolbarExtra);
    }
    return base;
  }, [
    cancelPendingFit,
    direction,
    handleAutoLayout,
    handleToggleDirection,
    labels,
    minFitZoom,
    minimapOpen,
    reactFlow,
    toolbarExtra,
    zoom,
  ]);

  const handleConnect = React.useCallback(
    (connection: Connection) => {
      if (connection.source && connection.target && connection.source !== connection.target) {
        onConnect?.(connection);
      }
    },
    [onConnect],
  );

  const handleMoveStart = React.useCallback(
    (event: MouseEvent | TouchEvent | WheelEvent | null) => {
      if (event) {
        userInteractionSeqRef.current += 1;
        cancelPendingFit();
      }
    },
    [cancelPendingFit],
  );

  const handleCanvasKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') {
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (!target) {
        return;
      }
      const nodeEl = target.closest<HTMLElement>('.react-flow__node');
      if (!nodeEl || target !== nodeEl) {
        return;
      }
      const nodeId = nodeEl.dataset.id;
      if (!nodeId || (!onNodeActivate && !onNodeClick)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (onNodeActivate) {
        onNodeActivate(nodeId, event);
      } else {
        nodeEl.click();
      }
    },
    [onNodeActivate, onNodeClick],
  );

  return (
    <div
      className={clsx(styles.root, className)}
      data-testid={testId}
      data-direction={direction}
      data-zoom={Number(zoom.toFixed(3))}
      aria-label={labels?.ariaLabel}
      onKeyDown={handleCanvasKeyDown}
    >
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        edgeTypes={mergedEdgeTypes}
        onNodesChange={handleNodesChange}
        onNodeDragStart={handleNodeDragStart}
        onNodeDrag={handleNodeDrag}
        onNodeDragStop={handleNodeDragStop}
        onMoveStart={handleMoveStart}
        onConnect={handleConnect}
        onNodeClick={(event, node) => onNodeClick?.(node.id, event)}
        onNodeMouseEnter={(_event, node) => {
          setInternalHoveredNodeId(node.id);
          onNodeHover?.(node.id);
        }}
        onNodeMouseLeave={() => {
          setInternalHoveredNodeId(null);
          onNodeHover?.(null);
        }}
        onPaneClick={() => {
          setHoveredEdgeId(null);
          onPaneClick?.();
        }}
        nodesConnectable={connectable}
        nodesDraggable={draggable}
        nodeDragThreshold={8}
        connectionRadius={36}
        isValidConnection={(conn) => Boolean(conn.source && conn.target && conn.source !== conn.target)}
        connectionLineType={ConnectionLineType.SmoothStep}
        colorMode={resolvedColorMode}
        minZoom={0.25}
        maxZoom={1.85}
        fitView
        fitViewOptions={{ padding: 0.14, minZoom: minFitZoom, maxZoom: 1 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={24}
          size={1}
          color="color-mix(in srgb, var(--text-tertiary, #71717a) 18%, transparent)"
        />
        {minimapOpen && (
          <MiniMap
            pannable
            zoomable
            ariaLabel={labels?.minimapToggle ?? 'Minimap'}
          />
        )}
      </ReactFlow>

      {isLayouting && <div className={styles.layoutBadge}>ELK…</div>}

      {children}

      {showToolbar && (
        <div className={styles.toolbarWrap} data-canvas-ui="true" data-testid="canvas-controls-bar">
          <UIActionBar
            groups={toolbarGroups}
            size="sm"
            appearance="surface"
            align="start"
            className={styles.toolbarBar}
          />
        </div>
      )}
    </div>
  );
}

export function UIGraphCanvas<
  TNodeData extends Record<string, unknown> = Record<string, unknown>,
  TEdgeData extends Record<string, unknown> = Record<string, unknown>,
>(props: UIGraphCanvasProps<TNodeData, TEdgeData>) {
  return (
    <ReactFlowProvider>
      <UIGraphCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
