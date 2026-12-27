import { describe, expect, it } from 'vitest';
import {
  alignOrthogonalEndpoints,
  buildRoundedOrthogonalPath,
  computeElkGraphLayout,
  computeFallbackGraphLayout,
  getLongestSegmentMidpoint,
  resolveNodeOverlap,
} from './layout-elk';
import type { UIGraphEdgeInput, UIGraphNodeInput } from './types';

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return !(
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  );
}

function segmentIntersectsBoxInterior(
  a: { x: number; y: number },
  b: { x: number; y: number },
  box: { x: number; y: number; width: number; height: number },
  inset = 2,
): boolean {
  const minX = box.x + inset;
  const maxX = box.x + box.width - inset;
  const minY = box.y + inset;
  const maxY = box.y + box.height - inset;
  if (Math.abs(a.x - b.x) < 1) {
    // Vertical segment
    const x = a.x;
    if (x <= minX || x >= maxX) {
      return false;
    }
    const segMinY = Math.min(a.y, b.y);
    const segMaxY = Math.max(a.y, b.y);
    return segMaxY > minY && segMinY < maxY;
  }
  if (Math.abs(a.y - b.y) < 1) {
    // Horizontal segment
    const y = a.y;
    if (y <= minY || y >= maxY) {
      return false;
    }
    const segMinX = Math.min(a.x, b.x);
    const segMaxX = Math.max(a.x, b.x);
    return segMaxX > minX && segMinX < maxX;
  }
  return true;
}

describe('UIGraphCanvas ELK layout engine', () => {
  const complexNodes: UIGraphNodeInput[] = [
    { id: 'trigger', width: 220, height: 64, layerConstraint: 'FIRST', data: {} },
    { id: 'build', width: 292, height: 150, data: {} },
    { id: 'lint', width: 292, height: 140, data: {} },
    { id: 'unit', width: 292, height: 180, data: {} },
    { id: 'e2e', width: 292, height: 160, data: {} },
    { id: 'sec', width: 292, height: 150, data: {} },
    { id: 'sbom', width: 292, height: 140, data: {} },
    { id: 'gate', width: 292, height: 140, data: {} },
    { id: 'approve', width: 292, height: 140, data: {} },
    { id: 'deploy-eu', width: 292, height: 150, data: {} },
    { id: 'deploy-us', width: 292, height: 150, data: {} },
    { id: 'notify', width: 292, height: 130, data: {} },
  ];

  const complexEdges: UIGraphEdgeInput[] = [
    { id: 'e0', source: 'trigger', target: 'build' },
    { id: 'e1', source: 'build', target: 'lint' },
    { id: 'e2', source: 'build', target: 'unit' },
    { id: 'e3', source: 'build', target: 'e2e' },
    { id: 'e4', source: 'build', target: 'sec' },
    { id: 'e5', source: 'sec', target: 'sbom' },
    { id: 'e6', source: 'lint', target: 'gate' },
    { id: 'e7', source: 'unit', target: 'gate' },
    { id: 'e8', source: 'e2e', target: 'gate' },
    { id: 'e9', source: 'sbom', target: 'gate' },
    { id: 'e10', source: 'build', target: 'approve' }, // skip-level edge
    { id: 'e11', source: 'gate', target: 'approve' },
    { id: 'e12', source: 'approve', target: 'deploy-eu' },
    { id: 'e13', source: 'approve', target: 'deploy-us' },
    { id: 'e14', source: 'deploy-eu', target: 'notify' },
    { id: 'e15', source: 'deploy-us', target: 'notify' },
  ];

  for (const direction of ['TB', 'LR'] as const) {
    it(`computes zero-overlap positions and orthogonal routes for 12-node DAG (${direction})`, async () => {
      const result = await computeElkGraphLayout(complexNodes, complexEdges, { direction });

      for (const n of complexNodes) {
        expect(result.positions[n.id]).toBeDefined();
      }

      for (let i = 0; i < complexNodes.length; i += 1) {
        for (let j = i + 1; j < complexNodes.length; j += 1) {
          const a = complexNodes[i]!;
          const b = complexNodes[j]!;
          const pa = result.positions[a.id]!;
          const pb = result.positions[b.id]!;
          expect(
            boxesOverlap(
              { x: pa.x, y: pa.y, width: a.width, height: a.height },
              { x: pb.x, y: pb.y, width: b.width, height: b.height },
            ),
          ).toBe(false);
        }
      }

      for (const e of complexEdges) {
        const route = result.edgeRoutes[e.id];
        expect(route).toBeDefined();
        expect(route!.length).toBeGreaterThanOrEqual(2);

        // Start & end points match exact centered fixed ports on source/target nodes
        const srcNode = complexNodes.find((n) => n.id === e.source)!;
        const tgtNode = complexNodes.find((n) => n.id === e.target)!;
        const sp = result.positions[srcNode.id]!;
        const tp = result.positions[tgtNode.id]!;
        const expectedStart =
          direction === 'TB'
            ? { x: sp.x + Math.round(srcNode.width / 2), y: sp.y + srcNode.height }
            : { x: sp.x + srcNode.width, y: sp.y + Math.round(srcNode.height / 2) };
        const expectedEnd =
          direction === 'TB'
            ? { x: tp.x + Math.round(tgtNode.width / 2), y: tp.y }
            : { x: tp.x, y: tp.y + Math.round(tgtNode.height / 2) };
        expect(Math.abs(route![0]!.x - expectedStart.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(route![0]!.y - expectedStart.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(route![route!.length - 1]!.x - expectedEnd.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(route![route!.length - 1]!.y - expectedEnd.y)).toBeLessThanOrEqual(1);

        // Every segment must be strictly horizontal or vertical (zero diagonal lines)
        for (let i = 0; i < route!.length - 1; i += 1) {
          const a = route![i]!;
          const b = route![i + 1]!;
          const isAxisAligned = Math.abs(a.x - b.x) < 1 || Math.abs(a.y - b.y) < 1;
          expect(isAxisAligned, `${direction} edge ${e.id} segment ${i} is diagonal`).toBe(true);

          // Zero edge segments may slice through any non-endpoint node interior
          for (const other of complexNodes) {
            if (other.id === e.source || other.id === e.target) {
              continue;
            }
            const op = result.positions[other.id]!;
            const hits = segmentIntersectsBoxInterior(a, b, {
              x: op.x,
              y: op.y,
              width: other.width,
              height: other.height,
            });
            expect(hits, `${direction} edge ${e.id} crosses node ${other.id}`).toBe(false);
          }
        }
      }

      // Trigger is pinned to the first layer.
      if (direction === 'TB') {
        expect(result.positions.trigger!.y).toBeLessThan(result.positions.build!.y);
      } else {
        expect(result.positions.trigger!.x).toBeLessThan(result.positions.build!.x);
      }
    });
  }

  it('produces deterministic fallback positions before ELK resolves', () => {
    const res = computeFallbackGraphLayout(complexNodes, complexEdges, 'TB');
    expect(res.positions.trigger!.y).toBe(0);
    expect(res.positions.build!.y).toBeGreaterThan(res.positions.trigger!.y);
    expect(res.positions.notify!.y).toBeGreaterThan(res.positions['deploy-eu']!.y);
  });

  it('builds rounded orthogonal SVG paths and finds longest segment midpoint', () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 0, y: 100 },
      { x: 200, y: 100 },
      { x: 200, y: 140 },
    ];
    const d = buildRoundedOrthogonalPath(pts, 12);
    expect(d).toContain('M 0 0');
    expect(d).toContain('Q 0 100');
    expect(d).toContain('Q 200 100');
    expect(d).toContain('L 200 140');

    const mid = getLongestSegmentMidpoint(pts);
    expect(mid).toEqual({ x: 100, y: 100 });
  });

  it('aligns offset handle endpoints without introducing diagonal segments', () => {
    const elkPts = [
      { x: 200, y: 100 },
      { x: 200, y: 300 },
    ];
    const aligned = alignOrthogonalEndpoints(
      elkPts,
      { x: 120, y: 100 },
      { x: 180, y: 300 },
      'bottom',
      'top',
    );
    expect(aligned[0]).toEqual({ x: 120, y: 100 });
    expect(aligned[aligned.length - 1]).toEqual({ x: 180, y: 300 });
    for (let i = 0; i < aligned.length - 1; i += 1) {
      const a = aligned[i]!;
      const b = aligned[i + 1]!;
      expect(Math.abs(a.x - b.x) < 1 || Math.abs(a.y - b.y) < 1).toBe(true);
    }
  });

  it('pushes a dragged node out of bounding-box overlap with siblings', () => {
    const positions = {
      a: { x: 100, y: 100 },
      b: { x: 120, y: 110 },
    };
    const sizes = {
      a: { width: 200, height: 120 },
      b: { width: 200, height: 120 },
    };
    const resolved = resolveNodeOverlap('b', positions, sizes, 24);
    expect(
      boxesOverlap(
        { x: positions.a.x, y: positions.a.y, ...sizes.a },
        { x: resolved.x, y: resolved.y, ...sizes.b },
      ),
    ).toBe(false);
  });
});
