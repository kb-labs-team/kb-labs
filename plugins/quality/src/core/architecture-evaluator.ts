import { minimatch } from 'minimatch';
import type {
  ArchitectureCycleEntry,
  ArchitectureViolationItem,
  ArchitectureZoneNode,
  DiffGuardRule,
  QualityDiffDiagnostic,
  QualityPolicy,
  ZoneOutboundEdge,
  ZonePolicyRule,
} from '../contracts/index.js';
import { toPosixPath } from '../utils/index.js';
import {
  isNodeBuiltinSpecifier,
  resolveImportTargetInfo,
  resolveSiblingUnit,
  type DiscoveredPackageInfo,
  type ScannedImportSourceFile,
} from './polyglot-imports.js';

export interface BuiltinArchitectureEvaluation {
  zones: ArchitectureZoneNode[];
  breaches: ArchitectureViolationItem[];
  cycles: ArchitectureCycleEntry[];
}

function matchesTargetRulePattern(
  pattern: string,
  targetZoneId: string | undefined,
  targetPackage: string | undefined,
  specifier: string,
): boolean {
  if (targetZoneId && pattern === targetZoneId) {
    return true;
  }
  if (targetPackage && (pattern === targetPackage || minimatch(targetPackage, pattern))) {
    return true;
  }
  return minimatch(specifier, pattern);
}

export function detectPackageCycles(adjacency: Map<string, Set<string>>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const strongConnect = (node: string) => {
    indices.set(node, index);
    lowlink.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);

    const neighbors = [...(adjacency.get(node) ?? [])].sort();
    for (const next of neighbors) {
      if (!indices.has(next)) {
        strongConnect(next);
        lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(next)!));
      } else if (onStack.has(next)) {
        lowlink.set(node, Math.min(lowlink.get(node)!, indices.get(next)!));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const scc: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === node) {
          break;
        }
      }
      if (scc.length > 1) {
        cycles.push([...scc].sort());
      }
    }
  };

  for (const node of [...adjacency.keys()].sort()) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return cycles.sort((a, b) => a.join('->').localeCompare(b.join('->')));
}

export function evaluateBuiltinArchitecture(
  files: ScannedImportSourceFile[],
  policy: QualityPolicy,
  discoveredPackages: DiscoveredPackageInfo[],
): BuiltinArchitectureEvaluation {
  const packagesByName = new Map<string, DiscoveredPackageInfo>();
  for (const pkg of discoveredPackages) {
    packagesByName.set(pkg.name, pkg);
  }
  const sortedPackagesByDir = [...discoveredPackages].sort((a, b) => b.dir.length - a.dir.length);
  const zonesById = new Map<
    string,
    {
      rule?: ZonePolicyRule;
      id: string;
      label: string;
      layer: number;
      packages: Set<string>;
      prodLines: number;
      testLines: number;
      outboundCounts: Map<string, number>;
      outboundBreaches: Map<string, number>;
      outboundUnderCeiling: Map<string, number>;
      siblingBreachCount: number;
      siblingCeilingCount: number;
    }
  >();

  policy.zones.forEach((z, idx) => {
    zonesById.set(z.id, {
      rule: z,
      id: z.id,
      label: z.label,
      layer: z.layer ?? idx,
      packages: new Set(),
      prodLines: 0,
      testLines: 0,
      outboundCounts: new Map(),
      outboundBreaches: new Map(),
      outboundUnderCeiling: new Map(),
      siblingBreachCount: 0,
      siblingCeilingCount: 0,
    });
  });

  const ensureZone = (id: string, label: string, rule?: ZonePolicyRule) => {
    let entry = zonesById.get(id);
    if (!entry) {
      entry = {
        rule,
        id,
        label,
        layer: rule?.layer ?? zonesById.size,
        packages: new Set(),
        prodLines: 0,
        testLines: 0,
        outboundCounts: new Map(),
        outboundBreaches: new Map(),
        outboundUnderCeiling: new Map(),
        siblingBreachCount: 0,
        siblingCeilingCount: 0,
      };
      zonesById.set(id, entry);
    }
    return entry;
  };

  for (const file of files) {
    if (file.role !== 'prod' && file.role !== 'test') {
      continue;
    }
    const zoneRule = policy.zones.find((z) => z.id === file.zoneId);
    const z = ensureZone(file.zoneId, file.zoneLabel, zoneRule);
    z.prodLines += file.prodLines;
    z.testLines += file.testLines;
    if (file.packageName) {
      z.packages.add(file.packageName);
    }
  }

  const makeScopeAllowance = (standardId: string): Map<string, number> => {
    const ratchet = policy.ratchets[standardId];
    const map = new Map<string, number>();
    if (ratchet && ratchet.granularity === 'scoped') {
      for (const [k, v] of Object.entries(ratchet.entries)) {
        map.set(k, v);
      }
    }
    return map;
  };

  const zoneAllowance = makeScopeAllowance('arch:zone-boundaries');
  const siblingAllowance = makeScopeAllowance('arch:sibling-isolation');
  const runtimeAllowance = makeScopeAllowance('arch:runtime-boundaries');

  const consumeAllowance = (standardId: string, allowanceMap: Map<string, number>, filePath: string): boolean => {
    const ratchet = policy.ratchets[standardId];
    if (!ratchet) {
      return false;
    }
    if (ratchet.granularity === 'scoped') {
      const rem = allowanceMap.get(filePath) ?? 0;
      if (rem > 0) {
        allowanceMap.set(filePath, rem - 1);
        return true;
      }
      return false;
    }
    return false;
  };

  const breaches: ArchitectureViolationItem[] = [];
  const packageGraph = new Map<string, Set<string>>();

  for (const file of files) {
    if (file.role !== 'prod' && file.role !== 'test') {
      continue;
    }
    const fromZone = ensureZone(file.zoneId, file.zoneLabel, policy.zones.find((z) => z.id === file.zoneId));
    const fromRule = fromZone.rule;

    for (const imp of file.imports) {
      if (fromRule?.forbidNodeBuiltins && isNodeBuiltinSpecifier(imp.specifier)) {
        const under = consumeAllowance('arch:runtime-boundaries', runtimeAllowance, file.path);
        breaches.push({
          id: `runtime:${file.path}:${imp.line}:${imp.specifier}`,
          kind: 'runtime-boundary',
          standardId: 'arch:runtime-boundaries',
          fromZoneId: fromZone.id,
          fromZoneLabel: fromZone.label,
          toZoneId: 'node-runtime',
          toZoneLabel: 'Node.js Runtime',
          ...(file.packageName ? { fromPackage: file.packageName } : {}),
          file: file.path,
          line: imp.line,
          specifier: imp.specifier,
          status: under ? 'under-ceiling' : 'breached',
          message: `Zone "${fromZone.label}" forbids Node.js built-in import "${imp.specifier}".`,
          hint: 'Use runtime-agnostic SDK contracts or move Node-specific logic into a backend zone.',
        });
        continue;
      }

      if (
        fromRule?.forbid &&
        fromRule.forbid.some((pat) => matchesTargetRulePattern(pat, undefined, undefined, imp.specifier))
      ) {
        const under = consumeAllowance('arch:zone-boundaries', zoneAllowance, file.path);
        breaches.push({
          id: `forbid:${file.path}:${imp.line}:${imp.specifier}`,
          kind: 'zone-boundary',
          standardId: 'arch:zone-boundaries',
          fromZoneId: fromZone.id,
          fromZoneLabel: fromZone.label,
          toZoneId: 'external',
          toZoneLabel: 'Forbidden Module',
          ...(file.packageName ? { fromPackage: file.packageName } : {}),
          file: file.path,
          line: imp.line,
          specifier: imp.specifier,
          status: under ? 'under-ceiling' : 'breached',
          message: `Zone "${fromZone.label}" explicitly forbids importing "${imp.specifier}".`,
          hint: `Remove the forbidden import "${imp.specifier}" or route through an allowed abstraction.`,
        });
        continue;
      }

      const resolved = resolveImportTargetInfo(file, imp.specifier, policy.zones, packagesByName, sortedPackagesByDir);
      if (file.packageName && resolved.targetPackage && file.packageName !== resolved.targetPackage) {
        if (!packageGraph.has(file.packageName)) {
          packageGraph.set(file.packageName, new Set());
        }
        packageGraph.get(file.packageName)!.add(resolved.targetPackage);
      }

      if (!resolved.targetZoneId) {
        continue;
      }

      const targetZone = ensureZone(
        resolved.targetZoneId,
        resolved.targetZoneLabel ?? resolved.targetZoneId,
        resolved.targetZoneRule,
      );

      if (targetZone.id === fromZone.id) {
        if (fromRule?.isolateSiblings && resolved.targetPath) {
          const fromUnit = resolveSiblingUnit(file.path, fromRule, file.packageName);
          const toUnit = resolveSiblingUnit(resolved.targetPath, fromRule, resolved.targetPackage);
          if (fromUnit !== toUnit) {
            const under = consumeAllowance('arch:sibling-isolation', siblingAllowance, file.path);
            if (under) {
              fromZone.siblingCeilingCount += 1;
            } else {
              fromZone.siblingBreachCount += 1;
            }
            const humanFromUnit = fromUnit.replace(/^(?:pkg|dir):/, '');
            const humanToUnit = toUnit.replace(/^(?:pkg|dir):/, '');
            breaches.push({
              id: `sibling:${file.path}:${imp.line}:${imp.specifier}`,
              kind: 'sibling-isolation',
              standardId: 'arch:sibling-isolation',
              fromZoneId: fromZone.id,
              fromZoneLabel: fromZone.label,
              toZoneId: targetZone.id,
              toZoneLabel: targetZone.label,
              ...(file.packageName ? { fromPackage: file.packageName } : {}),
              ...(resolved.targetPackage ? { toPackage: resolved.targetPackage } : {}),
              file: file.path,
              line: imp.line,
              specifier: imp.specifier,
              status: under ? 'under-ceiling' : 'breached',
              message: `Zone "${fromZone.label}" isolates siblings, but "${humanFromUnit}" imports "${humanToUnit}" via "${imp.specifier}".`,
              hint: 'Extract shared contracts into a lower foundation/shared zone instead of importing sibling modules directly.',
            });
          }
        }
        continue;
      }

      fromZone.outboundCounts.set(targetZone.id, (fromZone.outboundCounts.get(targetZone.id) ?? 0) + 1);

      let illegalReason: string | undefined;
      if (
        fromRule?.forbid &&
        fromRule.forbid.some((pat) =>
          matchesTargetRulePattern(pat, targetZone.id, resolved.targetPackage, imp.specifier),
        )
      ) {
        illegalReason = `Zone "${fromZone.label}" forbids dependencies on zone "${targetZone.label}".`;
      } else if (
        fromRule?.allowOnly !== undefined &&
        !fromRule.allowOnly.some((pat) =>
          matchesTargetRulePattern(pat, targetZone.id, resolved.targetPackage, imp.specifier),
        )
      ) {
        illegalReason =
          fromRule.allowOnly.length === 0
            ? `Foundation zone "${fromZone.label}" allows no cross-zone dependencies, but imported "${targetZone.label}".`
            : `Zone "${fromZone.label}" may only depend on [${fromRule.allowOnly.join(', ')}], not "${targetZone.label}".`;
      }

      if (illegalReason) {
        const under = consumeAllowance('arch:zone-boundaries', zoneAllowance, file.path);
        if (under) {
          fromZone.outboundUnderCeiling.set(targetZone.id, (fromZone.outboundUnderCeiling.get(targetZone.id) ?? 0) + 1);
        } else {
          fromZone.outboundBreaches.set(targetZone.id, (fromZone.outboundBreaches.get(targetZone.id) ?? 0) + 1);
        }
        breaches.push({
          id: `zone:${file.path}:${imp.line}:${imp.specifier}`,
          kind: 'zone-boundary',
          standardId: 'arch:zone-boundaries',
          fromZoneId: fromZone.id,
          fromZoneLabel: fromZone.label,
          toZoneId: targetZone.id,
          toZoneLabel: targetZone.label,
          ...(file.packageName ? { fromPackage: file.packageName } : {}),
          ...(resolved.targetPackage ? { toPackage: resolved.targetPackage } : {}),
          file: file.path,
          line: imp.line,
          specifier: imp.specifier,
          status: under ? 'under-ceiling' : 'breached',
          message: illegalReason,
          hint: `Invert the dependency or move the shared contract into an allowed target zone (${fromRule?.allowOnly?.join(', ') || 'lower layer'}).`,
        });
      }
    }
  }

  const rawCycles = detectPackageCycles(packageGraph);
  const cycleRatchet = policy.ratchets['arch:circular-dependencies'];
  const cycles: ArchitectureCycleEntry[] = rawCycles.map((pkgs) => {
    const cycleKey = pkgs.join(' -> ');
    const under =
      cycleRatchet !== undefined &&
      (cycleRatchet.granularity === 'scoped'
        ? (cycleRatchet.entries[cycleKey] ?? cycleRatchet.entries[pkgs[0]!] ?? 0) > 0
        : cycleRatchet.ceilingTotal >= rawCycles.length);
    return { packages: pkgs, status: under ? 'under-ceiling' : 'breached' };
  });

  const zones: ArchitectureZoneNode[] = [...zonesById.values()]
    .sort((a, b) => a.layer - b.layer || a.id.localeCompare(b.id))
    .map((z) => {
      const packages = [...z.packages].sort();
      const outboundEdges: ZoneOutboundEdge[] = [...z.outboundCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([targetId, importCount]) => {
          const targetNode = zonesById.get(targetId);
          const breachCount = z.outboundBreaches.get(targetId) ?? 0;
          const ceilingCount = z.outboundUnderCeiling.get(targetId) ?? 0;
          const legality: ZoneOutboundEdge['legality'] =
            breachCount > 0 ? 'breached' : ceilingCount > 0 ? 'under-ceiling' : 'allowed';
          return {
            targetZoneId: targetId,
            targetLabel: targetNode?.label ?? targetId,
            importCount,
            legality,
            violationCount: breachCount,
            ceilingCount,
          };
        });

      return {
        id: z.id,
        label: z.label,
        layer: z.layer,
        packageCount: packages.length,
        packages,
        prodLines: z.prodLines,
        testLines: z.testLines,
        isolateSiblings: Boolean(z.rule?.isolateSiblings),
        forbidNodeBuiltins: Boolean(z.rule?.forbidNodeBuiltins),
        allowedTargets: z.rule?.allowOnly ? [...z.rule.allowOnly] : [],
        forbiddenTargets: z.rule?.forbid ? [...z.rule.forbid] : [],
        outboundEdges,
        siblingBreachCount: z.siblingBreachCount,
        siblingCeilingCount: z.siblingCeilingCount,
      };
    });

  return { zones, breaches, cycles };
}

export function evaluateDiffGuardsOnAddedLines(
  relPath: string,
  addedLines: Array<{ line: number; content: string }>,
  guards: DiffGuardRule[],
): QualityDiffDiagnostic[] {
  const normalizedPath = toPosixPath(relPath);
  const diagnostics: QualityDiffDiagnostic[] = [];

  for (const guard of guards) {
    if (!guard.enabled) {
      continue;
    }
    if (!minimatch(normalizedPath, guard.glob, { dot: true })) {
      continue;
    }
    let compiledRegex: RegExp | undefined;
    if (guard.isRegex) {
      try {
        compiledRegex = new RegExp(guard.pattern);
      } catch {
        continue;
      }
    }

    const code = `QUALITY_DIFF_GUARD_${guard.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
    for (const added of addedLines) {
      const matched = compiledRegex ? compiledRegex.test(added.content) : added.content.includes(guard.pattern);
      if (matched) {
        diagnostics.push({
          code,
          severity: 'error',
          path: normalizedPath,
          line: added.line,
          message: `${guard.title} (${guard.id}): forbidden pattern matched on added line.`,
          hint: guard.hint,
        });
      }
    }
  }

  return diagnostics;
}
