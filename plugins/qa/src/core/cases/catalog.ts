import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { QACase, QACaseExecutionModel, QACaseMode, QACasePriority, QACaseScope, QACaseStatus, QACaseSurface } from '../../contracts/index.js';

const CASE_ID = /^(?:S|PC)-\d{3}$/;
const STEP_ID = /^((?:S|PC)-\d{3})\.(\d+)$/;
const EXECUTION_MODELS: QACaseExecutionModel[] = ['in-process', 'subprocess', 'worker-pool'];
const SCOPES: QACaseScope[] = ['r1', 'post-r1', 'internal'];
const FIELDS = ['id', 'title', 'persona', 'area', 'priority', 'status', 'release', 'scope', 'covers', 'doc_targets', 'planned_steps', 'modes', 'surfaces', 'superseded_by'];
const REQUIRED_FIELDS = ['id', 'title', 'persona', 'area', 'priority', 'status', 'release', 'modes', 'surfaces'];
const DOC_TARGET_RE = /^(?:(?:use|deploy|build|architecture|reference)(?:\/(?:index|[a-z0-9]+(?:-[a-z0-9]+)*))?|(?:plugins|adapters)\/[a-z0-9]+(?:-[a-z0-9]+)*\/README\.md|services\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?\/README\.md|docs\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.md)$/;

function splitMarkdownTableCells(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) {return [];}
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  let codeFenceLen = 0;
  let index = 1;
  while (index < trimmed.length) {
    const ch = trimmed[index]!;
    if (ch === '\\' && index + 1 < trimmed.length) {
      const next = trimmed[index + 1]!;
      if (next === '|' || (!inCode && next === '\\')) {
        current += next;
        index += 2;
        continue;
      }
    }
    if (ch === '`') {
      let run = 1;
      while (index + run < trimmed.length && trimmed[index + run] === '`') {run += 1;}
      if (!inCode) {
        inCode = true;
        codeFenceLen = run;
      } else if (run === codeFenceLen) {
        inCode = false;
        codeFenceLen = 0;
      }
      current += trimmed.slice(index, index + run);
      index += run;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      index += 1;
      continue;
    }
    current += ch;
    index += 1;
  }
  if (current.trim().length > 0) {
    cells.push(current.trim());
  }
  return cells;
}

export interface QACatalogDiagnostic { file: string; line: number; message: string }
export interface QACatalogResult { cases: QACase[]; diagnostics: QACatalogDiagnostic[] }

function diagnostic(file: string, line: number, message: string): QACatalogDiagnostic {
  return { file, line, message };
}

function stripUnquotedYamlComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function scalar(value: string): string {
  const trimmed = stripUnquotedYamlComment(value).trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function list(
  value: string | undefined,
  lines: string[],
  start: number,
  onInvalidScalar?: () => void,
): string[] {
  if (value === undefined) {return [];}
  const cleaned = stripUnquotedYamlComment(value).trim();
  const inline = cleaned.match(/^\[([^\]]*)\]$/);
  if (inline) {return (inline[1] ?? '').split(',').map(scalar).filter(Boolean);}
  if (cleaned.length > 0) {
    onInvalidScalar?.();
    return [];
  }
  const result: string[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (!line.trim() || /^\s*#/.test(line)) {continue;}
    if (!/^\s+-\s+/.test(line)) {break;}
    result.push(scalar(line.replace(/^\s+-\s+/, '')));
  }
  return result;
}

function parseCase(file: string, source: string, errors: QACatalogDiagnostic[]): QACase | undefined {
  const lines = source.split(/\r?\n/);
  if (lines[0] !== '---') {
    errors.push(diagnostic(file, 1, 'missing YAML frontmatter opening delimiter'));
    return undefined;
  }
  const close = lines.indexOf('---', 1);
  if (close < 0) {
    errors.push(diagnostic(file, 1, 'missing YAML frontmatter closing delimiter'));
    return undefined;
  }
  const values = new Map<string, { value: string; line: number }>();
  let invalid = false;
  for (let i = 1; i < close; i += 1) {
    const line = lines[i] ?? '';
    if (!line.trim() || /^\s*#/.test(line) || /^\s+-\s+/.test(line)) {
      continue;
    }
    const match = line.match(/^([a-zA-Z][\w-]*):(?:\s*(.*))?$/);
    if (!match) {
      errors.push(diagnostic(file, i + 1, 'invalid frontmatter field; expected `key: value`'));
      invalid = true;
      continue;
    }
    const key = match[1] ?? '';
    if (values.has(key)) {
      errors.push(diagnostic(file, i + 1, `duplicate frontmatter field ${key}`));
      invalid = true;
    }
    values.set(key, { value: match[2] ?? '', line: i + 1 });
  }
  for (const key of values.keys()) {
    if (!FIELDS.includes(key)) {
      errors.push(diagnostic(file, values.get(key)!.line, `unknown frontmatter field ${key}`));
      invalid = true;
    }
  }
  for (const key of REQUIRED_FIELDS) {
    if (!values.has(key)) {
      errors.push(diagnostic(file, 2, `missing required frontmatter field ${key}`));
      invalid = true;
    }
  }
  const value = (key: string) => scalar(values.get(key)?.value ?? '');
  const id = value('id');
  if (!CASE_ID.test(id)) { errors.push(diagnostic(file, values.get('id')?.line ?? 1, `invalid case id ${id}; expected S-010 or PC-001`)); invalid = true; }
  const priority = value('priority');
  if (!['P0', 'P1', 'P2'].includes(priority)) { errors.push(diagnostic(file, values.get('priority')?.line ?? 1, 'priority must be P0, P1, or P2')); invalid = true; }
  const status = value('status');
  if (!['active', 'planned', 'draft', 'historical'].includes(status)) { errors.push(diagnostic(file, values.get('status')?.line ?? 1, 'status must be active, planned, draft, or historical')); invalid = true; }
  const release = value('release');
  if (!['true', 'false'].includes(release)) { errors.push(diagnostic(file, values.get('release')?.line ?? 1, 'release must be true or false')); invalid = true; }
  if (status === 'draft' && release !== 'false') { errors.push(diagnostic(file, values.get('release')?.line ?? 1, 'draft cases must set release: false')); invalid = true; }
  const parseListField = (key: string) => {
    const field = values.get(key);
    return list(field?.value, lines, field?.line ?? 0, () => {
      errors.push(diagnostic(file, field?.line ?? 1, `invalid YAML list for ${key}; expected [item] or "- item" block list`));
      invalid = true;
    });
  };
  const modes = parseListField('modes');
  const surfaces = parseListField('surfaces');
  const covers = values.has('covers') ? parseListField('covers') : undefined;
  const docTargets = values.has('doc_targets') ? parseListField('doc_targets') : undefined;
  const plannedSteps = values.has('planned_steps') ? parseListField('planned_steps') : undefined;
  const scopeRaw = values.has('scope') ? value('scope') : undefined;
  const supersededBy = value('superseded_by');
  for (const key of ['title', 'persona', 'area']) {
    if (!value(key)) { errors.push(diagnostic(file, values.get(key)?.line ?? 1, `${key} must not be empty`)); invalid = true; }
  }
  if (scopeRaw !== undefined && !SCOPES.includes(scopeRaw as QACaseScope)) {
    errors.push(diagnostic(file, values.get('scope')?.line ?? 1, 'scope must be r1, post-r1, or internal'));
    invalid = true;
  }
  if (covers !== undefined && (covers.length === 0 || covers.some(item => !/^[a-z][\w-]*:\S+/.test(item)))) {
    errors.push(diagnostic(file, values.get('covers')?.line ?? 1, 'covers must contain non-empty <kind>:<id> entries'));
    invalid = true;
  }
  if (docTargets !== undefined) {
    const docTargetsLine = values.get('doc_targets')?.line ?? 1;
    if (status === 'historical') {
      errors.push(diagnostic(file, docTargetsLine, 'doc_targets is not valid for historical cases'));
      invalid = true;
    } else {
      for (const target of docTargets) {
        if (!DOC_TARGET_RE.test(target) || target.includes('..')) {
          errors.push(diagnostic(file, docTargetsLine, `invalid doc_targets entry "${target}"; expected <tab>/<slug>, (plugins|adapters)/<pkg>/README.md, or docs/<path>.md`));
          invalid = true;
        }
      }
    }
  }
  if (plannedSteps !== undefined && status === 'historical') {
    errors.push(diagnostic(file, values.get('planned_steps')?.line ?? 1, 'planned_steps is not valid for historical cases'));
    invalid = true;
  }
  if (!modes.length || modes.some(mode => !['local', 'secured'].includes(mode))) { errors.push(diagnostic(file, values.get('modes')?.line ?? 1, 'modes must contain local and/or secured')); invalid = true; }
  if (!surfaces.length || surfaces.some(surface => !['cli', 'studio', 'api', 'agent'].includes(surface))) { errors.push(diagnostic(file, values.get('surfaces')?.line ?? 1, 'surfaces must contain cli, studio, api, and/or agent')); invalid = true; }
  if (supersededBy && status !== 'historical') { errors.push(diagnostic(file, values.get('superseded_by')?.line ?? 1, 'superseded_by is only valid for historical cases')); invalid = true; }
  if (supersededBy && !CASE_ID.test(supersededBy)) { errors.push(diagnostic(file, values.get('superseded_by')?.line ?? 1, `invalid superseded_by case id ${supersededBy}`)); invalid = true; }

  const steps: QACase['steps'] = [];
  let inSteps = false;
  for (let i = close + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^##\s+Steps\s*$/.test(line)) { inSteps = true; continue; }
    if (inSteps && /^##\s+/.test(line)) {break;}
    if (!inSteps || !/^\s*\|/.test(line) || /^\s*\|\s*[-:| ]+\|?\s*$/.test(line)) {continue;}
    const cells = splitMarkdownTableCells(line);
    if (cells.length < 3 || cells[0] === '#') {continue;}
    const stepId = cells[0] ?? '';
    const action = cells[1] ?? '';
    const expected = cells[2] ?? '';
    const parsed = STEP_ID.exec(stepId);
    if (!parsed || parsed[1] !== id) {
      errors.push(diagnostic(file, i + 1, `step id ${stepId || '(empty)'} must use ${id}.<number>`)); invalid = true; continue;
    }
    if (!action || !expected) { errors.push(diagnostic(file, i + 1, `step ${stepId} needs an action and a user-visible expected outcome`)); invalid = true; continue; }
    if (steps.some(step => step.id === stepId)) { errors.push(diagnostic(file, i + 1, `duplicate step id ${stepId}`)); invalid = true; continue; }
    steps.push({ id: stepId, action, expected, line: i + 1 });
  }
  if (!steps.length && status !== 'historical') { errors.push(diagnostic(file, close + 1, 'Steps section has no step rows')); invalid = true; }

  let inProfileApplicability = false;
  let profileSectionSeen = false;
  const profileRows = new Map<string, QACaseExecutionModel[]>();
  for (let i = close + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^##\s+Profile applicability\s*$/.test(line)) {
      if (profileSectionSeen) {
        errors.push(diagnostic(file, i + 1, 'duplicate Profile applicability section'));
        invalid = true;
      }
      profileSectionSeen = true;
      inProfileApplicability = true;
      continue;
    }
    if (inProfileApplicability && /^##\s+/.test(line)) {inProfileApplicability = false; continue;}
    if (!inProfileApplicability || !/^\s*\|/.test(line) || /^\s*\|\s*[-:| ]+\|?\s*$/.test(line)) {continue;}
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
    if (cells[0]?.toLowerCase() === 'step' && cells[1]?.toLowerCase() === 'execution models') {continue;}
    const stepId = cells[0] ?? '';
    const modelsText = cells[1] ?? '';
    if (cells.length !== 2 || !STEP_ID.test(stepId) || !stepId.startsWith(`${id}.`)) {
      errors.push(diagnostic(file, i + 1, `profile applicability step id ${stepId || '(empty)'} must use ${id}.<number>`));
      invalid = true;
      continue;
    }
    if (!steps.some(step => step.id === stepId)) {
      errors.push(diagnostic(file, i + 1, `profile applicability references unknown step ${stepId}`));
      invalid = true;
      continue;
    }
    if (profileRows.has(stepId)) {
      errors.push(diagnostic(file, i + 1, `duplicate profile applicability for ${stepId}`));
      invalid = true;
      continue;
    }
    const models = modelsText.split(',').map(model => model.trim()).filter(Boolean);
    if (!models.length || models.some(model => !EXECUTION_MODELS.includes(model as QACaseExecutionModel))
      || new Set(models).size !== models.length) {
      errors.push(diagnostic(file, i + 1, 'execution models must contain only in-process, subprocess, and worker-pool without duplicates'));
      invalid = true;
      continue;
    }
    profileRows.set(stepId, models as QACaseExecutionModel[]);
  }
  for (const step of steps) {
    const executionModels = profileRows.get(step.id);
    if (executionModels) {step.executionModels = executionModels;}
  }
  if (plannedSteps !== undefined) {
    const plannedLine = values.get('planned_steps')?.line ?? 1;
    if (plannedSteps.length > 0 && status !== 'active') {
      errors.push(diagnostic(file, plannedLine, 'planned_steps is only valid on active cases'));
      invalid = true;
    }
    const plannedSet = new Set<string>();
    for (const stepId of plannedSteps) {
      if (!STEP_ID.test(stepId) || !steps.some(step => step.id === stepId)) {
        errors.push(diagnostic(file, plannedLine, `planned_steps references unknown step ${stepId}`));
        invalid = true;
        continue;
      }
      plannedSet.add(stepId);
    }
    if (status === 'active' && steps.length > 0 && plannedSet.size >= steps.length) {
      errors.push(diagnostic(file, plannedLine, 'active case cannot mark all steps in planned_steps; use status: planned instead'));
      invalid = true;
    }
    for (const step of steps) {
      if (plannedSet.has(step.id)) {step.planned = true;}
    }
  }
  if (invalid) {return undefined;}
  return {
    id, title: value('title'), persona: value('persona'), area: value('area'),
    priority: priority as QACasePriority, status: status as QACaseStatus, release: release === 'true',
    ...(scopeRaw ? { scope: scopeRaw as QACaseScope } : {}),
    ...(covers ? { covers } : {}),
    ...(docTargets !== undefined ? { docTargets } : {}),
    ...(plannedSteps !== undefined ? { plannedSteps } : {}),
    modes: modes as QACaseMode[], surfaces: surfaces as QACaseSurface[], ...(supersededBy ? { supersededBy } : {}), file, steps,
  };
}

export function parseQACatalog(directory: string): QACatalogResult {
  const cases: QACase[] = [];
  const diagnostics: QACatalogDiagnostic[] = [];
  let files: string[];
  try {
    files = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => join(directory, entry.name)).sort();
  } catch {
    return { cases, diagnostics: [diagnostic(directory, 1, 'catalog directory cannot be read')] };
  }
  if (files.length === 0) {return { cases, diagnostics: [diagnostic(directory, 1, 'catalog contains no Markdown case files')] };}
  const ids = new Set<string>();
  for (const filePath of files) {
    const file = relative(process.cwd(), filePath);
    let source: string;
    try {
      source = readFileSync(filePath, 'utf8');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      diagnostics.push(diagnostic(file, 1, `case file cannot be read: ${reason}`));
      continue;
    }
    const result = parseCase(file, source, diagnostics);
    if (!result) {continue;}
    if (ids.has(result.id)) {diagnostics.push(diagnostic(file, 1, `duplicate case id ${result.id}`));}
    else { ids.add(result.id); cases.push(result); }
  }
  for (const testCase of cases) {
    if (testCase.supersededBy && !ids.has(testCase.supersededBy)) {
      let line = 1;
      try {
        line = readFileSync(join(directory, testCase.file.split('/').pop() ?? ''), 'utf8')
          .split(/\r?\n/)
          .findIndex(entry => /^superseded_by:/.test(entry)) + 1;
      } catch {
        line = 1;
      }
      diagnostics.push(diagnostic(testCase.file, line || 1, `superseded_by references unknown case ${testCase.supersededBy}`));
    }
  }
  return { cases, diagnostics };
}
