/** @vitest-environment jsdom */
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { UIGraphEdgeInput, UIGraphLayoutResult, UIGraphNodeInput } from './types';

const fitViewMock = vi.fn(() => Promise.resolve(true));
const zoomInMock = vi.fn(() => Promise.resolve(true));
const zoomOutMock = vi.fn(() => Promise.resolve(true));
const zoomToMock = vi.fn(() => Promise.resolve(true));
const updateNodeInternalsMock = vi.fn();

const elkLayoutMock = vi.fn<
  (
    nodes: readonly UIGraphNodeInput[],
    edges: readonly UIGraphEdgeInput[],
    options: { direction: string; nodeGap?: number; layerGap?: number; edgeGap?: number },
  ) => Promise<UIGraphLayoutResult>
>();

let capturedReactFlowProps: Record<string, unknown> = {};

vi.mock('./layout-elk', async () => {
  const actual = await vi.importActual<typeof import('./layout-elk')>('./layout-elk');
  return {
    ...actual,
    computeElkGraphLayout: (
      nodes: readonly UIGraphNodeInput[],
      edges: readonly UIGraphEdgeInput[],
      options: { direction: string; nodeGap?: number; layerGap?: number; edgeGap?: number },
    ) => elkLayoutMock(nodes, edges, options),
  };
});

vi.mock('@xyflow/react', () => {
  const reactFlowComponent = (props: Record<string, unknown>) => {
    capturedReactFlowProps = props;
    const nodes = (props.nodes as Array<{ id: string; position: { x: number; y: number } }>) ?? [];
    const onNodeClick = props.onNodeClick as
      | ((event: React.MouseEvent, node: { id: string; position: { x: number; y: number } }) => void)
      | undefined;

    return (
      <div data-testid="mock-react-flow">
        {nodes.map((node) => (
          <div
            key={node.id}
            className="react-flow__node"
            data-id={node.id}
            data-x={String(node.position.x)}
            data-y={String(node.position.y)}
            tabIndex={0}
            onClick={(event) => onNodeClick?.(event, node)}
          >
            <button type="button" data-testid={`inner-btn-${node.id}`}>
              inner
            </button>
          </div>
        ))}
        {props.children as React.ReactNode}
      </div>
    );
  };

  return {
    Background: () => null,
    BackgroundVariant: { Dots: 'dots' },
    ConnectionLineType: { SmoothStep: 'smoothstep' },
    MiniMap: () => null,
    ReactFlow: reactFlowComponent,
    ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    useNodesState: <T extends { id: string; position?: { x: number; y: number } }>(initial: T[]) => {
      const [nodes, setNodes] = React.useState<T[]>(initial);
      const onNodesChange = React.useCallback(
        (changes: Array<{ type: string; id?: string; position?: { x: number; y: number } }>) => {
          setNodes((prev) =>
            prev.map((node) => {
              const posChange = changes.find(
                (change) => change.type === 'position' && change.id === node.id && change.position,
              );
              return posChange?.position ? { ...node, position: posChange.position } : node;
            }),
          );
        },
        [],
      );
      return [nodes, setNodes, onNodesChange] as const;
    },
    useReactFlow: () => ({
      fitView: fitViewMock,
      zoomIn: zoomInMock,
      zoomOut: zoomOutMock,
      zoomTo: zoomToMock,
    }),
    useUpdateNodeInternals: () => updateNodeInternalsMock,
    useViewport: () => ({ x: 0, y: 0, zoom: 1 }),
  };
});

import { UIGraphCanvas } from './UIGraphCanvas';

const sampleNodes: UIGraphNodeInput[] = [
  { id: 'a', width: 200, height: 60, data: { label: 'A' } },
  { id: 'b', width: 200, height: 60, data: { label: 'B' } },
];

const sampleEdges: UIGraphEdgeInput[] = [{ id: 'e1', source: 'a', target: 'b' }];

describe('UIGraphCanvas', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fitViewMock.mockClear();
    zoomInMock.mockClear();
    zoomOutMock.mockClear();
    zoomToMock.mockClear();
    updateNodeInternalsMock.mockClear();
    capturedReactFlowProps = {};
    elkLayoutMock.mockReset();
    elkLayoutMock.mockResolvedValue({
      positions: { a: { x: 0, y: 0 }, b: { x: 0, y: 120 } },
      edgeRoutes: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('recomputes ELK layout when nodeGap, layerGap, or edgeGap changes', async () => {
    const { rerender } = render(
      <UIGraphCanvas
        nodes={sampleNodes}
        edges={sampleEdges}
        layoutOptions={{ nodeGap: 40, layerGap: 80, edgeGap: 16 }}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(elkLayoutMock).toHaveBeenCalledTimes(1);

    rerender(
      <UIGraphCanvas
        nodes={sampleNodes}
        edges={sampleEdges}
        layoutOptions={{ nodeGap: 72, layerGap: 80, edgeGap: 16 }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(elkLayoutMock).toHaveBeenCalledTimes(2);
    expect(elkLayoutMock).toHaveBeenLastCalledWith(
      sampleNodes,
      sampleEdges,
      expect.objectContaining({ nodeGap: 72, layerGap: 80, edgeGap: 16 }),
    );

    rerender(
      <UIGraphCanvas
        nodes={sampleNodes}
        edges={sampleEdges}
        layoutOptions={{ nodeGap: 72, layerGap: 110, edgeGap: 16 }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(elkLayoutMock).toHaveBeenCalledTimes(3);

    rerender(
      <UIGraphCanvas
        nodes={sampleNodes}
        edges={sampleEdges}
        layoutOptions={{ nodeGap: 72, layerGap: 110, edgeGap: 28 }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(elkLayoutMock).toHaveBeenCalledTimes(4);
  });

  it('cancels debounced fitView on fitKey change after manual pan/zoom gesture', async () => {
    const { rerender } = render(
      <UIGraphCanvas nodes={sampleNodes} edges={sampleEdges} fitKey="wf:1:0" />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fitViewMock.mockClear();

    // Change fitKey -> schedules debounced fitView (180ms)
    rerender(<UIGraphCanvas nodes={sampleNodes} edges={sampleEdges} fitKey="wf:1:1" />);

    // User manually pans/zooms before timer fires (truthy event)
    const onMoveStart = capturedReactFlowProps.onMoveStart as (event: MouseEvent | null) => void;
    act(() => {
      onMoveStart(new MouseEvent('mousedown'));
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(fitViewMock).not.toHaveBeenCalled();

    // Subsequent fitKey change without manual gesture DOES fitView
    rerender(<UIGraphCanvas nodes={sampleNodes} edges={sampleEdges} fitKey="wf:1:2" />);
    // Programmatic move (null event) must NOT cancel scheduled fitView
    act(() => {
      onMoveStart(null);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(fitViewMock).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite nodes dragged while ELK layout is pending', async () => {
    let resolveElk!: (value: UIGraphLayoutResult) => void;
    elkLayoutMock.mockImplementationOnce(
      () =>
        new Promise<UIGraphLayoutResult>((resolve) => {
          resolveElk = resolve;
        }),
    );

    const { container } = render(<UIGraphCanvas nodes={sampleNodes} edges={sampleEdges} />);

    // Drag node "a" while ELK is still pending
    const onNodeDragStart = capturedReactFlowProps.onNodeDragStart as (
      event: MouseEvent,
      node: { id: string; position: { x: number; y: number } },
    ) => void;
    const onNodeDrag = capturedReactFlowProps.onNodeDrag as (
      event: MouseEvent,
      node: { id: string; position: { x: number; y: number } },
    ) => void;

    const onNodesChange = capturedReactFlowProps.onNodesChange as (changes: unknown[]) => void;
    expect(onNodesChange).toBeTypeOf('function');

    act(() => {
      onNodeDragStart(new MouseEvent('mousedown'), { id: 'a', position: { x: 0, y: 0 } });
      onNodeDrag(new MouseEvent('mousemove'), { id: 'a', position: { x: 250, y: 180 } });
      onNodesChange([
        { type: 'position', id: 'a', position: { x: 250, y: 180 }, dragging: true },
      ]);
    });

    await act(async () => {
      resolveElk({
        positions: { a: { x: 10, y: 20 }, b: { x: 30, y: 140 } },
        edgeRoutes: {},
      });
      await Promise.resolve();
    });

    const nodeA = container.querySelector('.react-flow__node[data-id="a"]');
    const nodeB = container.querySelector('.react-flow__node[data-id="b"]');
    expect(nodeA?.getAttribute('data-x')).toBe('250');
    expect(nodeA?.getAttribute('data-y')).toBe('180');
    expect(nodeB?.getAttribute('data-x')).toBe('30');
    expect(nodeB?.getAttribute('data-y')).toBe('140');
    // Auto-fit is also suppressed because user dragged during pending layout
    expect(fitViewMock).not.toHaveBeenCalled();
  });

  it('forwards optional sourceHandle and targetHandle verbatim onto ReactFlow edges', () => {
    const edgesWithHandles: UIGraphEdgeInput[] = [
      {
        id: 'e-handles',
        source: 'a',
        target: 'b',
        sourceHandle: 'branch-true',
        targetHandle: 'in-top',
      },
    ];

    render(<UIGraphCanvas nodes={sampleNodes} edges={edgesWithHandles} />);

    const rfEdges = capturedReactFlowProps.edges as Array<{
      id: string;
      sourceHandle?: string;
      targetHandle?: string;
    }>;
    expect(rfEdges).toHaveLength(1);
    expect(rfEdges[0]?.id).toBe('e-handles');
    expect(rfEdges[0]?.sourceHandle).toBe('branch-true');
    expect(rfEdges[0]?.targetHandle).toBe('in-top');
  });

  it('activates focused nodes on Enter and Space without hijacking inner interactive elements', () => {
    const onNodeClick = vi.fn();
    const { container } = render(
      <UIGraphCanvas nodes={sampleNodes} edges={sampleEdges} onNodeClick={onNodeClick} />,
    );

    const nodeA = container.querySelector('.react-flow__node[data-id="a"]') as HTMLElement;
    const innerBtn = screen.getByTestId('inner-btn-a');

    // Inner button should NOT trigger node activation
    fireEvent.keyDown(innerBtn, { key: 'Enter' });
    fireEvent.keyDown(innerBtn, { key: ' ' });
    expect(onNodeClick).not.toHaveBeenCalled();

    // Focused node wrapper triggers onNodeClick on Enter and Space
    fireEvent.keyDown(nodeA, { key: 'Enter' });
    expect(onNodeClick).toHaveBeenCalledTimes(1);
    expect(onNodeClick.mock.calls[0]?.[0]).toBe('a');

    fireEvent.keyDown(nodeA, { key: ' ' });
    expect(onNodeClick).toHaveBeenCalledTimes(2);
    expect(onNodeClick.mock.calls[1]?.[0]).toBe('a');
  });

  it('prefers onNodeActivate over onNodeClick for keyboard activation when provided', () => {
    const onNodeClick = vi.fn();
    const onNodeActivate = vi.fn();
    const { container } = render(
      <UIGraphCanvas
        nodes={sampleNodes}
        edges={sampleEdges}
        onNodeClick={onNodeClick}
        onNodeActivate={onNodeActivate}
      />,
    );

    const nodeB = container.querySelector('.react-flow__node[data-id="b"]') as HTMLElement;
    fireEvent.keyDown(nodeB, { key: 'Enter' });

    expect(onNodeActivate).toHaveBeenCalledTimes(1);
    expect(onNodeActivate.mock.calls[0]?.[0]).toBe('b');
    expect(onNodeClick).not.toHaveBeenCalled();
  });
});
