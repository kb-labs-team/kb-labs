/**
 * ELK.js layered orthogonal auto-layout engine with deterministic sync fallback.
 *
 * Uses `elkjs/lib/elk.bundled.js` loaded lazily so pages without a graph canvas
 * never pay for the ELK bundle. Computes both zero-overlap node coordinates and
 * orthogonal edge bend-points routed through corridors between cards.
 */

import type {
  UIGraphDirection,
  UIGraphEdgeInput,
  UIGraphLayoutOptions,
  UIGraphLayoutPoint,
  UIGraphLayoutResult,
  UIGraphNodeInput,
} from './types';

interface ElkPoint {
  x: number;
  y: number;
}

interface ElkEdgeSection {
  startPoint: ElkPoint;
  endPoint: ElkPoint;
  bendPoints?: ElkPoint[];
}

interface ElkGraphPort {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  layoutOptions?: Record<string, string>;
}

interface ElkGraphNode {
  id: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  ports?: ElkGraphPort[];
  layoutOptions?: Record<string, string>;
}

interface ElkGraphEdge {
  id: string;
  sources: string[];
  targets: string[];
  sections?: ElkEdgeSection[];
}

interface ElkGraph {
  id: string;
  layoutOptions?: Record<string, string>;
  children?: ElkGraphNode[];
  edges?: ElkGraphEdge[];
}

interface ElkInstance {
  layout: (graph: ElkGraph) => Promise<ElkGraph>;
}

let elkInstancePromise: Promise<ElkInstance> | null = null;

async function getElkInstance(): Promise<ElkInstance> {
  if (!elkInstancePromise) {
    elkInstancePromise = import('elkjs/lib/elk.bundled.js').then((mod) => {
      const ElkCtor = (
        'default' in mod ? mod.default : mod
      ) as unknown as new () => ElkInstance;
      return new ElkCtor();
    });
  }
  return elkInstancePromise;
}

/**
 * Deterministic synchronous layered fallback used for instant first paint and
 * unmocked jsdom renders before async ELK resolves.
 */
export function computeFallbackGraphLayout(
  nodes: readonly UIGraphNodeInput<Record<string, unknown>>[],
  edges: readonly UIGraphEdgeInput<Record<string, unknown>>[],
  direction: UIGraphDirection,
  nodeGap = 56,
  layerGap = 80,
): UIGraphLayoutResult {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, string[]>();
  for (const n of nodes) {
    incoming.set(n.id, []);
  }
  for (const e of edges) {
    if (e.isBackEdge || e.layoutIgnore || e.source === e.target) {
      continue;
    }
    if (nodeMap.has(e.source) && nodeMap.has(e.target)) {
      incoming.get(e.target)!.push(e.source);
    }
  }

  const levels = new Map<string, number>();
  const visiting = new Set<string>();

  const computeLevel = (id: string): number => {
    const cached = levels.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const node = nodeMap.get(id);
    if (node?.layerConstraint === 'FIRST') {
      levels.set(id, 0);
      return 0;
    }
    if (visiting.has(id)) {
      return 0;
    }
    visiting.add(id);
    let maxParent = -1;
    for (const parentId of incoming.get(id) ?? []) {
      maxParent = Math.max(maxParent, computeLevel(parentId));
    }
    visiting.delete(id);
    const level = maxParent + 1;
    levels.set(id, level);
    return level;
  };

  for (const n of nodes) {
    computeLevel(n.id);
  }

  const buckets = new Map<number, UIGraphNodeInput<Record<string, unknown>>[]>();
  for (const n of nodes) {
    const lvl = levels.get(n.id) ?? 0;
    const list = buckets.get(lvl) ?? [];
    list.push(n);
    buckets.set(lvl, list);
  }

  const sortedLevels = [...buckets.keys()].sort((a, b) => a - b);
  const positions: Record<string, UIGraphLayoutPoint> = {};

  let cursorPrimary = 0;
  const maxCross = Math.max(
    0,
    ...sortedLevels.map((lvl) => {
      const bucket = buckets.get(lvl)!;
      const sum = bucket.reduce(
        (acc, n) => acc + (direction === 'TB' ? n.width : n.height),
        0,
      );
      return sum + Math.max(0, bucket.length - 1) * nodeGap;
    }),
  );

  for (const lvl of sortedLevels) {
    const bucket = buckets.get(lvl)!;
    const bucketCross =
      bucket.reduce((acc, n) => acc + (direction === 'TB' ? n.width : n.height), 0) +
      Math.max(0, bucket.length - 1) * nodeGap;
    let cursorCross = Math.round((maxCross - bucketCross) / 2);
    let layerDepth = 0;

    for (const n of bucket) {
      if (direction === 'TB') {
        positions[n.id] = { x: cursorCross, y: cursorPrimary };
        cursorCross += n.width + nodeGap;
        layerDepth = Math.max(layerDepth, n.height);
      } else {
        positions[n.id] = { x: cursorPrimary, y: cursorCross };
        cursorCross += n.height + nodeGap;
        layerDepth = Math.max(layerDepth, n.width);
      }
    }
    cursorPrimary += layerDepth + layerGap;
  }

  return { positions, edgeRoutes: {} };
}

/**
 * Compute crossing-minimized coordinates and orthogonal obstacle-avoiding
 * edge routes using ELK.js layered layout.
 */
export async function computeElkGraphLayout(
  nodes: readonly UIGraphNodeInput<Record<string, unknown>>[],
  edges: readonly UIGraphEdgeInput<Record<string, unknown>>[],
  options: UIGraphLayoutOptions,
): Promise<UIGraphLayoutResult> {
  if (nodes.length === 0) {
    return { positions: {}, edgeRoutes: {} };
  }

  const nodeIds = new Set(nodes.map((n) => n.id));
  const nodeGap = options.nodeGap ?? 56;
  const layerGap = options.layerGap ?? 80;
  const edgeGap = options.edgeGap ?? 18;

  const elkEdges: ElkGraphEdge[] = edges
    .filter(
      (e) =>
        !e.isBackEdge &&
        !e.layoutIgnore &&
        e.source !== e.target &&
        nodeIds.has(e.source) &&
        nodeIds.has(e.target),
    )
    .map((e) => ({
      id: e.id,
      sources: [`${e.source}__out`],
      targets: [`${e.target}__in`],
    }));

  const isHorizontal = options.direction === 'LR';

  const graph: ElkGraph = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': isHorizontal ? 'RIGHT' : 'DOWN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.separateConnectedComponents': 'true',
      'elk.spacing.nodeNode': String(nodeGap),
      'elk.spacing.edgeNode': String(Math.max(22, Math.round(edgeGap * 1.4))),
      'elk.spacing.edgeEdge': String(edgeGap),
      'elk.layered.spacing.nodeNodeBetweenLayers': String(layerGap),
      'elk.layered.spacing.edgeNodeBetweenLayers': String(Math.max(26, Math.round(edgeGap * 1.5))),
      'elk.layered.spacing.edgeEdgeBetweenLayers': String(edgeGap),
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.mergeEdges': 'false',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]',
    },
    children: nodes.map((n) => {
      const w = Math.max(40, Math.round(n.width));
      const h = Math.max(32, Math.round(n.height));
      const inPort: ElkGraphPort = isHorizontal
        ? {
            id: `${n.id}__in`,
            x: 0,
            y: Math.round(h / 2),
            width: 0,
            height: 0,
            layoutOptions: { 'elk.port.side': 'WEST' },
          }
        : {
            id: `${n.id}__in`,
            x: Math.round(w / 2),
            y: 0,
            width: 0,
            height: 0,
            layoutOptions: { 'elk.port.side': 'NORTH' },
          };
      const outPort: ElkGraphPort = isHorizontal
        ? {
            id: `${n.id}__out`,
            x: w,
            y: Math.round(h / 2),
            width: 0,
            height: 0,
            layoutOptions: { 'elk.port.side': 'EAST' },
          }
        : {
            id: `${n.id}__out`,
            x: Math.round(w / 2),
            y: h,
            width: 0,
            height: 0,
            layoutOptions: { 'elk.port.side': 'SOUTH' },
          };
      return {
        id: n.id,
        width: w,
        height: h,
        ports: [inPort, outPort],
        layoutOptions: {
          'elk.portConstraints': 'FIXED_POS',
          ...(n.layerConstraint && n.layerConstraint !== 'NONE'
            ? {
                'elk.layered.layering.layerConstraint': n.layerConstraint,
              }
            : {}),
        },
      };
    }),
    edges: elkEdges,
  };

  const elk = await getElkInstance();
  const result = await elk.layout(graph);

  const positions: Record<string, UIGraphLayoutPoint> = {};
  for (const child of result.children ?? []) {
    positions[child.id] = {
      x: Math.round(child.x ?? 0),
      y: Math.round(child.y ?? 0),
    };
  }

  const edgeRoutes: Record<string, UIGraphLayoutPoint[]> = {};
  for (const edge of result.edges ?? []) {
    const section = edge.sections?.[0];
    if (!section) {
      continue;
    }
    const rawPoints: UIGraphLayoutPoint[] = [
      section.startPoint,
      ...(section.bendPoints ?? []),
      section.endPoint,
    ];
    const simplified = simplifyOrthogonalPoints(rawPoints);
    if (simplified.length >= 2) {
      edgeRoutes[edge.id] = simplified;
    }
  }

  return { positions, edgeRoutes };
}

/**
 * Deduplicate consecutive near-identical points and drop collinear intermediate
 * points along horizontal/vertical runs so corners and midpoints stay crisp.
 */
export function simplifyOrthogonalPoints(
  points: readonly UIGraphLayoutPoint[],
  tolerance = 0.5,
): UIGraphLayoutPoint[] {
  const deduped: UIGraphLayoutPoint[] = [];
  for (const pt of points) {
    const prev = deduped[deduped.length - 1];
    if (
      !prev ||
      Math.abs(prev.x - pt.x) > tolerance ||
      Math.abs(prev.y - pt.y) > tolerance
    ) {
      deduped.push({ x: pt.x, y: pt.y });
    }
  }
  if (deduped.length <= 2) {
    return deduped;
  }
  const result: UIGraphLayoutPoint[] = [deduped[0]!];
  for (let i = 1; i < deduped.length - 1; i += 1) {
    const prev = result[result.length - 1]!;
    const curr = deduped[i]!;
    const next = deduped[i + 1]!;
    const sameX = Math.abs(prev.x - curr.x) <= tolerance && Math.abs(curr.x - next.x) <= tolerance;
    const sameY = Math.abs(prev.y - curr.y) <= tolerance && Math.abs(curr.y - next.y) <= tolerance;
    if (!sameX && !sameY) {
      result.push(curr);
    }
  }
  result.push(deduped[deduped.length - 1]!);
  return result;
}

export type UIGraphPortSide = 'top' | 'right' | 'bottom' | 'left';

/**
 * Align ELK orthogonal route endpoints onto ReactFlow's exact handle coordinates
 * without ever introducing diagonal segments or collapsing obstacle-avoiding corridors.
 */
export function alignOrthogonalEndpoints(
  elkPoints: readonly UIGraphLayoutPoint[],
  source: UIGraphLayoutPoint,
  target: UIGraphLayoutPoint,
  sourceSide: UIGraphPortSide,
  targetSide: UIGraphPortSide,
): UIGraphLayoutPoint[] {
  if (elkPoints.length < 2) {
    return [];
  }

  const pts: UIGraphLayoutPoint[] = elkPoints.map((pt) => ({ x: pt.x, y: pt.y }));

  // Align start endpoint strictly orthogonally
  const p0 = pts[0]!;
  const p1 = pts[1]!;
  const startVertical = sourceSide === 'top' || sourceSide === 'bottom';
  if (startVertical) {
    const firstIsVertical = Math.abs(p0.x - p1.x) < 1;
    if (Math.abs(p0.x - source.x) <= 2 && firstIsVertical) {
      p0.x = source.x;
      p0.y = source.y;
      p1.x = source.x;
    } else if (Math.abs(p0.x - source.x) <= 2 && Math.abs(p0.y - source.y) <= 2) {
      p0.x = source.x;
      p0.y = source.y;
    } else {
      const stubY =
        Math.abs(p0.y - source.y) > 2 ? p0.y : source.y + (sourceSide === 'bottom' ? 1 : -1);
      pts.unshift(
        { x: source.x, y: source.y },
        { x: source.x, y: stubY },
      );
      if (Math.abs(p0.y - stubY) > 0.5) {
        pts[2] = { x: p0.x, y: stubY };
      }
    }
  } else {
    const firstIsHorizontal = Math.abs(p0.y - p1.y) < 1;
    if (Math.abs(p0.y - source.y) <= 2 && firstIsHorizontal) {
      p0.x = source.x;
      p0.y = source.y;
      p1.y = source.y;
    } else if (Math.abs(p0.x - source.x) <= 2 && Math.abs(p0.y - source.y) <= 2) {
      p0.x = source.x;
      p0.y = source.y;
    } else {
      const stubX =
        Math.abs(p0.x - source.x) > 2 ? p0.x : source.x + (sourceSide === 'right' ? 1 : -1);
      pts.unshift(
        { x: source.x, y: source.y },
        { x: stubX, y: source.y },
      );
      if (Math.abs(p0.x - stubX) > 0.5) {
        pts[2] = { x: stubX, y: p0.y };
      }
    }
  }

  // Align end endpoint strictly orthogonally
  const lastIdx = pts.length - 1;
  const pn = pts[lastIdx]!;
  const prev = pts[lastIdx - 1]!;
  const endVertical = targetSide === 'top' || targetSide === 'bottom';
  if (endVertical) {
    const lastIsVertical = Math.abs(pn.x - prev.x) < 1;
    if (Math.abs(pn.x - target.x) <= 2 && lastIsVertical) {
      pn.x = target.x;
      pn.y = target.y;
      prev.x = target.x;
    } else if (Math.abs(pn.x - target.x) <= 2 && Math.abs(pn.y - target.y) <= 2) {
      pn.x = target.x;
      pn.y = target.y;
    } else {
      const stubY =
        Math.abs(pn.y - target.y) > 2 ? pn.y : target.y + (targetSide === 'top' ? -1 : 1);
      if (Math.abs(pn.y - stubY) > 0.5) {
        pts[lastIdx] = { x: pn.x, y: stubY };
      }
      pts.push(
        { x: target.x, y: stubY },
        { x: target.x, y: target.y },
      );
    }
  } else {
    const lastIsHorizontal = Math.abs(pn.y - prev.y) < 1;
    if (Math.abs(pn.y - target.y) <= 2 && lastIsHorizontal) {
      pn.x = target.x;
      pn.y = target.y;
      prev.y = target.y;
    } else if (Math.abs(pn.x - target.x) <= 2 && Math.abs(pn.y - target.y) <= 2) {
      pn.x = target.x;
      pn.y = target.y;
    } else {
      const stubX =
        Math.abs(pn.x - target.x) > 2 ? pn.x : target.x + (targetSide === 'left' ? -1 : 1);
      if (Math.abs(pn.x - stubX) > 0.5) {
        pts[lastIdx] = { x: stubX, y: pn.y };
      }
      pts.push(
        { x: stubX, y: target.y },
        { x: target.x, y: target.y },
      );
    }
  }

  return simplifyOrthogonalPoints(pts);
}

/**
 * Convert an orthogonal polyline into a smooth SVG path with rounded Q-corners.
 */
export function buildRoundedOrthogonalPath(
  points: readonly UIGraphLayoutPoint[],
  radius = 12,
): string {
  if (points.length === 0) {
    return '';
  }
  if (points.length === 1) {
    return `M ${points[0]!.x} ${points[0]!.y}`;
  }
  if (points.length === 2) {
    return `M ${points[0]!.x} ${points[0]!.y} L ${points[1]!.x} ${points[1]!.y}`;
  }

  const commands: string[] = [`M ${points[0]!.x} ${points[0]!.y}`];

  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;

    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const len1 = Math.hypot(dx1, dy1);

    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len2 = Math.hypot(dx2, dy2);

    if (len1 < 0.5 || len2 < 0.5) {
      commands.push(`L ${curr.x} ${curr.y}`);
      continue;
    }

    const r = Math.min(radius, len1 / 2, len2 / 2);
    const startX = curr.x - (dx1 / len1) * r;
    const startY = curr.y - (dy1 / len1) * r;
    const endX = curr.x + (dx2 / len2) * r;
    const endY = curr.y + (dy2 / len2) * r;

    commands.push(`L ${startX} ${startY}`);
    commands.push(`Q ${curr.x} ${curr.y} ${endX} ${endY}`);
  }

  const last = points[points.length - 1]!;
  commands.push(`L ${last.x} ${last.y}`);
  return commands.join(' ');
}

/**
 * Find the midpoint of the longest straight segment for clean label & action pill placement.
 */
export function getLongestSegmentMidpoint(
  points: readonly UIGraphLayoutPoint[],
): UIGraphLayoutPoint {
  if (points.length === 0) {
    return { x: 0, y: 0 };
  }
  if (points.length === 1) {
    return points[0]!;
  }
  let bestLen = -1;
  let bestMid: UIGraphLayoutPoint = points[0]!;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > bestLen) {
      bestLen = len;
      bestMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
  }
  return bestMid;
}

/**
 * Push a manually dragged node out of any bounding-box overlap with sibling nodes
 * along the minimum-penetration axis so cards can never end up stacked on top of each other.
 */
export function resolveNodeOverlap(
  movedId: string,
  positions: Readonly<Record<string, UIGraphLayoutPoint>>,
  sizes: Readonly<Record<string, { width: number; height: number }>>,
  gap = 24,
): UIGraphLayoutPoint {
  const origin = positions[movedId];
  const movedSize = sizes[movedId];
  if (!origin || !movedSize) {
    return origin ?? { x: 0, y: 0 };
  }

  let x = origin.x;
  let y = origin.y;
  const otherIds = Object.keys(positions).filter((id) => id !== movedId && sizes[id]);

  for (let pass = 0; pass < 6; pass += 1) {
    let adjusted = false;
    for (const otherId of otherIds) {
      const otherPos = positions[otherId]!;
      const otherSize = sizes[otherId]!;

      const overlapX =
        Math.min(x + movedSize.width + gap, otherPos.x + otherSize.width) -
        Math.max(x, otherPos.x - gap);
      const overlapY =
        Math.min(y + movedSize.height + gap, otherPos.y + otherSize.height) -
        Math.max(y, otherPos.y - gap);

      if (overlapX > 0 && overlapY > 0) {
        const movedCenterX = x + movedSize.width / 2;
        const otherCenterX = otherPos.x + otherSize.width / 2;
        const movedCenterY = y + movedSize.height / 2;
        const otherCenterY = otherPos.y + otherSize.height / 2;

        if (overlapX <= overlapY) {
          x += movedCenterX >= otherCenterX ? overlapX : -overlapX;
        } else {
          y += movedCenterY >= otherCenterY ? overlapY : -overlapY;
        }
        adjusted = true;
      }
    }
    if (!adjusted) {
      break;
    }
  }

  return { x: Math.round(x), y: Math.round(y) };
}
