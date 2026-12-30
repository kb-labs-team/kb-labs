import type {
  ArchitectureCycleEntry,
  ArchitectureViolationItem,
  ArchitectureZoneNode,
  QualityPolicy,
  StandardViolationItem,
  ZoneOutboundEdge,
} from '../contracts/index.js';
import { toPosixPath } from '../utils/index.js';
import type { ScannedWorkspaceFile } from './scanner.js';

export interface DevkitBoundaryRules {
  allowedDeps?: string[];
  forbiddenDeps?: string[];
  allowedImports?: string[];
  forbiddenImports?: string[];
  isolatePeers?: boolean;
}

export interface DevkitDepsPackage {
  name: string;
  dir?: string;
  relPath?: string;
  category?: string;
  preset?: string;
  language?: string;
  layer?: number;
  internalDeps?: string[];
  boundaryRules?: DevkitBoundaryRules;
}

export interface DevkitDepsEdge {
  from: string;
  to: string;
  allowed?: boolean;
  violation?: boolean;
  message?: string;
  file?: string;
}

export interface DevkitCategoryRecordMeta {
  layer?: number;
  label?: string;
  allowedDeps?: string[];
  forbiddenDeps?: string[];
  isolatePeers?: boolean;
}

export type DevkitCategoriesMeta = string[] | Record<string, DevkitCategoryRecordMeta>;

export interface DevkitDepsPayload {
  ok?: boolean;
  workspaceRoot?: string;
  categories?: DevkitCategoriesMeta;
  packages?: DevkitDepsPackage[];
  edges?: DevkitDepsEdge[];
  circles?: Record<string, Array<{ check?: string; message?: string }>> | string[][];
}

function normalizeCategories(categories: DevkitCategoriesMeta | undefined): {
  orderedIds: string[];
  metaById: Map<string, DevkitCategoryRecordMeta>;
} {
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const metaById = new Map<string, DevkitCategoryRecordMeta>();

  if (Array.isArray(categories)) {
    for (const raw of categories) {
      if (typeof raw === 'string' && raw.trim() && !seen.has(raw.trim())) {
        const id = raw.trim();
        seen.add(id);
        orderedIds.push(id);
      }
    }
  } else if (categories && typeof categories === 'object') {
    for (const [key, val] of Object.entries(categories)) {
      if (key.trim() && !seen.has(key.trim())) {
        const id = key.trim();
        seen.add(id);
        orderedIds.push(id);
        if (val && typeof val === 'object') {
          metaById.set(id, val);
        }
      }
    }
  }

  return { orderedIds, metaById };
}

function computeCategoryLayers(
  categoryIds: string[],
  metaById: Map<string, DevkitCategoryRecordMeta>,
  outboundCounts: Map<string, Map<string, number>>,
): Map<string, number> {
  const layers = new Map<string, number>();
  const visiting = new Set<string>();

  const dfsDepth = (catId: string): number => {
    const explicit = metaById.get(catId)?.layer;
    if (typeof explicit === 'number' && Number.isFinite(explicit)) {
      layers.set(catId, explicit);
      return explicit;
    }
    const cached = layers.get(catId);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(catId)) {
      return 0;
    }
    visiting.add(catId);
    const targets = outboundCounts.get(catId);
    let maxTargetDepth = -1;
    if (targets) {
      for (const targetCat of targets.keys()) {
        if (targetCat !== catId && !visiting.has(targetCat)) {
          const d = dfsDepth(targetCat);
          if (d > maxTargetDepth) {
            maxTargetDepth = d;
          }
        }
      }
    }
    visiting.delete(catId);
    const depth = maxTargetDepth + 1;
    layers.set(catId, depth);
    return depth;
  };

  for (const catId of categoryIds) {
    dfsDepth(catId);
  }

  return layers;
}

function extractCyclesFromDevkit(
  circles: DevkitDepsPayload['circles'],
  packages: DevkitDepsPackage[],
): ArchitectureCycleEntry[] {
  if (!circles) {
    return [];
  }
  const cycles: ArchitectureCycleEntry[] = [];
  const seenKeys = new Set<string>();

  if (Array.isArray(circles)) {
    for (const cyc of circles) {
      if (Array.isArray(cyc) && cyc.length > 0) {
        const key = [...cyc].sort().join('|');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push({ packages: cyc, status: 'breached' });
        }
      }
    }
    return cycles;
  }

  if (typeof circles === 'object') {
    const dirToName = new Map<string, string>();
    for (const pkg of packages) {
      if (pkg.dir) {
        dirToName.set(toPosixPath(pkg.dir), pkg.name);
      }
      if (pkg.relPath) {
        dirToName.set(toPosixPath(pkg.relPath), pkg.name);
      }
      dirToName.set(pkg.name, pkg.name);
    }

    const mappedPkgNames = new Set<string>();
    for (const [rawKey, issues] of Object.entries(circles)) {
      let parsedChain = false;
      if (Array.isArray(issues)) {
        for (const issue of issues) {
          const msg = issue?.message ?? '';
          const arrowMatch = msg.match(/:\s*([^\n]+->[^\n]+)/);
          if (arrowMatch?.[1]) {
            const chain = arrowMatch[1]
              .split('->')
              .map((s) => s.trim())
              .filter(Boolean);
            const dedupedChain =
              chain.length > 1 && chain[0] === chain[chain.length - 1]
                ? chain.slice(0, -1)
                : chain;
            if (dedupedChain.length >= 2) {
              parsedChain = true;
              const canonical = [...dedupedChain].sort().join('|');
              if (!seenKeys.has(canonical)) {
                seenKeys.add(canonical);
                cycles.push({ packages: dedupedChain, status: 'breached' });
              }
            }
          }
        }
      }
      if (!parsedChain) {
        const cleanKey = toPosixPath(rawKey);
        mappedPkgNames.add(dirToName.get(cleanKey) ?? rawKey);
      }
    }

    if (mappedPkgNames.size > 0 && cycles.length === 0) {
      cycles.push({ packages: [...mappedPkgNames].sort(), status: 'breached' });
    }
  }

  return cycles;
}

export function buildArchitectureFromDevkitGraph(
  depsGraph: DevkitDepsPayload,
  files: ScannedWorkspaceFile[],
  policy: QualityPolicy,
  devkitDepsViolations: StandardViolationItem[] = [],
): {
  zones: ArchitectureZoneNode[];
  breaches: ArchitectureViolationItem[];
  cycles: ArchitectureCycleEntry[];
} | null {
  if (!depsGraph.packages || depsGraph.packages.length === 0) {
    return null;
  }

  const { orderedIds, metaById } = normalizeCategories(depsGraph.categories);
  const pkgByName = new Map<string, DevkitDepsPackage>();
  const pkgToCategory = new Map<string, string>();
  const categoryPackages = new Map<string, DevkitDepsPackage[]>();
  const categoryProdLines = new Map<string, number>();
  const categoryTestLines = new Map<string, number>();

  for (const pkg of depsGraph.packages) {
    const cat = pkg.category || 'packages';
    pkgByName.set(pkg.name, pkg);
    pkgToCategory.set(pkg.name, cat);
    const list = categoryPackages.get(cat) ?? [];
    list.push(pkg);
    categoryPackages.set(cat, list);
  }

  for (const file of files) {
    const cat = (file.packageName ? pkgToCategory.get(file.packageName) : undefined) ?? file.zoneId;
    if (file.role === 'prod') {
      categoryProdLines.set(cat, (categoryProdLines.get(cat) ?? 0) + file.codeLines);
    } else if (file.role === 'test') {
      categoryTestLines.set(cat, (categoryTestLines.get(cat) ?? 0) + file.codeLines);
    }
  }

  const outboundCounts = new Map<string, Map<string, number>>();
  const outboundBreaches = new Map<string, Map<string, number>>();
  const outboundCeilings = new Map<string, Map<string, number>>();
  const breaches: ArchitectureViolationItem[] = [];
  const seenBreachIds = new Set<string>();

  const recordEdgeViolation = (fromCat: string, toCat: string, status: 'breached' | 'under-ceiling'): void => {
    if (fromCat === toCat || toCat === 'node-runtime') {
      return;
    }
    if (!outboundCounts.has(fromCat)) {
      outboundCounts.set(fromCat, new Map());
    }
    const countMap = outboundCounts.get(fromCat)!;
    if (!countMap.has(toCat)) {
      countMap.set(toCat, 1);
    }
    const targetMap = status === 'under-ceiling' ? outboundCeilings : outboundBreaches;
    if (!targetMap.has(fromCat)) {
      targetMap.set(fromCat, new Map());
    }
    const bmap = targetMap.get(fromCat)!;
    bmap.set(toCat, (bmap.get(toCat) ?? 0) + 1);
  };

  for (const edge of depsGraph.edges ?? []) {
    const fromCat = pkgToCategory.get(edge.from) ?? 'unknown';
    const toCat = pkgToCategory.get(edge.to) ?? 'unknown';
    if (fromCat !== toCat) {
      if (!outboundCounts.has(fromCat)) {
        outboundCounts.set(fromCat, new Map());
      }
      const map = outboundCounts.get(fromCat)!;
      map.set(toCat, (map.get(toCat) ?? 0) + 1);
    }
    if (edge.violation || edge.allowed === false) {
      const filePath = edge.file ? toPosixPath(edge.file) : edge.from;
      const ratchet = policy.ratchets['devkit:deps'] ?? policy.ratchets['arch:zone-boundaries'];
      const under = Boolean(ratchet && (ratchet.entries[filePath] ?? ratchet.entries[edge.from] ?? 0) > 0);
      const status: 'breached' | 'under-ceiling' = under ? 'under-ceiling' : 'breached';
      recordEdgeViolation(fromCat, toCat, status);
      const breachId = `devkit-edge:${edge.from}:${edge.to}:${filePath}`;
      seenBreachIds.add(breachId);
      breaches.push({
        id: breachId,
        kind: fromCat === toCat ? 'sibling-isolation' : 'zone-boundary',
        standardId: 'devkit:deps',
        fromZoneId: fromCat,
        fromZoneLabel: metaById.get(fromCat)?.label ?? fromCat,
        toZoneId: toCat,
        toZoneLabel: metaById.get(toCat)?.label ?? toCat,
        fromPackage: edge.from,
        toPackage: edge.to,
        file: filePath,
        specifier: edge.to,
        status,
        message: edge.message ?? `${edge.from} (${fromCat}) may not depend on ${edge.to} (${toCat}).`,
        hint: 'Invert the dependency through shared contracts or update category boundary rules.',
      });
    }
  }

  for (const v of devkitDepsViolations) {
    const fromPkgName = v.workspace ?? (pkgByName.has(v.path) ? v.path : undefined);
    const fromPkg = fromPkgName ? pkgByName.get(fromPkgName) : undefined;
    const fromCat = fromPkg?.category ?? 'packages';
    const quotedMatch = v.message.match(/"([^"]+)"/);
    const specifier = v.dependency ?? quotedMatch?.[1] ?? fromPkgName ?? v.path;
    const targetPkg = pkgByName.get(specifier);

    let kind: ArchitectureViolationItem['kind'] = 'zone-boundary';
    let toCat = targetPkg?.category ?? 'external';
    if (specifier.startsWith('node:') || /node:/i.test(v.message)) {
      kind = 'runtime-boundary';
      toCat = 'node-runtime';
    } else if (/isolate_peers|peer dependency/i.test(v.message) || (targetPkg && toCat === fromCat)) {
      kind = 'sibling-isolation';
      toCat = fromCat;
    }

    const breachId = `devkit-check:${v.key}`;
    if (seenBreachIds.has(breachId)) {
      continue;
    }
    seenBreachIds.add(breachId);
    const vStatus: 'breached' | 'under-ceiling' = v.underCeiling ? 'under-ceiling' : 'breached';
    recordEdgeViolation(fromCat, toCat, vStatus);

    breaches.push({
      id: breachId,
      kind,
      standardId: 'devkit:deps',
      fromZoneId: fromCat,
      fromZoneLabel: metaById.get(fromCat)?.label ?? fromCat,
      toZoneId: toCat,
      toZoneLabel: metaById.get(toCat)?.label ?? toCat,
      ...(fromPkgName ? { fromPackage: fromPkgName } : {}),
      ...(targetPkg ? { toPackage: targetPkg.name } : {}),
      file: v.path,
      ...(v.line !== undefined ? { line: v.line } : {}),
      specifier,
      status: vStatus,
      message: v.message,
      hint: v.hint ?? 'Update package dependencies to respect devkit.yaml boundary rules.',
    });
  }

  const allCategoryIds: string[] = [...orderedIds];
  const seenCat = new Set<string>(orderedIds);
  for (const cat of categoryPackages.keys()) {
    if (!seenCat.has(cat)) {
      seenCat.add(cat);
      allCategoryIds.push(cat);
    }
  }

  const computedLayers = computeCategoryLayers(allCategoryIds, metaById, outboundCounts);
  const cycles = extractCyclesFromDevkit(depsGraph.circles, depsGraph.packages);

  const zones: ArchitectureZoneNode[] = allCategoryIds
    .map((catId, idx) => {
      const catMeta = metaById.get(catId);
      const pkgsInCat = categoryPackages.get(catId) ?? [];
      const pkgNames = pkgsInCat.map((p) => p.name).sort();

      const allowedSet = new Set<string>(catMeta?.allowedDeps ?? []);
      const forbiddenSet = new Set<string>(catMeta?.forbiddenDeps ?? []);
      let isolateSiblings = Boolean(catMeta?.isolatePeers);
      let forbidNodeBuiltins = false;

      for (const pkg of pkgsInCat) {
        const rules = pkg.boundaryRules;
        if (!rules) {
          continue;
        }
        if (rules.isolatePeers) {
          isolateSiblings = true;
        }
        for (const dep of rules.allowedDeps ?? []) {
          allowedSet.add(dep);
        }
        for (const dep of rules.forbiddenDeps ?? []) {
          forbiddenSet.add(dep);
        }
        for (const imp of rules.forbiddenImports ?? []) {
          if (imp === 'node:*' || imp.startsWith('node:')) {
            forbidNodeBuiltins = true;
          } else {
            forbiddenSet.add(imp);
          }
        }
      }

      const edgeMap = outboundCounts.get(catId) ?? new Map<string, number>();
      const breachMap = outboundBreaches.get(catId) ?? new Map<string, number>();
      const ceilingMap = outboundCeilings.get(catId) ?? new Map<string, number>();

      const outboundEdges: ZoneOutboundEdge[] = [...edgeMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([targetId, count]) => {
          const vCount = breachMap.get(targetId) ?? 0;
          const cCount = ceilingMap.get(targetId) ?? 0;
          return {
            targetZoneId: targetId,
            targetLabel: metaById.get(targetId)?.label ?? targetId,
            importCount: count,
            legality: vCount > 0 ? 'breached' : cCount > 0 ? 'under-ceiling' : 'allowed',
            violationCount: vCount,
            ceilingCount: cCount,
          };
        });

      return {
        id: catId,
        label: catMeta?.label ?? catId,
        layer: computedLayers.get(catId) ?? idx,
        packageCount: pkgNames.length,
        packages: pkgNames,
        prodLines: categoryProdLines.get(catId) ?? 0,
        testLines: categoryTestLines.get(catId) ?? 0,
        isolateSiblings,
        forbidNodeBuiltins,
        allowedTargets: [...allowedSet].sort(),
        forbiddenTargets: [...forbiddenSet].sort(),
        outboundEdges,
        siblingBreachCount: breaches.filter(
          (b) => b.fromZoneId === catId && b.kind === 'sibling-isolation' && b.status === 'breached',
        ).length,
        siblingCeilingCount: breaches.filter(
          (b) => b.fromZoneId === catId && b.kind === 'sibling-isolation' && b.status === 'under-ceiling',
        ).length,
      };
    })
    .sort((a, b) => a.layer - b.layer || a.id.localeCompare(b.id));

  return { zones, breaches, cycles };
}
