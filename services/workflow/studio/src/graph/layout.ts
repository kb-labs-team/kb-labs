import {
  extractExpressions,
  GRAPH_LAYOUT_ALGORITHM,
  makeAnonymousStepKey,
  makeJobNodeId,
  makeStepNodeId,
  makeWorkflowNodeId,
  validateWorkflowGraph,
  WorkflowSpecSchema,
  type DerivedPermissionsSummary,
  type GraphValidationIssue,
  type IsolationProfile,
  type JobSpec,
  type SourceSyntaxError,
  type StepSpec,
  type UnsupportedYamlConstruct,
  type WorkflowSpec,
} from '@kb-labs/workflow-contracts/authoring';
import {
  isAlias,
  isMap,
  isNode,
  isSeq,
  LineCounter,
  parseDocument,
  Scalar,
  type Document,
  type Node,
} from 'yaml';
import type { WorkflowSourcePatch } from '../api/authoring-client';

export const STEP_WIDTH = 256;
export const STEP_HEIGHT = 68;
export const JOB_PADDING = 18;
export const JOB_HEADER_HEIGHT = 38;
export const COL_GAP = 56;
export const ROW_GAP = 22;
export const LEVEL_GAP = 44;

export interface NodeLineRange {
  startLine: number;
  endLine: number;
}

export interface ClientJobNode {
  id: string;
  jobKey: string;
  level: number;
  column: number;
  x: number;
  y: number;
  width: number;
  height: number;
  runsOn: JobSpec['runsOn'];
  needs: readonly string[];
  outputs: readonly string[];
  produces: readonly string[];
  consumes: readonly string[];
  lineRange?: NodeLineRange;
}

export interface ClientStepNode {
  id: string;
  parentId: string;
  jobKey: string;
  stepKey: string;
  isAnonymous: boolean;
  index: number;
  label: string;
  uses?: string;
  ifCondition?: string;
  spec: StepSpec;
  x: number;
  y: number;
  relativeX: number;
  relativeY: number;
  width: number;
  height: number;
  lineRange?: NodeLineRange;
}

export interface ClientGraphEdge {
  id: string;
  kind: 'needs' | 'step' | 'data' | 'artifact' | 'gate_restart' | 'gate_skip';
  source: string;
  target: string;
  label?: string;
  sourceJobKey?: string;
  targetJobKey?: string;
  outputName?: string;
  isDeclaredDep?: boolean;
}

export interface ClientGraphProjection {
  algorithm: typeof GRAPH_LAYOUT_ALGORITHM;
  workflowId: string;
  workflowName: string;
  manualEnabled: boolean;
  jobs: readonly ClientJobNode[];
  steps: readonly ClientStepNode[];
  edges: readonly ClientGraphEdge[];
  nodeLineRanges: Readonly<Record<string, NodeLineRange>>;
}

export interface ClientSourceAnalysis {
  rawYaml: string;
  parseStatus: 'valid' | 'invalid';
  syntaxErrors: SourceSyntaxError[];
  unsupportedConstructs: UnsupportedYamlConstruct[];
  spec: WorkflowSpec | null;
  validationIssues: GraphValidationIssue[];
  derivedPermissions: DerivedPermissionsSummary;
  nodeLineRanges: Readonly<Record<string, NodeLineRange>>;
}

export interface UnifiedDiffLine {
  kind: 'context' | 'add' | 'remove';
  oldLineNumber?: number;
  newLineNumber?: number;
  text: string;
}

export const EMPTY_PERMISSIONS: DerivedPermissionsSummary = {
  secrets: [],
  plugins: [],
  commands: [],
  subWorkflows: [],
  usesShell: false,
  usesWorkspacePatch: false,
  usesApproval: false,
  usesWaitEvent: false,
  isolationProfiles: [],
};

const JOB_OUTPUT_REF_RE = /\bjobs\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9_-]+)/g;
const SECRET_REF_RE = /\bsecrets\.([a-zA-Z0-9_-]+)/g;

function compareAscii(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectStrings(entry, out);
    }
  }
}

function extractJobOutputRefs(
  value: unknown,
): Array<{ sourceJobKey: string; outputName: string }> {
  const strings: string[] = [];
  collectStrings(value, strings);
  const refs: Array<{ sourceJobKey: string; outputName: string }> = [];
  for (const str of strings) {
    for (const expr of extractExpressions(str)) {
      JOB_OUTPUT_REF_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = JOB_OUTPUT_REF_RE.exec(expr)) !== null) {
        refs.push({ sourceJobKey: match[1]!, outputName: match[2]! });
      }
    }
  }
  return refs;
}

export function deriveWorkflowPermissionsClient(
  spec: WorkflowSpec | null,
): DerivedPermissionsSummary {
  if (!spec) {
    return EMPTY_PERMISSIONS;
  }

  const secrets = new Set<string>(spec.secrets ?? []);
  const plugins = new Set<string>();
  const commands = new Set<string>();
  const subWorkflows = new Set<string>();
  const isolationProfiles = new Set<IsolationProfile>();
  if (spec.isolation) {
    isolationProfiles.add(spec.isolation);
  }

  let usesShell = false;
  let usesWorkspacePatch = false;
  let usesApproval = false;
  let usesWaitEvent = false;

  const inspectStep = (step: StepSpec): void => {
    for (const secret of step.secrets ?? []) {
      secrets.add(secret);
    }
    if (step.uses === 'builtin:shell' || step.run) {
      usesShell = true;
    } else if (step.uses === 'builtin:workspace-patch') {
      usesWorkspacePatch = true;
    } else if (step.uses === 'builtin:approval') {
      usesApproval = true;
    } else if (step.uses === 'builtin:wait-event') {
      usesWaitEvent = true;
    } else if (step.uses?.startsWith('plugin:')) {
      plugins.add(step.uses.slice('plugin:'.length));
    } else if (step.uses?.startsWith('command:')) {
      commands.add(step.uses.slice('command:'.length));
    } else if (step.uses?.startsWith('workflow:')) {
      subWorkflows.add(step.uses.slice('workflow:'.length));
    } else if (step.uses && !step.uses.startsWith('builtin:')) {
      plugins.add(step.uses);
    }
  };

  for (const job of Object.values(spec.jobs)) {
    if (job.isolation) {
      isolationProfiles.add(job.isolation);
    }
    for (const secret of job.secrets ?? []) {
      secrets.add(secret);
    }
    for (const step of job.steps) {
      inspectStep(step);
    }
    for (const hookList of [
      job.hooks?.pre,
      job.hooks?.post,
      job.hooks?.onFailure,
      job.hooks?.onSuccess,
    ]) {
      for (const hookStep of hookList ?? []) {
        inspectStep(hookStep);
      }
    }
  }

  const allStrings: string[] = [];
  collectStrings(spec, allStrings);
  for (const str of allStrings) {
    for (const expr of extractExpressions(str)) {
      SECRET_REF_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SECRET_REF_RE.exec(expr)) !== null) {
        secrets.add(match[1]!);
      }
    }
  }

  return {
    secrets: [...secrets].sort(compareAscii),
    plugins: [...plugins].sort(compareAscii),
    commands: [...commands].sort(compareAscii),
    subWorkflows: [...subWorkflows].sort(compareAscii),
    usesShell,
    usesWorkspacePatch,
    usesApproval,
    usesWaitEvent,
    isolationProfiles: [...isolationProfiles],
  };
}

function scanUnsupportedConstructs(
  doc: Document.Parsed,
  lineCounter: LineCounter,
): UnsupportedYamlConstruct[] {
  const constructs: UnsupportedYamlConstruct[] = [];

  const toLineCol = (node: Node): { line?: number; column?: number; offset?: number } => {
    const startOffset = node.range?.[0];
    if (typeof startOffset !== 'number') {
      return {};
    }
    const pos = lineCounter.linePos(startOffset);
    return { line: pos.line, column: pos.col, offset: startOffset };
  };

  const walk = (node: unknown, path: string): void => {
    if (!isNode(node)) {
      return;
    }

    if (isAlias(node)) {
      const loc = toLineCol(node);
      constructs.push({
        kind: 'alias',
        message: `YAML alias "*${node.source}" is protected in read-only mode.`,
        path,
        ...loc,
      });
      return;
    }

    if ('anchor' in node && typeof node.anchor === 'string' && node.anchor.length > 0) {
      const loc = toLineCol(node);
      constructs.push({
        kind: 'anchor',
        message: `YAML anchor "&${node.anchor}" is protected in read-only mode.`,
        path,
        ...loc,
      });
    }

    if (typeof node.tag === 'string' && node.tag.startsWith('!')) {
      const loc = toLineCol(node);
      constructs.push({
        kind: 'custom_tag',
        message: `Custom YAML tag "${node.tag}" is protected in read-only mode.`,
        path,
        ...loc,
      });
    }

    if (isMap(node)) {
      for (const item of node.items) {
        const keyStr = String(item.key ?? '');
        if (keyStr === '<<') {
          const loc = isNode(item.key) ? toLineCol(item.key) : toLineCol(node);
          constructs.push({
            kind: 'merge_key',
            message: 'YAML merge key "<<" is protected in read-only mode.',
            path: path ? `${path}.<<` : '<<',
            ...loc,
          });
        }
        walk(item.key, path ? `${path}.${keyStr}` : keyStr);
        walk(item.value, path ? `${path}.${keyStr}` : keyStr);
      }
    } else if (isSeq(node)) {
      node.items.forEach((child, idx) => {
        walk(child, `${path}[${idx}]`);
      });
    }
  };

  walk(doc.contents, '');
  return constructs;
}

function extractNodeLineRanges(
  doc: Document.Parsed,
  lineCounter: LineCounter,
): Record<string, NodeLineRange> {
  const ranges: Record<string, NodeLineRange> = {};
  if (!isMap(doc.contents)) {
    return ranges;
  }

  const recordRange = (id: string, node: unknown): void => {
    if (!isNode(node) || !node.range) {
      return;
    }
    const start = lineCounter.linePos(node.range[0]);
    const endOffset = Math.max(node.range[0], node.range[1] - 1);
    const end = lineCounter.linePos(endOffset);
    ranges[id] = { startLine: start.line, endLine: end.line };
  };

  const onPair = doc.contents.items.find((pair) => String(pair.key) === 'on');
  if (onPair) {
    recordRange('trigger', onPair.value ?? onPair.key);
  }

  const jobsNode = doc.get('jobs', true);
  if (isMap(jobsNode)) {
    for (const jobPair of jobsNode.items) {
      const jobKey = String(jobPair.key);
      recordRange(makeJobNodeId(jobKey), jobPair.value ?? jobPair.key);
      if (isMap(jobPair.value)) {
        const stepsNode = jobPair.value.get('steps', true);
        if (isSeq(stepsNode)) {
          stepsNode.items.forEach((stepNode, idx) => {
            let stepId: string | undefined;
            if (isMap(stepNode)) {
              const rawId = stepNode.get('id', false);
              if (typeof rawId === 'string' && rawId.trim().length > 0) {
                stepId = rawId;
              }
            }
            const stepKey = stepId ?? makeAnonymousStepKey(String(idx));
            recordRange(makeStepNodeId(jobKey, stepKey), stepNode);
          });
        }
      }
    }
  }

  return ranges;
}

export function analyzeWorkflowSourceClient(
  rawYaml: string,
  workflowKey = 'workflow',
): ClientSourceAnalysis {
  const lineCounter = new LineCounter();
  const doc = parseDocument(rawYaml, { lineCounter, keepSourceTokens: true });

  const syntaxErrors: SourceSyntaxError[] = doc.errors.map((err) => {
    const startOffset = err.pos?.[0];
    const pos = typeof startOffset === 'number' ? lineCounter.linePos(startOffset) : undefined;
    return {
      message: err.message,
      line: pos?.line,
      column: pos?.col,
      offset: startOffset,
      endOffset: err.pos?.[1],
    };
  });

  const unsupportedConstructs = scanUnsupportedConstructs(doc, lineCounter);
  const nodeLineRanges = extractNodeLineRanges(doc, lineCounter);

  if (syntaxErrors.length > 0) {
    return {
      rawYaml,
      parseStatus: 'invalid',
      syntaxErrors,
      unsupportedConstructs,
      spec: null,
      validationIssues: [],
      derivedPermissions: EMPTY_PERMISSIONS,
      nodeLineRanges,
    };
  }

  const jsValue = doc.toJS();
  const parsed = WorkflowSpecSchema.safeParse(jsValue);
  if (!parsed.success) {
    const schemaErrors: SourceSyntaxError[] = parsed.error.issues.map((issue) => ({
      message: `${issue.path.join('.') || 'workflow'}: ${issue.message}`,
      line: 1,
      column: 1,
    }));
    return {
      rawYaml,
      parseStatus: 'invalid',
      syntaxErrors: schemaErrors,
      unsupportedConstructs,
      spec: null,
      validationIssues: [],
      derivedPermissions: EMPTY_PERMISSIONS,
      nodeLineRanges,
    };
  }

  const spec = parsed.data;
  const validationIssues = validateWorkflowGraph(spec, { workflowKey });
  const derivedPermissions = deriveWorkflowPermissionsClient(spec);

  return {
    rawYaml,
    parseStatus: 'valid',
    syntaxErrors: [],
    unsupportedConstructs,
    spec,
    validationIssues,
    derivedPermissions,
    nodeLineRanges,
  };
}

function computeTopologicalLevels(
  jobKeys: readonly string[],
  jobs: Record<string, JobSpec>,
): Map<string, number> {
  const jobSet = new Set(jobKeys);
  const state = new Map<string, 0 | 1 | 2>();
  const levels = new Map<string, number>();

  const visit = (jobKey: string): number => {
    const existing = levels.get(jobKey);
    if (existing !== undefined) {
      return existing;
    }
    if (state.get(jobKey) === 1) {
      return 0;
    }
    state.set(jobKey, 1);
    const needs = jobs[jobKey]?.needs ?? [];
    let maxDep = -1;
    for (const dep of needs) {
      if (!jobSet.has(dep)) {
        continue;
      }
      const depLevel = visit(dep);
      if (depLevel > maxDep) {
        maxDep = depLevel;
      }
    }
    state.set(jobKey, 2);
    const level = maxDep + 1;
    levels.set(jobKey, level);
    return level;
  };

  for (const jobKey of jobKeys) {
    visit(jobKey);
  }
  return levels;
}

export function projectWorkflowGraphClient(
  spec: WorkflowSpec,
  workflowKey = 'workflow',
  nodeLineRanges: Readonly<Record<string, NodeLineRange>> = {},
): ClientGraphProjection {
  const jobKeys = Object.keys(spec.jobs);
  const jobSet = new Set(jobKeys);
  const declarationOrder = new Map<string, number>();
  jobKeys.forEach((key, idx) => declarationOrder.set(key, idx));

  const levels = computeTopologicalLevels(jobKeys, spec.jobs);
  const levelBuckets = new Map<number, string[]>();
  for (const jobKey of jobKeys) {
    const level = levels.get(jobKey) ?? 0;
    const bucket = levelBuckets.get(level);
    if (bucket) {
      bucket.push(jobKey);
    } else {
      levelBuckets.set(level, [jobKey]);
    }
  }

  const sortedLevels = [...levelBuckets.keys()].sort((a, b) => a - b);
  const jobWidth = STEP_WIDTH + JOB_PADDING * 2;
  const jobs: ClientJobNode[] = [];
  const steps: ClientStepNode[] = [];
  const edges: ClientGraphEdge[] = [];
  const seenEdgeIds = new Set<string>();
  const producersByArtifact = new Map<string, string[]>();

  for (const jobKey of jobKeys) {
    for (const produced of spec.jobs[jobKey]?.artifacts?.produce ?? []) {
      const list = producersByArtifact.get(produced) ?? [];
      list.push(jobKey);
      producersByArtifact.set(produced, list);
    }
  }

  let currentTop = 0;

  for (const level of sortedLevels) {
    const bucket = levelBuckets.get(level) ?? [];
    bucket.sort((a, b) => {
      const orderDiff = (declarationOrder.get(a) ?? 0) - (declarationOrder.get(b) ?? 0);
      return orderDiff !== 0 ? orderDiff : compareAscii(a, b);
    });

    let maxHeightInLevel = 0;

    for (let col = 0; col < bucket.length; col += 1) {
      const jobKey = bucket[col]!;
      const job = spec.jobs[jobKey]!;
      const jobSteps = job.steps ?? [];
      const stepsBlockHeight =
        jobSteps.length > 0
          ? jobSteps.length * STEP_HEIGHT + (jobSteps.length - 1) * ROW_GAP
          : STEP_HEIGHT;
      const jobHeight = JOB_PADDING + JOB_HEADER_HEIGHT + stepsBlockHeight + JOB_PADDING;
      if (jobHeight > maxHeightInLevel) {
        maxHeightInLevel = jobHeight;
      }

      const jobX = col * (jobWidth + COL_GAP);
      const jobY = currentTop;
      const jobId = makeJobNodeId(jobKey);
      const validNeeds = (job.needs ?? []).filter((dep) => jobSet.has(dep));
      const validNeedsSet = new Set(validNeeds);

      jobs.push({
        id: jobId,
        jobKey,
        level,
        column: col,
        x: jobX,
        y: jobY,
        width: jobWidth,
        height: jobHeight,
        runsOn: job.runsOn,
        needs: validNeeds,
        outputs: job.outputs ? Object.keys(job.outputs) : [],
        produces: job.artifacts?.produce ?? [],
        consumes: job.artifacts?.consume ?? [],
        lineRange: nodeLineRanges[jobId],
      });

      for (const dep of validNeeds) {
        edges.push({
          id: `edge:needs:${dep}->${jobKey}`,
          kind: 'needs',
          source: makeJobNodeId(dep),
          target: jobId,
          label: `needs ${dep}`,
          sourceJobKey: dep,
          targetJobKey: jobKey,
        });
      }

      for (const artifactName of job.artifacts?.consume ?? []) {
        for (const producerJobKey of producersByArtifact.get(artifactName) ?? []) {
          if (producerJobKey === jobKey) {
            continue;
          }
          const edgeId = `edge:artifact:${producerJobKey}:${artifactName}->${jobKey}`;
          if (!seenEdgeIds.has(edgeId)) {
            seenEdgeIds.add(edgeId);
            edges.push({
              id: edgeId,
              kind: 'artifact',
              source: makeJobNodeId(producerJobKey),
              target: jobId,
              label: artifactName,
              sourceJobKey: producerJobKey,
              targetJobKey: jobKey,
            });
          }
        }
      }

      const stepNodeIdsByStepId = new Map<string, string>();
      jobSteps.forEach((step, stepIdx) => {
        const stepKey =
          typeof step.id === 'string' && step.id.trim().length > 0
            ? step.id
            : makeAnonymousStepKey(String(stepIdx));
        stepNodeIdsByStepId.set(stepKey, makeStepNodeId(jobKey, stepKey));
      });

      let previousStepId: string | null = null;
      let previousStepKey: string | null = null;

      for (let stepIdx = 0; stepIdx < jobSteps.length; stepIdx += 1) {
        const step = jobSteps[stepIdx]!;
        const isAnonymous = !(typeof step.id === 'string' && step.id.trim().length > 0);
        const stepKey = isAnonymous ? makeAnonymousStepKey(String(stepIdx)) : step.id!;
        const stepNodeId = makeStepNodeId(jobKey, stepKey);
        const relativeX = JOB_PADDING;
        const relativeY =
          JOB_PADDING + JOB_HEADER_HEIGHT + stepIdx * (STEP_HEIGHT + ROW_GAP);

        steps.push({
          id: stepNodeId,
          parentId: jobId,
          jobKey,
          stepKey,
          isAnonymous,
          index: stepIdx,
          label: step.name,
          uses: step.uses,
          ifCondition: step.if,
          spec: step,
          x: jobX + relativeX,
          y: jobY + relativeY,
          relativeX,
          relativeY,
          width: STEP_WIDTH,
          height: STEP_HEIGHT,
          lineRange: nodeLineRanges[stepNodeId],
        });

        if (previousStepId && previousStepKey) {
          edges.push({
            id: `edge:step:${jobKey}:${previousStepKey}->${stepKey}`,
            kind: 'step',
            source: previousStepId,
            target: stepNodeId,
            sourceJobKey: jobKey,
            targetJobKey: jobKey,
          });
        }

        // Gate restartFrom / skipTo arcs
        if (step.uses === 'builtin:gate' && step.with?.routes && typeof step.with.routes === 'object') {
          for (const [routeKey, routeVal] of Object.entries(
            step.with.routes as Record<string, unknown>,
          )) {
            if (!routeVal || typeof routeVal !== 'object' || Array.isArray(routeVal)) {
              continue;
            }
            const routeObj = routeVal as Record<string, unknown>;
            if (typeof routeObj.restartFrom === 'string') {
              const targetNode =
                stepNodeIdsByStepId.get(routeObj.restartFrom) ??
                (jobSet.has(routeObj.restartFrom)
                  ? makeJobNodeId(routeObj.restartFrom)
                  : undefined);
              if (targetNode) {
                edges.push({
                  id: `edge:gate_restart:${stepNodeId}:${routeKey}->${targetNode}`,
                  kind: 'gate_restart',
                  source: stepNodeId,
                  target: targetNode,
                  label: `${routeKey} ↩`,
                  sourceJobKey: jobKey,
                  targetJobKey: jobKey,
                });
              }
            }
            if (typeof routeObj.skipTo === 'string') {
              const targetNode = stepNodeIdsByStepId.get(routeObj.skipTo);
              if (targetNode) {
                edges.push({
                  id: `edge:gate_skip:${stepNodeId}:${routeKey}->${targetNode}`,
                  kind: 'gate_skip',
                  source: stepNodeId,
                  target: targetNode,
                  label: `${routeKey} ↷`,
                  sourceJobKey: jobKey,
                  targetJobKey: jobKey,
                });
              }
            }
          }
        }

        // Dataflow references (`jobs.<dep>.outputs.<output>`)
        for (const ref of extractJobOutputRefs(step)) {
          const edgeId = `edge:data:${ref.sourceJobKey}.${ref.outputName}->${jobKey}:${stepKey}`;
          if (!seenEdgeIds.has(edgeId)) {
            seenEdgeIds.add(edgeId);
            edges.push({
              id: edgeId,
              kind: 'data',
              source: makeJobNodeId(ref.sourceJobKey),
              target: stepNodeId,
              label: `${ref.sourceJobKey}.${ref.outputName}`,
              sourceJobKey: ref.sourceJobKey,
              targetJobKey: jobKey,
              outputName: ref.outputName,
              isDeclaredDep: validNeedsSet.has(ref.sourceJobKey),
            });
          }
        }

        previousStepId = stepNodeId;
        previousStepKey = stepKey;
      }
    }

    currentTop += maxHeightInLevel + LEVEL_GAP;
  }

  return {
    algorithm: GRAPH_LAYOUT_ALGORITHM,
    workflowId: makeWorkflowNodeId(workflowKey),
    workflowName: spec.name,
    manualEnabled: spec.on.manual === true,
    jobs,
    steps,
    edges,
    nodeLineRanges,
  };
}

/**
 * Targeted YAML AST patch helper used only as a fallback when no remote
 * patch-preview endpoint is available (e.g. offline editing). Preserves comments
 * and unrelated formatting via yaml's Document AST.
 */
export function applyClientYamlPatches(
  rawYaml: string,
  patches: readonly WorkflowSourcePatch[],
): { ok: true; rawYaml: string } | { ok: false; error: string } {
  const doc = parseDocument(rawYaml);
  if (doc.errors.length > 0) {
    return { ok: false, error: doc.errors[0]?.message ?? 'Invalid YAML' };
  }

  for (const patch of patches) {
    if (patch.op === 'set_scalar') {
      const lastKey = patch.path[patch.path.length - 1];
      if (typeof patch.value === 'string' && patch.value.includes('\n')) {
        const scalarNode = new Scalar(patch.value);
        scalarNode.type = Scalar.BLOCK_LITERAL;
        doc.setIn(patch.path, scalarNode);
      } else {
        doc.setIn(patch.path, patch.value);
      }
      // Never leave a stray `with.command` alongside `run:` shorthand when editing `run`.
      if (lastKey === 'run' && patch.path.length === 5 && patch.path[0] === 'jobs' && patch.path[2] === 'steps') {
        const stepNode = doc.getIn(patch.path.slice(0, 4), true);
        if (isMap(stepNode)) {
          const withNode = stepNode.get('with', true);
          if (isMap(withNode) && withNode.has('command')) {
            withNode.delete('command');
            if (withNode.items.length === 0) {
              stepNode.delete('with');
            }
          }
        }
      }
    } else if (patch.op === 'delete_key') {
      doc.deleteIn(patch.path);
    } else if (patch.op === 'set_on_manual') {
      doc.setIn(['on', 'manual'], patch.enabled);
    } else if (patch.op === 'upsert_step') {
      const stepsNode = doc.getIn(['jobs', patch.jobId, 'steps'], true);
      if (!isSeq(stepsNode)) {
        return { ok: false, error: `Job "${patch.jobId}" has no steps sequence.` };
      }
      const newStepNode = doc.createNode(patch.step);
      if (
        typeof patch.index === 'number' &&
        patch.index >= 0 &&
        patch.index <= stepsNode.items.length
      ) {
        stepsNode.items.splice(patch.index, 0, newStepNode);
      } else {
        stepsNode.items.push(newStepNode);
      }
    } else if (patch.op === 'remove_step') {
      const stepsNode = doc.getIn(['jobs', patch.jobId, 'steps'], true);
      if (!isSeq(stepsNode) || patch.stepIndex < 0 || patch.stepIndex >= stepsNode.items.length) {
        return { ok: false, error: `Step index ${patch.stepIndex} out of bounds.` };
      }
      stepsNode.items.splice(patch.stepIndex, 1);
    } else if (patch.op === 'reorder_step') {
      const stepsNode = doc.getIn(['jobs', patch.jobId, 'steps'], true);
      if (!isSeq(stepsNode)) {
        return { ok: false, error: `Job "${patch.jobId}" has no steps sequence.` };
      }
      const [moved] = stepsNode.items.splice(patch.fromIndex, 1);
      if (moved) {
        stepsNode.items.splice(patch.toIndex, 0, moved);
      }
    } else if (patch.op === 'set_job_needs') {
      if (patch.needs.length === 0) {
        doc.deleteIn(['jobs', patch.jobId, 'needs']);
      } else {
        doc.setIn(['jobs', patch.jobId, 'needs'], [...patch.needs]);
      }
    } else if (patch.op === 'set_job_outputs') {
      if (Object.keys(patch.outputs).length === 0) {
        doc.deleteIn(['jobs', patch.jobId, 'outputs']);
      } else {
        doc.setIn(['jobs', patch.jobId, 'outputs'], patch.outputs);
      }
    } else if (patch.op === 'add_job') {
      const jobId = patch.jobId.trim();
      if (!jobId) {
        return { ok: false, error: 'Job ID must be non-empty.' };
      }
      const jobsNode = doc.get('jobs', true);
      if (isMap(jobsNode) && jobsNode.has(jobId)) {
        return { ok: false, error: `Job "${jobId}" already exists.` };
      }
      doc.setIn(['jobs', jobId], doc.createNode(patch.job));
    } else if (patch.op === 'remove_job') {
      const jobId = patch.jobId.trim();
      const jobsNode = doc.get('jobs', true);
      if (!isMap(jobsNode) || !jobsNode.has(jobId)) {
        return { ok: false, error: `Job "${jobId}" not found.` };
      }
      if (jobsNode.items.length <= 1) {
        return { ok: false, error: 'Workflow must keep at least one job.' };
      }
      jobsNode.delete(jobId);
      for (const pair of jobsNode.items) {
        if (!isMap(pair.value)) {
          continue;
        }
        const needsNode = pair.value.get('needs', true);
        if (isSeq(needsNode)) {
          const nextNeeds = needsNode.items
            .map((item) => (item && typeof item === 'object' && 'value' in item ? (item as { value: unknown }).value : item))
            .filter((dep): dep is string => typeof dep === 'string' && dep !== jobId);
          if (nextNeeds.length === 0) {
            pair.value.delete('needs');
          } else {
            pair.value.set('needs', doc.createNode(nextNeeds));
          }
        }
      }
    }
  }

  return { ok: true, rawYaml: doc.toString() };
}

export function computeUnifiedDiff(before: string, after: string): UnifiedDiffLine[] {
  if (before === after) {
    return [];
  }

  const a = before.split('\n');
  const b = after.split('\n');
  const m = a.length;
  const n = b.length;

  // Simple LCS table for crisp unified diff lines (workflow files are compact).
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  const result: UnifiedDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      result.push({ kind: 'context', oldLineNumber: i + 1, newLineNumber: j + 1, text: a[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      result.push({ kind: 'remove', oldLineNumber: i + 1, text: a[i]! });
      i += 1;
    } else {
      result.push({ kind: 'add', newLineNumber: j + 1, text: b[j]! });
      j += 1;
    }
  }
  while (i < m) {
    result.push({ kind: 'remove', oldLineNumber: i + 1, text: a[i]! });
    i += 1;
  }
  while (j < n) {
    result.push({ kind: 'add', newLineNumber: j + 1, text: b[j]! });
    j += 1;
  }

  return result;
}

export function computeLocalHash(input: string): string {
  // Deterministic non-cryptographic preview hash for client-only edits before server responds.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return ((h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')).slice(0, 12);
}
