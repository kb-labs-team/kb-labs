import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  UIAlert,
  UIButton,
  UICheckbox,
  UICodeBlock,
  UICopyButton,
  UIField,
  UIInput,
  UIInputTextArea,
  UIInspectorPanel,
  UIInspectorSection,
  UIPopover,
  UISegmented,
  UISelect,
  UISwitch,
  UITabs,
  UITag,
  UITooltip,
} from '@kb-labs/sdk/studio';
import { isMap, isSeq, parseDocument } from 'yaml';
import {
  getBuiltinSchema,
  type DerivedPermissionsSummary,
  type GraphValidationIssue,
  type PinDataTtl,
  type WorkflowSpec,
} from '@kb-labs/workflow-contracts/authoring';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Braces,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock,
  ExternalLink,
  FileDiff,
  FlaskConical,
  GitFork,
  Info,
  Layers,
  Lock,
  Pin,
  Play,
  Plus,
  Puzzle,
  Terminal,
  Trash2,
  UserCheck,
  Workflow,
  Zap,
} from 'lucide-react';
import {
  isRedactedSentinel,
  type CatalogWorkflowEntry,
  type PinDataRecordWire,
  type ProjectCronRecord,
  type ProjectTriggerRecord,
  type TestStepResponse,
  type WorkflowSourcePatch,
} from '../api/authoring-client';
import type { ClientGraphProjection, ClientStepNode } from '../graph/layout';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export type InspectorTab = 'config' | 'pin' | 'test';
type StepContainmentMode = TestStepResponse['containment'];

export interface NodeInspectorProps {
  spec: WorkflowSpec | null;
  rawYaml?: string;
  projection: ClientGraphProjection | null;
  selectedNodeId: string | null;
  validationIssues: readonly GraphValidationIssue[];
  derivedPermissions: DerivedPermissionsSummary;
  externalTriggerCount: number;
  workflowTriggers?: readonly ProjectTriggerRecord[];
  workflowCrons?: readonly ProjectCronRecord[];
  associationsError?: string | null;
  isVisualReadOnly: boolean;
  catalogItems?: readonly CatalogWorkflowEntry[];
  pinsByNodeKey?: Readonly<Record<string, PinDataRecordWire>>;
  workflowScopeKey?: string;
  testResultsByNodeId?: Readonly<Record<string, TestStepResponse>>;
  testErrorsByNodeId?: Readonly<Record<string, string>>;
  testingNodeId?: string | null;
  sourceProvenance?: string;
  inspectorOpen?: boolean;
  mobileOpen?: boolean;
  t: TranslateFn;
  onClose?: () => void;
  onCloseMobile?: () => void;
  onSelectNode?: (nodeId: string | null) => void;
  onRequestInsertStep?: (jobKey: string, insertIndex?: number) => void;
  onNavigateTriggers?: () => void;
  onApplyPatches: (
    patches: readonly WorkflowSourcePatch[],
    options?: { coalesce?: boolean; immediateValidate?: boolean },
  ) => void;
  onRemoveJob?: (jobKey: string) => void;
  onSavePin?: (nodeKey: string, payload: Record<string, unknown>, ttl: PinDataTtl) => Promise<void> | void;
  onDeletePin?: (nodeKey: string) => Promise<void> | void;
  onTestStep?: (params: {
    jobKey: string;
    stepKey: string;
    stepIndex: number;
    nodeId: string;
    pinnedPayload?: Record<string, unknown>;
    syntheticApproval?: 'approved' | 'rejected';
    syntheticEvent?: Record<string, unknown>;
  }) => Promise<void> | void;
}

const HUMAN_PARAM_LABELS: Record<string, { en: string; ru: string }> = {
  event: { en: 'Event', ru: 'Событие' },
  match: { en: 'Filter', ru: 'Фильтр' },
  correlationKey: { en: 'Correlation key', ru: 'Ключ связи' },
  timeoutMs: { en: 'Timeout', ru: 'Таймаут' },
  lookbackMs: { en: 'Lookback window', ru: 'Окно поиска' },
  onTimeout: { en: 'On timeout', ru: 'При таймауте' },
  command: { en: 'Command', ru: 'Команда' },
  sandboxRequired: { en: 'Require sandbox', ru: 'Только в песочнице' },
  throwOnError: { en: 'Stop on error', ru: 'Останавливать при ошибке' },
  expression: { en: 'Condition', ru: 'Условие' },
  onFail: { en: 'On failure', ru: 'При ошибке' },
  title: { en: 'Title', ru: 'Заголовок' },
  instructions: { en: 'Instructions', ru: 'Инструкция' },
  context: { en: 'Context', ru: 'Контекст' },
};

const ENUM_PARAM_OPTIONS: Record<string, Array<{ value: string; en: string; ru: string }>> = {
  onTimeout: [
    { value: 'fail', en: 'Fail run', ru: 'Остановить с ошибкой' },
    { value: 'continue', en: 'Continue', ru: 'Продолжить' },
    { value: 'skip', en: 'Skip step', ru: 'Пропустить шаг' },
  ],
  onFail: [
    { value: 'stop', en: 'Stop workflow', ru: 'Остановить сценарий' },
    { value: 'fail', en: 'Fail run', ru: 'Завершить с ошибкой' },
    { value: 'continue', en: 'Continue', ru: 'Продолжить' },
  ],
};

function isRuLabel(t: TranslateFn): boolean {
  return t('inspector.title') === 'Инспектор';
}

function humanizeParamLabel(fieldName: string, required: boolean | undefined, t: TranslateFn): string {
  const entry = HUMAN_PARAM_LABELS[fieldName];
  const base = entry ? (isRuLabel(t) ? entry.ru : entry.en) : fieldName;
  return `${base}${required ? ' *' : ''}`;
}

type DurationUnit = 'ms' | 's' | 'm' | 'h';
const DURATION_MULTIPLIER: Record<DurationUnit, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

function splitDurationMs(ms: number): { value: number; unit: DurationUnit } {
  if (ms > 0 && ms % 3_600_000 === 0) {
    return { value: ms / 3_600_000, unit: 'h' };
  }
  if (ms > 0 && ms % 60_000 === 0) {
    return { value: ms / 60_000, unit: 'm' };
  }
  if (ms > 0 && ms % 1000 === 0) {
    return { value: ms / 1000, unit: 's' };
  }
  return { value: ms, unit: 'ms' };
}

function parseStepSelection(
  projection: ClientGraphProjection | null,
  selectedNodeId: string | null,
): ClientStepNode | null {
  if (!projection || !selectedNodeId) {
    return null;
  }
  return projection.steps.find((s) => s.id === selectedNodeId) ?? null;
}

function inferContainmentBadge(uses?: string): StepContainmentMode {
  if (!uses) {
    return 'simulated';
  }
  const builtin = getBuiltinSchema(uses);
  if (builtin) {
    if (builtin.testBehavior === 'sandbox_required') {return 'sandbox_required';}
    if (builtin.testBehavior === 'pure') {return 'pure';}
    if (builtin.testBehavior === 'synthetic_decision') {return 'synthetic_decision';}
  }
  return 'simulated';
}

function renderStepIcon(uses?: string, size = 13): React.ReactNode {
  if (!uses || uses === 'builtin:shell' || uses.startsWith('command:')) {
    return <Terminal size={size} aria-hidden="true" />;
  }
  if (uses === 'builtin:approval') {
    return <UserCheck size={size} aria-hidden="true" />;
  }
  if (uses === 'builtin:gate' || uses.startsWith('workflow:')) {
    return <GitFork size={size} aria-hidden="true" />;
  }
  if (uses === 'builtin:wait-event') {
    return <Clock size={size} aria-hidden="true" />;
  }
  if (uses === 'builtin:workspace-patch') {
    return <FileDiff size={size} aria-hidden="true" />;
  }
  return <Puzzle size={size} aria-hidden="true" />;
}

/**
 * Returns every job that transitively depends on `rootJobKey`.
 * Selecting any of these as a `needs` dependency of `rootJobKey` would create a cycle.
 */
function collectTransitiveDescendants(
  jobs: WorkflowSpec['jobs'],
  rootJobKey: string,
): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const [key, job] of Object.entries(jobs)) {
    for (const dep of job.needs ?? []) {
      const list = dependents.get(dep) ?? [];
      list.push(key);
      dependents.set(dep, list);
    }
  }
  const visited = new Set<string>();
  const stack = [...(dependents.get(rootJobKey) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    for (const next of dependents.get(current) ?? []) {
      if (!visited.has(next)) {
        stack.push(next);
      }
    }
  }
  return visited;
}

interface RedactedFieldEntry {
  path: string;
  sentinel: '[REDACTED · secret]' | '[REDACTED · pii]';
  kind: 'secret' | 'pii';
  originalType: string;
}

function extractRedactedFields(value: unknown, path = ''): RedactedFieldEntry[] {
  if (isRedactedSentinel(value)) {
    return [
      {
        path: path || '(root)',
        sentinel: value.sentinel,
        kind: value.kind,
        originalType: value.originalType,
      },
    ];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => extractRedactedFields(item, `${path}[${idx}]`));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
      extractRedactedFields(v, path ? `${path}.${k}` : k),
    );
  }
  return [];
}

function extractLeafExpressionPaths(
  value: unknown,
  prefix: string,
  out: string[],
  depth = 0,
): void {
  if (depth > 4 || out.length >= 12) {
    return;
  }
  if (isRedactedSentinel(value)) {
    return;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (isRedactedSentinel(v)) {
        continue;
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        extractLeafExpressionPaths(v, next, out, depth + 1);
      } else {
        out.push(next);
      }
      if (out.length >= 12) {return;}
    }
  }
}

export const NodeInspector: React.FC<NodeInspectorProps> = ({
  spec,
  rawYaml,
  projection,
  selectedNodeId,
  validationIssues,
  derivedPermissions,
  externalTriggerCount,
  workflowTriggers = [],
  workflowCrons = [],
  associationsError = null,
  isVisualReadOnly,
  catalogItems = [],
  pinsByNodeKey = {},
  workflowScopeKey,
  testResultsByNodeId = {},
  testErrorsByNodeId = {},
  testingNodeId = null,
  sourceProvenance,
  inspectorOpen = true,
  mobileOpen = false,
  t,
  onClose,
  onCloseMobile,
  onSelectNode,
  onRequestInsertStep,
  onNavigateTriggers,
  onApplyPatches,
  onRemoveJob,
  onSavePin,
  onDeletePin,
  onTestStep,
}) => {
  const [activeTab, setActiveTab] = useState<InspectorTab>('config');
  const [outputFormOpen, setOutputFormOpen] = useState(false);
  const [editingOutputKey, setEditingOutputKey] = useState<string | null>(null);
  const [editingOutputSource, setEditingOutputSource] = useState('');
  const [paramFormOpen, setParamFormOpen] = useState(false);
  const [varPickerOpen, setVarPickerOpen] = useState(false);
  const [varQuery, setVarQuery] = useState('');
  const [newOutputKey, setNewOutputKey] = useState('');
  const [newOutputSource, setNewOutputSource] = useState('');
  const [newWithKey, setNewWithKey] = useState('');
  const [newWithValue, setNewWithValue] = useState('');
  const [activeInputName, setActiveInputName] = useState<string | null>(null);
  const [workflowNameDraft, setWorkflowNameDraft] = useState<string>(spec?.name ?? '');

  useEffect(() => {
    if (spec?.name !== undefined) {
      setWorkflowNameDraft(spec.name);
    }
  }, [spec?.name]);

  // Pin Data local editor state
  const [pinJsonText, setPinJsonText] = useState('{}');
  const [pinTtl, setPinTtl] = useState<PinDataTtl>('session');
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinSaving, setPinSaving] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  // Test tab synthetic input state
  const [syntheticApproval, setSyntheticApproval] = useState<'approved' | 'rejected'>('approved');
  const [syntheticEventText, setSyntheticEventText] = useState('{"conclusion": "success"}');
  const [testInputError, setTestInputError] = useState<string | null>(null);

  const selectedJobKey = useMemo(() => {
    if (!selectedNodeId || !selectedNodeId.startsWith('job:')) {
      return null;
    }
    return selectedNodeId.slice('job:'.length);
  }, [selectedNodeId]);

  const selectedStep = useMemo(
    () => parseStepSelection(projection, selectedNodeId),
    [projection, selectedNodeId],
  );

  // Reset inline edit state when switching selected node
  const scopeKeyRef = useRef(workflowScopeKey);
  scopeKeyRef.current = workflowScopeKey;

  useEffect(() => {
    setOutputFormOpen(false);
    setEditingOutputKey(null);
    setParamFormOpen(false);
    setVarPickerOpen(false);
  }, [selectedNodeId, workflowScopeKey]);

  const rawStepHasRunKey = useMemo(() => {
    if (!rawYaml || !selectedStep) {return false;}
    try {
      const doc = parseDocument(rawYaml);
      const stepNode = doc.getIn(['jobs', selectedStep.jobKey, 'steps', selectedStep.index], true);
      if (isMap(stepNode)) {
        return stepNode.has('run');
      }
      const stepsNode = doc.getIn(['jobs', selectedStep.jobKey, 'steps'], true);
      if (isSeq(stepsNode)) {
        const item = stepsNode.items[selectedStep.index];
        return isMap(item) && item.has('run');
      }
    } catch {
      return false;
    }
    return false;
  }, [rawYaml, selectedStep]);

  const activePinKey = selectedNodeId === 'trigger' ? 'trigger' : selectedStep?.id ?? null;
  const activePin = activePinKey ? pinsByNodeKey[activePinKey] ?? null : null;

  useEffect(() => {
    if (activePin) {
      setPinJsonText(JSON.stringify(activePin.payload, null, 2));
      setPinTtl(activePin.ttl);
    } else {
      setPinJsonText('{}');
      setPinTtl('session');
    }
    setPinError(null);
    setPinSaving(false);
    setTestInputError(null);
  }, [workflowScopeKey, activePinKey, activePin?.pinId, activePin?.ttl]); // eslint-disable-line react-hooks/exhaustive-deps

  const availableExpressionChips = useMemo(() => {
    if (!spec || !selectedStep) {
      return {
        trigger: [] as string[],
        inputs: [] as string[],
        steps: [] as string[],
        jobs: [] as string[],
      };
    }
    const job = spec.jobs[selectedStep.jobKey];
    const inputs = Object.keys(spec.inputs ?? {}).map((k) => `\${{ inputs.${k} }}`);
    const trigger = ['${{ trigger.data.id }}', '${{ trigger.data.ref }}'];

    const earlierSteps: string[] = [];
    if (job) {
      for (let i = 0; i < selectedStep.index; i += 1) {
        const earlier = job.steps[i];
        if (!earlier?.id) {
          continue;
        }
        const builtinSchema = earlier.uses ? getBuiltinSchema(earlier.uses) : undefined;
        if (builtinSchema && builtinSchema.outputs.length > 0) {
          for (const out of builtinSchema.outputs.slice(0, 3)) {
            earlierSteps.push(`\${{ steps.${earlier.id}.outputs.${out.name} }}`);
          }
        } else {
          earlierSteps.push(`\${{ steps.${earlier.id}.outputs.result }}`);
        }
      }
    }

    const depJobOutputs: string[] = [];
    for (const depJobKey of job?.needs ?? []) {
      const depJob = spec.jobs[depJobKey];
      for (const outputKey of Object.keys(depJob?.outputs ?? {})) {
        depJobOutputs.push(`\${{ jobs.${depJobKey}.outputs.${outputKey} }}`);
      }
    }

    return { trigger, inputs, steps: earlierSteps, jobs: depJobOutputs };
  }, [spec, selectedStep]);

  const nodeIssues = useMemo(() => {
    if (!selectedNodeId) {
      return validationIssues;
    }
    return validationIssues.filter((issue) => issue.nodeId === selectedNodeId);
  }, [validationIssues, selectedNodeId]);

  const handleClose = onClose ?? onCloseMobile;

  const renderPinDataTab = (nodeKey: string, expressionPrefix: string) => {
    const redactedEntries = activePin ? extractRedactedFields(activePin.payload) : [];
    const pinPaths: string[] = [];
    if (activePin) {
      extractLeafExpressionPaths(activePin.payload, '', pinPaths);
    }

    const handleSavePinClick = async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(pinJsonText) as unknown;
      } catch {
        setPinError(t('pin.errorJson'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setPinError(t('pin.errorObject'));
        return;
      }
      setPinError(null);
      if (!onSavePin) {
        return;
      }
      setPinSaving(true);
      const reqScopeKey = scopeKeyRef.current;
      try {
        await onSavePin(nodeKey, parsed as Record<string, unknown>, pinTtl);
      } catch (err) {
        if (scopeKeyRef.current !== reqScopeKey) {
          return;
        }
        setPinError(
          err instanceof Error && err.message
            ? err.message
            : t('pin.saveError', undefined, 'Failed to save test data.'),
        );
      } finally {
        if (scopeKeyRef.current === reqScopeKey) {
          setPinSaving(false);
        }
      }
    };

    const handleDeletePinClick = async () => {
      if (!onDeletePin) {
        return;
      }
      setPinError(null);
      setPinSaving(true);
      const reqScopeKey = scopeKeyRef.current;
      try {
        await onDeletePin(nodeKey);
      } catch (err) {
        if (scopeKeyRef.current !== reqScopeKey) {
          return;
        }
        setPinError(
          err instanceof Error && err.message
            ? err.message
            : t('pin.deleteError', undefined, 'Failed to delete test data.'),
        );
      } finally {
        if (scopeKeyRef.current === reqScopeKey) {
          setPinSaving(false);
        }
      }
    };

    return (
      <div data-testid="pin-data-tab">
        <UIInspectorSection title={t('inspector.tabs.pinData')}>
          {!activePin && (
            <div className={styles.fieldHint}>{t('pin.introHint')}</div>
          )}
          {activePin?.stale && (
            <UIAlert
              variant="warning"
              showIcon
              message={t('pin.driftTitle')}
              testId="pin-drift-warning"
            />
          )}

          {activePin && (
            <div className={styles.pinMetaRow}>
              <UITag
                variant="neutral"
                icon={<Lock size={10} aria-hidden="true" />}
                className={styles.compactTag}
                data-testid="pin-scope-badge"
              >
                {activePin.scope === 'project' ? t('pin.scopeShared') : t('pin.scopePrivate')}
              </UITag>
              <UITag
                variant="neutral"
                className={styles.compactTag}
                data-testid="pin-ttl-badge"
              >
                {t(`pin.ttl.${activePin.ttl}`, undefined, activePin.ttl)}
              </UITag>
              {activePin.sourceKind === 'fixture' && (
                <UITag variant="neutral" className={styles.compactTag}>{t('pin.fixtureBadge')}</UITag>
              )}
              {activePin.truncated && (
                <UITag variant="warning" className={styles.compactTag}>{t('pin.truncated')}</UITag>
              )}
            </div>
          )}

          {redactedEntries.length > 0 && (
            <div className={styles.fieldGroup} data-testid="pin-redacted-pills">
              <span className={styles.fieldLabel}>{t('pin.redactedTitle')}</span>
              <div className={styles.redactedList}>
                {redactedEntries.map((entry) => (
                  <div
                    key={entry.path}
                    className={styles.redactedPill}
                    data-testid={`redacted-pill-${entry.kind}`}
                  >
                    <span className={styles.inputMono}>{entry.path}</span>
                    <span className={styles.redactedSentinel}>{entry.sentinel}</span>
                    <span className={styles.stepKindLabel}>{entry.originalType}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <UIField label={t('pin.ttlLabel')}>
            <UISelect
              size="sm"
              fullWidth
              value={pinTtl}
              onChange={(value) => setPinTtl(String(value) as PinDataTtl)}
              data-testid="pin-ttl-select"
              options={[
                { value: 'session', label: t('pin.ttl.session') },
                { value: '24h', label: t('pin.ttl.24h') },
                { value: '7d', label: t('pin.ttl.7d') },
              ]}
            />
          </UIField>

          <UIField label={t('pin.jsonLabel')}>
            <UIInputTextArea
              size="sm"
              className={styles.inputMono}
              rows={7}
              value={pinJsonText}
              onChange={(e) => setPinJsonText(e.target.value)}
              placeholder='{"repository": {"full_name": "kb-labs/core"}}'
              data-testid="pin-json-textarea"
            />
          </UIField>

          {pinError && (
            <UIAlert variant="error" showIcon message={pinError} testId="pin-error-alert" />
          )}

          <div className={styles.pinActionRow}>
            <UIButton
              size="sm"
              loading={pinSaving}
              disabled={pinSaving}
              icon={<Pin size={12} aria-hidden="true" />}
              onClick={() => void handleSavePinClick()}
              data-testid="pin-save-btn"
            >
              {t('pin.save')}
            </UIButton>
            {activePin && (
              <UIButton
                size="sm"
                danger
                disabled={pinSaving}
                icon={<Trash2 size={12} aria-hidden="true" />}
                onClick={() => void handleDeletePinClick()}
                data-testid="pin-delete-btn"
              >
                {t('pin.delete')}
              </UIButton>
            )}
          </div>
        </UIInspectorSection>

        {pinPaths.length > 0 && (
          <UIInspectorSection title={t('pin.copyChipLabel')} collapsible defaultOpen>
            {copyError && (
              <UIAlert variant="error" showIcon message={copyError} testId="pin-copy-error" />
            )}
            <div className={styles.chipBar} data-testid="pin-expression-chips">
              {pinPaths.map((leafPath) => {
                const expr = `\${{ ${expressionPrefix}.${leafPath} }}`;
                return (
                  <UICopyButton
                    key={expr}
                    value={expr}
                    label={expr}
                    size="small"
                    variant="default"
                    data-testid={`pin-chip-${leafPath}`}
                    onCopied={() => setCopyError(null)}
                    onCopyError={() =>
                      setCopyError(t('pin.copyError', undefined, 'Could not copy to clipboard.'))
                    }
                  />
                );
              })}
            </div>
          </UIInspectorSection>
        )}
      </div>
    );
  };

  const renderTestTab = (stepNode: ClientStepNode) => {
    const containment = inferContainmentBadge(stepNode.uses);
    const result = testResultsByNodeId[stepNode.id];
    const isTesting = testingNodeId === stepNode.id;
    const isApproval = stepNode.uses === 'builtin:approval';
    const isWaitEvent = stepNode.uses === 'builtin:wait-event';

    const handleRunTest = () => {
      let parsedEvent: Record<string, unknown> | undefined;
      if (isWaitEvent) {
        try {
          const parsed = JSON.parse(syntheticEventText) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            setTestInputError(t('test.errorEventJson'));
            return;
          }
          parsedEvent = parsed as Record<string, unknown>;
        } catch {
          setTestInputError(t('test.errorEventJson'));
          return;
        }
      }
      setTestInputError(null);
      void onTestStep?.({
        jobKey: stepNode.jobKey,
        stepKey: stepNode.stepKey,
        stepIndex: stepNode.index,
        nodeId: stepNode.id,
        pinnedPayload: activePin?.payload,
        ...(isApproval ? { syntheticApproval } : {}),
        ...(parsedEvent ? { syntheticEvent: parsedEvent } : {}),
      });
    };

    const effectiveContainment = result?.containment ?? containment;
    const testError = testErrorsByNodeId[stepNode.id];

    return (
      <div data-testid="test-step-tab">
        <UIInspectorSection title={t('inspector.tabs.test')}>
          <div className={styles.fieldHint}>{t('test.introHint')}</div>
          <div className={styles.testHeaderRow}>
            <UITag
              variant="info"
              icon={<FlaskConical size={11} aria-hidden="true" />}
              className={styles.compactTag}
              data-testid="test-containment-badge"
              data-containment={effectiveContainment}
            >
              {t(`test.containment.${effectiveContainment}`)}
            </UITag>
            <UITag variant="neutral" className={styles.compactTag} data-testid="test-upstream-zero">
              {t('test.upstreamExecuted', {
                count: result?.upstreamExecutedCount ?? 0,
              })}
            </UITag>
          </div>

          {isApproval && (
            <UIField label={t('test.syntheticApprovalLabel')}>
              <UISelect
                size="sm"
                fullWidth
                value={syntheticApproval}
                onChange={(value) =>
                  setSyntheticApproval(String(value) as 'approved' | 'rejected')
                }
                data-testid="test-synthetic-approval-select"
                options={[
                  { value: 'approved', label: t('test.approvalApproved') },
                  { value: 'rejected', label: t('test.approvalRejected') },
                ]}
              />
            </UIField>
          )}

          {isWaitEvent && (
            <UIField label={t('test.syntheticEventLabel')}>
              <UIInputTextArea
                size="sm"
                className={styles.inputMono}
                rows={4}
                value={syntheticEventText}
                onChange={(e) => setSyntheticEventText(e.target.value)}
                data-testid="test-synthetic-event-input"
              />
            </UIField>
          )}

          {testInputError && <UIAlert variant="error" showIcon message={testInputError} />}

          <UIButton
            size="sm"
            variant="primary"
            loading={isTesting}
            disabled={isTesting}
            icon={<Play size={12} aria-hidden="true" />}
            onClick={handleRunTest}
            data-testid="test-this-step-btn"
          >
            {isTesting ? t('test.running') : t('test.runButton')}
          </UIButton>

          {testError && (
            <UIAlert
              variant="error"
              showIcon
              message={testError}
              testId="test-step-error"
            />
          )}
        </UIInspectorSection>

        {result && (
          <UIInspectorSection
            title={t('test.outputTitle')}
            badge={`${result.durationMs}ms`}
            testId="test-step-output"
          >
            {result.status === 'sandbox_required' ? (
              <UIAlert
                variant="info"
                showIcon
                testId="test-sandbox-guidance"
                title={t('test.sandboxGuidanceTitle')}
                message={
                  <div className={styles.stackSm}>
                    <span>{t('test.sandboxGuidanceBody')}</span>
                    <UIButton
                      size="sm"
                      icon={<Pin size={12} aria-hidden="true" />}
                      onClick={() => setActiveTab('pin')}
                      style={{ alignSelf: 'flex-start' }}
                    >
                      {t('test.goToPinData')}
                    </UIButton>
                  </div>
                }
              />
            ) : (
              <>
                <UICodeBlock
                  code={JSON.stringify(result.output, null, 2)}
                  copyable
                  wrappable
                  defaultWrap
                  maxHeight={260}
                />
                {result.message && <div className={styles.fieldHint}>{result.message}</div>}
              </>
            )}
            {result.status !== 'sandbox_required' && result.logs.length > 0 && (
              <div className={styles.diffPre}>
                {result.logs.map((line, idx) => (
                  <div key={idx}>{line}</div>
                ))}
              </div>
            )}
          </UIInspectorSection>
        )}
      </div>
    );
  };

  const renderInspectorTabs = (showTestTab: boolean) => {
    const resolvedActiveKey =
      !showTestTab && activeTab === 'test' ? 'config' : activeTab;
    return (
      <UITabs
        size="sm"
        activeKey={resolvedActiveKey}
        onChange={(key) => setActiveTab(key as InspectorTab)}
        items={[
          {
            key: 'config',
            label: t('inspector.tabs.config'),
            testId: 'inspector-tab-config',
            children: null,
          },
          {
            key: 'pin',
            label: t('inspector.tabs.pinData'),
            testId: 'inspector-tab-pin',
            children: null,
          },
          ...(showTestTab
            ? [
                {
                  key: 'test',
                  label: t('inspector.tabs.test'),
                  testId: 'inspector-tab-test',
                  children: null,
                },
              ]
            : []),
        ]}
      />
    );
  };

  if (!spec) {
    return (
      <UIInspectorPanel
        open={inspectorOpen}
        mobileOpen={mobileOpen}
        side="right"
        defaultWidth={352}
        minWidth={300}
        maxWidth={540}
        storageKey="kb-wf-inspector-width"
        title={t('inspector.workflowSummary')}
        icon={<Workflow size={13} aria-hidden="true" />}
        onClose={handleClose}
        closeLabel={t('save.close')}
        resizeHandleLabel={t('inspector.resizeHandle', undefined, 'Resize panel')}
        ariaLabel={t('inspector.title')}
        testId="node-inspector"
      >
        <UIInspectorSection title={t('inspector.section.general')}>
          {sourceProvenance && (
            <UITag className={styles.monoTag} data-testid="inspector-source-provenance">
              {sourceProvenance}
            </UITag>
          )}
          {isVisualReadOnly && (
            <UIAlert variant="warning" showIcon message={t('inspector.readOnlyHint')} />
          )}
        </UIInspectorSection>
      </UIInspectorPanel>
    );
  }

  // ── 1. Trigger Inspector ─────────────────────────────────────────────
  if (selectedNodeId === 'trigger') {
    const manualEnabled = spec.on.manual === true;
    const noActiveTriggers = !manualEnabled && externalTriggerCount === 0;
    const connectedCount = workflowTriggers.length + workflowCrons.length;

    return (
      <UIInspectorPanel
        open={inspectorOpen}
        mobileOpen={mobileOpen}
        side="right"
        defaultWidth={352}
        minWidth={300}
        maxWidth={540}
        storageKey="kb-wf-inspector-width"
        backLabel={t('inspector.workflowSummary')}
        onBack={() => onSelectNode?.(null)}
        icon={<Zap size={13} aria-hidden="true" />}
        title={t('inspector.triggerConfig')}
        subtitle={t('inspector.triggerSubtitle')}
        tabs={renderInspectorTabs(false)}
        onClose={handleClose}
        closeLabel={t('save.close')}
        resizeHandleLabel={t('inspector.resizeHandle', undefined, 'Resize panel')}
        ariaLabel={t('inspector.title')}
        testId="node-inspector"
      >
        {activeTab === 'pin' ? (
          renderPinDataTab('trigger', 'trigger.data')
        ) : (
          <>
            {isVisualReadOnly && (
              <UIInspectorSection title={t('inspector.section.general')}>
                <UIAlert variant="warning" showIcon message={t('inspector.readOnlyHint')} />
              </UIInspectorSection>
            )}

            <UIInspectorSection title={t('inspector.field.manualTrigger')}>
              <div className={styles.inspectorSwitchRow}>
                <div className={styles.inspectorSwitchText}>
                  <span className={styles.inspectorRowTitle}>
                    {t('inspector.field.manualTrigger')}
                  </span>
                  <span className={styles.fieldHint}>
                    {t('inspector.hint.manualTrigger')}
                  </span>
                </div>
                <UISwitch
                  checked={manualEnabled}
                  disabled={isVisualReadOnly}
                  aria-label={t('inspector.field.manualTrigger')}
                  data-testid="trigger-manual-toggle"
                  onChange={(checked) =>
                    onApplyPatches([{ op: 'set_on_manual', enabled: Boolean(checked) }])
                  }
                />
              </div>

              {noActiveTriggers && (
                <UIAlert
                  variant="warning"
                  showIcon
                  message={t('inspector.noActiveTriggersNotice')}
                  testId="no-active-triggers-notice"
                />
              )}
            </UIInspectorSection>

            <UIInspectorSection
              title={t('inspector.connectedTriggersTitle')}
              badge={connectedCount > 0 ? connectedCount : undefined}
            >
              {associationsError && (
                <UIAlert
                  variant="error"
                  showIcon
                  title={t(
                    'inspector.triggersLoadError',
                    undefined,
                    'Failed to load connected triggers',
                  )}
                  message={associationsError}
                  testId="trigger-associations-error"
                />
              )}
              {connectedCount === 0 && !associationsError ? (
                <div className={styles.inspectorInsetBox} data-testid="trigger-empty-guidance">
                  <div className={styles.inspectorInsetRow}>
                    <Zap size={13} aria-hidden="true" className={styles.inspectorMutedIcon} />
                    <span className={styles.fieldHint}>
                      {t('inspector.connectedTriggersEmpty')}
                    </span>
                  </div>
                  {onNavigateTriggers && (
                    <UIButton
                      size="sm"
                      block
                      icon={<ExternalLink size={12} aria-hidden="true" />}
                      onClick={onNavigateTriggers}
                      data-testid="open-triggers-page-btn"
                    >
                      {t('inspector.openTriggersPage')}
                    </UIButton>
                  )}
                </div>
              ) : connectedCount > 0 ? (
                <div className={styles.stackSm}>
                  {workflowTriggers.map((tr) => (
                    <div key={tr.subscriptionId} className={styles.connectedRow}>
                      <Zap size={12} aria-hidden="true" />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className={styles.connectedRowTitle}>{tr.name ?? tr.event ?? 'Trigger'}</div>
                        <div className={styles.fieldHint}>{tr.event ?? tr.source ?? ''}</div>
                      </div>
                    </div>
                  ))}
                  {workflowCrons.map((cr) => (
                    <div key={cr.id} className={styles.connectedRow}>
                      <Clock size={12} aria-hidden="true" />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className={styles.connectedRowTitle}>{cr.schedule}</div>
                        <div className={styles.fieldHint}>{cr.timezone ?? 'UTC'}</div>
                      </div>
                    </div>
                  ))}
                  {onNavigateTriggers && (
                    <UIButton
                      size="sm"
                      block
                      icon={<ExternalLink size={12} aria-hidden="true" />}
                      onClick={onNavigateTriggers}
                    >
                      {t('inspector.manageTriggers')}
                    </UIButton>
                  )}
                </div>
              ) : null}
            </UIInspectorSection>

            {spec.inputs && Object.keys(spec.inputs).length > 0 && (
              <UIInspectorSection
                title={t('inspector.expressionGroup.inputs')}
                badge={Object.keys(spec.inputs).length}
                collapsible
                defaultOpen
              >
                <div className={styles.chipBar}>
                  {Object.entries(spec.inputs).map(([inputKey, field]) => (
                    <UITag key={inputKey} className={styles.monoTag}>
                      {inputKey}: {field.type}
                    </UITag>
                  ))}
                </div>
              </UIInspectorSection>
            )}
          </>
        )}
      </UIInspectorPanel>
    );
  }

  // ── 2. Job Inspector ─────────────────────────────────────────────────
  if (selectedJobKey && spec.jobs[selectedJobKey]) {
    const job = spec.jobs[selectedJobKey]!;
    const otherJobKeys = Object.keys(spec.jobs).filter((k) => k !== selectedJobKey);
    const currentNeeds = job.needs ?? [];
    const currentOutputs = job.outputs ?? {};
    const cycleBlocked = collectTransitiveDescendants(spec.jobs, selectedJobKey);
    const jobSteps = projection?.steps.filter((s) => s.jobKey === selectedJobKey) ?? [];

    const toggleNeed = (depKey: string) => {
      if (cycleBlocked.has(depKey) && !currentNeeds.includes(depKey)) {
        return;
      }
      const next = currentNeeds.includes(depKey)
        ? currentNeeds.filter((k) => k !== depKey)
        : [...currentNeeds, depKey];
      onApplyPatches([{ op: 'set_job_needs', jobId: selectedJobKey, needs: next }]);
    };

    const handleAddOutput = () => {
      const key = newOutputKey.trim();
      const source = newOutputSource.trim();
      if (!key || !source) {
        return;
      }
      const nextOutputs: Record<string, string | { source: string }> = {
        ...currentOutputs,
        [key]: { source },
      };
      onApplyPatches([{ op: 'set_job_outputs', jobId: selectedJobKey, outputs: nextOutputs }]);
      setNewOutputKey('');
      setNewOutputSource('');
    };

    const handleSaveEditedOutput = (outputKey: string) => {
      const nextSource = editingOutputSource.trim();
      if (!nextSource) {
        return;
      }
      onApplyPatches([
        {
          op: 'set_job_outputs',
          jobId: selectedJobKey,
          outputs: { ...currentOutputs, [outputKey]: { source: nextSource } },
        },
      ]);
      setEditingOutputKey(null);
    };

    const handleRemoveOutput = (outputKey: string) => {
      const nextOutputs: Record<string, string | { source: string }> = {};
      for (const [k, v] of Object.entries(currentOutputs)) {
        if (k !== outputKey) {
          nextOutputs[k] = v;
        }
      }
      onApplyPatches([{ op: 'set_job_outputs', jobId: selectedJobKey, outputs: nextOutputs }]);
      if (editingOutputKey === outputKey) {
        setEditingOutputKey(null);
      }
    };

    const outputCount = Object.keys(currentOutputs).length;

    return (
      <UIInspectorPanel
        open={inspectorOpen}
        mobileOpen={mobileOpen}
        side="right"
        defaultWidth={352}
        minWidth={300}
        maxWidth={540}
        storageKey="kb-wf-inspector-width"
        backLabel={t('inspector.workflowSummary')}
        onBack={() => onSelectNode?.(null)}
        icon={<Layers size={13} aria-hidden="true" />}
        title={selectedJobKey}
        subtitle={t('inspector.jobSubtitle', { job: selectedJobKey })}
        headerActions={
          onRemoveJob ? (
            <UITooltip title={t('canvas.removeJob')}>
              <button
                type="button"
                className={styles.inspectorIconDangerBtn}
                aria-label={t('canvas.removeJob')}
                disabled={isVisualReadOnly || Object.keys(spec.jobs).length <= 1}
                onClick={() => onRemoveJob(selectedJobKey)}
                data-testid="remove-job-btn"
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </UITooltip>
          ) : undefined
        }
        onClose={handleClose}
        closeLabel={t('save.close')}
        resizeHandleLabel={t('inspector.resizeHandle', undefined, 'Resize panel')}
        ariaLabel={t('inspector.title')}
        testId="node-inspector"
      >
        {isVisualReadOnly && (
          <UIInspectorSection title={t('inspector.section.general')}>
            <UIAlert variant="warning" showIcon message={t('inspector.readOnlyHint')} />
          </UIInspectorSection>
        )}

        <UIInspectorSection title={t('inspector.field.runsOn')}>
          <div data-testid="job-runs-on-select" className={styles.segmentedFull}>
            <UISegmented
              size="sm"
              block
              value={job.runsOn}
              disabled={isVisualReadOnly}
              options={[
                { value: 'sandbox', label: t('env.sandboxShort') },
                { value: 'local', label: t('env.localShort') },
              ]}
              onChange={(value) =>
                onApplyPatches(
                  [
                    {
                      op: 'set_scalar',
                      path: ['jobs', selectedJobKey, 'runsOn'],
                      value: String(value),
                    },
                  ],
                  { immediateValidate: true },
                )
              }
            />
          </div>
          <div className={styles.fieldHint}>
            {job.runsOn === 'sandbox' ? t('env.sandboxHint') : t('env.localHint')}
          </div>
        </UIInspectorSection>

        <UIInspectorSection
          title={t('inspector.field.needs')}
          badge={currentNeeds.length > 0 ? currentNeeds.length : undefined}
        >
          {otherJobKeys.length === 0 ? (
            <div className={styles.fieldHint}>—</div>
          ) : (
            <div className={styles.depChipGrid}>
              {otherJobKeys.map((depKey) => {
                const isSelected = currentNeeds.includes(depKey);
                const wouldCycle = cycleBlocked.has(depKey) && !isSelected;
                const checkbox = (
                  <span data-testid={`job-need-checkbox-${depKey}`}>
                    <UICheckbox
                      checked={isSelected}
                      disabled={isVisualReadOnly || wouldCycle}
                      onChange={() => toggleNeed(depKey)}
                    >
                      <span className={styles.inputMono}>{depKey}</span>
                    </UICheckbox>
                  </span>
                );
                return wouldCycle ? (
                  <UITooltip key={depKey} title={t('inspector.hint.cycleBlocked')}>
                    {checkbox}
                  </UITooltip>
                ) : (
                  <React.Fragment key={depKey}>{checkbox}</React.Fragment>
                );
              })}
            </div>
          )}
          <div className={styles.fieldHint}>{t('inspector.hint.needs')}</div>
        </UIInspectorSection>

        <UIInspectorSection
          title={t('inspector.section.steps')}
          badge={job.steps.length}
          flush
          action={
            onRequestInsertStep && !isVisualReadOnly ? (
              <button
                type="button"
                className={styles.sectionLinkBtn}
                onClick={() => onRequestInsertStep(selectedJobKey, job.steps.length)}
                data-testid="inspector-add-step-btn"
              >
                <Plus size={11} aria-hidden="true" />
                <span>{t('inspector.addStepShort')}</span>
              </button>
            ) : undefined
          }
        >
          {jobSteps.length === 0 ? (
            <div className={styles.fieldHint} style={{ padding: '6px 14px 10px' }}>—</div>
          ) : (
            <div className={styles.inspectorList}>
              {jobSteps.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={styles.inspectorListRow}
                  onClick={() => onSelectNode?.(s.id)}
                >
                  <span className={styles.inspectorListIcon}>{renderStepIcon(s.uses, 12)}</span>
                  <span className={styles.inspectorListText}>
                    <span className={styles.inspectorListTitle}>{s.label}</span>
                    <span className={styles.inspectorListSub}>{s.uses ?? s.stepKey}</span>
                  </span>
                  <ChevronRight size={12} aria-hidden="true" className={styles.inspectorMutedIcon} />
                </button>
              ))}
            </div>
          )}
        </UIInspectorSection>

        <UIInspectorSection
          title={t('inspector.section.outputs')}
          badge={outputCount > 0 ? outputCount : undefined}
          collapsible
          defaultOpen={outputCount > 0}
          action={
            !isVisualReadOnly ? (
              <button
                type="button"
                className={styles.sectionLinkBtn}
                onClick={() => setOutputFormOpen((prev) => !prev)}
                data-testid="toggle-add-output-btn"
              >
                {outputFormOpen ? (
                  t('save.close')
                ) : (
                  <>
                    <Plus size={11} aria-hidden="true" />
                    <span>{t('inspector.field.addOutput')}</span>
                  </>
                )}
              </button>
            ) : undefined
          }
        >
          {outputCount === 0 && !outputFormOpen && (
            <span className={styles.fieldHint}>{t('inspector.hint.outputsEmpty')}</span>
          )}
          {Object.entries(currentOutputs).map(([key, value]) => {
            const source = typeof value === 'string' ? value : value.source;
            const isEditing = editingOutputKey === key;
            return isEditing ? (
              <div key={key} className={styles.inspectorInsetBox}>
                <div className={styles.inputMono} style={{ fontSize: 11, fontWeight: 600 }}>
                  {key}
                </div>
                <UIInput
                  size="sm"
                  className={styles.inputMono}
                  value={editingOutputSource}
                  disabled={isVisualReadOnly}
                  onChange={(val) => setEditingOutputSource(val)}
                />
                <div className={styles.inlineActions}>
                  <UIButton
                    size="sm"
                    variant="primary"
                    disabled={!editingOutputSource.trim()}
                    onClick={() => handleSaveEditedOutput(key)}
                  >
                    {t('header.save')}
                  </UIButton>
                  <UIButton size="sm" onClick={() => setEditingOutputKey(null)}>
                    {t('save.close')}
                  </UIButton>
                </div>
              </div>
            ) : (
              <div key={key} className={styles.outputRow}>
                <button
                  type="button"
                  className={styles.outputRowMain}
                  disabled={isVisualReadOnly}
                  onClick={() => {
                    setEditingOutputKey(key);
                    setEditingOutputSource(source);
                  }}
                >
                  <span className={styles.inputMono} style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                    {key}
                  </span>
                  <span className={styles.stepSublabel}>{source}</span>
                </button>
                <button
                  type="button"
                  className={styles.inspectorIconDangerBtn}
                  disabled={isVisualReadOnly}
                  aria-label={`${t('inspector.field.remove')} ${key}`}
                  onClick={() => handleRemoveOutput(key)}
                >
                  <Trash2 size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })}

          {outputFormOpen && (
            <div className={styles.inspectorInsetBox}>
              <UIInput
                size="sm"
                className={styles.inputMono}
                placeholder={t('inspector.field.outputKey')}
                value={newOutputKey}
                disabled={isVisualReadOnly}
                onChange={(value) => setNewOutputKey(value)}
                data-testid="job-output-key-input"
              />
              <UIInput
                size="sm"
                className={styles.inputMono}
                placeholder={t('inspector.hint.outputSourcePlaceholder')}
                value={newOutputSource}
                disabled={isVisualReadOnly}
                onChange={(value) => setNewOutputSource(value)}
                data-testid="job-output-source-input"
              />
              <UIButton
                size="sm"
                icon={<Plus size={12} aria-hidden="true" />}
                disabled={isVisualReadOnly || !newOutputKey.trim() || !newOutputSource.trim()}
                onClick={() => {
                  handleAddOutput();
                  setOutputFormOpen(false);
                }}
                data-testid="job-output-add-btn"
              >
                {t('inspector.field.addOutput')}
              </UIButton>
            </div>
          )}
        </UIInspectorSection>

        {nodeIssues.length > 0 && (
          <UIInspectorSection title={t('inspector.blockingError')}>
            <UIAlert
              variant="error"
              showIcon
              message={nodeIssues.map((issue, idx) => (
                <div key={`${issue.code}-${idx}`}>{issue.message}</div>
              ))}
            />
          </UIInspectorSection>
        )}
      </UIInspectorPanel>
    );
  }

  // ── 3. Step Inspector ────────────────────────────────────────────────
  if (selectedStep) {
    const job = spec.jobs[selectedStep.jobKey];
    const step = selectedStep.spec;
    const builtinSchema = step.uses ? getBuiltinSchema(step.uses) : undefined;
    const basePath: readonly (string | number)[] = [
      'jobs',
      selectedStep.jobKey,
      'steps',
      selectedStep.index,
    ];

    const updateStepField = (field: string, value: string, coalesce = true) => {
      if (value === '') {
        onApplyPatches([{ op: 'delete_key', path: [...basePath, field] }], { coalesce });
      } else {
        onApplyPatches([{ op: 'set_scalar', path: [...basePath, field], value }], { coalesce });
      }
    };

    const updateWithField = (
      fieldName: string,
      rawValue: string | number | boolean,
      coalesce = true,
    ) => {
      if (rawValue === '') {
        onApplyPatches([{ op: 'delete_key', path: [...basePath, 'with', fieldName] }], {
          coalesce,
        });
      } else {
        onApplyPatches(
          [{ op: 'set_scalar', path: [...basePath, 'with', fieldName], value: rawValue }],
          { coalesce },
        );
      }
    };

    const hasRunShorthand = step.run !== undefined || rawStepHasRunKey;
    const runCommandValue =
      typeof step.run === 'string'
        ? step.run
        : typeof step.with?.command === 'string'
          ? step.with.command
          : '';
    const normalizedUsesRef = step.uses?.replace(/^workflow:/, '') ?? '';
    const catalogMatch =
      step.uses && !builtinSchema
        ? catalogItems.find((item) => item.id === step.uses || item.id === normalizedUsesRef)
        : undefined;
    const existingWithEntries = Object.entries(step.with ?? {});

    const insertExpressionChip = (token: string) => {
      const targetInput =
        activeInputName ??
        (hasRunShorthand ? 'run' : builtinSchema?.inputs.find((f) => f.type === 'string')?.name) ??
        'if';

      if (targetInput === 'if') {
        const current = step.if ?? '';
        updateStepField('if', current ? `${current} ${token}` : token, false);
      } else if (targetInput === 'run') {
        updateStepField('run', runCommandValue ? `${runCommandValue} ${token}` : token, false);
      } else {
        const current = step.with?.[targetInput];
        const currentStr = typeof current === 'string' ? current : '';
        updateWithField(targetInput, currentStr ? `${currentStr} ${token}` : token, false);
      }
      setVarPickerOpen(false);
    };

    const varGroups = [
      { key: 'trigger', label: t('inspector.expressionGroup.trigger'), items: availableExpressionChips.trigger },
      { key: 'inputs', label: t('inspector.expressionGroup.inputs'), items: availableExpressionChips.inputs },
      { key: 'steps', label: t('inspector.expressionGroup.steps'), items: availableExpressionChips.steps },
      { key: 'jobs', label: t('inspector.expressionGroup.jobs'), items: availableExpressionChips.jobs },
    ].filter((g) => g.items.length > 0);

    const hasAdvancedIssue = nodeIssues.some(
      (i) => i.fieldPath === 'id' || i.fieldPath === 'if',
    );

    const varPickerButton =
      varGroups.length > 0 ? (
        <UIPopover
          trigger="click"
          placement="bottomRight"
          open={varPickerOpen}
          onOpenChange={(open) => {
            setVarPickerOpen(open);
            if (!open) { setVarQuery(''); }
          }}
          content={
            <div
              className={styles.varPickerPanel}
              style={{ width: 'min(290px, 82vw)' }}
              data-testid="variable-picker-popover"
            >
              <div className={styles.varPickerSearch}>
                <UIInput
                  size="sm"
                  placeholder={isRuLabel(t) ? 'Поиск переменной…' : 'Search variables…'}
                  value={varQuery}
                  onChange={setVarQuery}
                  allowClear
                />
              </div>
              {varGroups
                .map((group) => ({
                  ...group,
                  items: varQuery.trim()
                    ? group.items.filter((chip) => chip.toLowerCase().includes(varQuery.trim().toLowerCase()))
                    : group.items,
                }))
                .filter((group) => group.items.length > 0)
                .map((group) => (
                  <div key={group.key} className={styles.varPickerGroup}>
                    <div className={styles.varPickerGroupLabel}>{group.label}</div>
                    {group.items.map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        className={styles.varPickerItem}
                        disabled={isVisualReadOnly}
                        onClick={() => insertExpressionChip(chip)}
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          }
        >
          <button
            type="button"
            className={styles.sectionIconBtn}
            aria-label={t('inspector.insertExpression')}
            title={t('inspector.insertExpression')}
            disabled={isVisualReadOnly}
            data-testid="open-variable-picker-btn"
          >
            <Braces size={12} aria-hidden="true" />
            <span>{t('inspector.insertVarShort')}</span>
          </button>
        </UIPopover>
      ) : null;

    return (
      <UIInspectorPanel
        open={inspectorOpen}
        mobileOpen={mobileOpen}
        side="right"
        defaultWidth={352}
        minWidth={300}
        maxWidth={540}
        storageKey="kb-wf-inspector-width"
        backLabel={selectedStep.jobKey}
        onBack={() => onSelectNode?.(`job:${selectedStep.jobKey}`)}
        icon={renderStepIcon(step.uses, 13)}
        title={step.name || selectedStep.stepKey}
        subtitle={selectedStep.id}
        headerActions={
          <>
            <UITooltip title={t('inspector.moveUp')}>
              <button
                type="button"
                className={styles.inspectorIconBtn}
                aria-label={t('inspector.moveUp')}
                disabled={isVisualReadOnly || selectedStep.index === 0}
                onClick={() =>
                  onApplyPatches([
                    {
                      op: 'reorder_step',
                      jobId: selectedStep.jobKey,
                      fromIndex: selectedStep.index,
                      toIndex: selectedStep.index - 1,
                    },
                  ])
                }
              >
                <ArrowUp size={13} aria-hidden="true" />
              </button>
            </UITooltip>
            <UITooltip title={t('inspector.moveDown')}>
              <button
                type="button"
                className={styles.inspectorIconBtn}
                aria-label={t('inspector.moveDown')}
                disabled={
                  isVisualReadOnly || !job || selectedStep.index >= job.steps.length - 1
                }
                onClick={() =>
                  onApplyPatches([
                    {
                      op: 'reorder_step',
                      jobId: selectedStep.jobKey,
                      fromIndex: selectedStep.index,
                      toIndex: selectedStep.index + 1,
                    },
                  ])
                }
              >
                <ArrowDown size={13} aria-hidden="true" />
              </button>
            </UITooltip>
          </>
        }
        tabs={renderInspectorTabs(true)}
        onClose={handleClose}
        closeLabel={t('save.close')}
        resizeHandleLabel={t('inspector.resizeHandle', undefined, 'Resize panel')}
        ariaLabel={t('inspector.title')}
        testId="node-inspector"
      >
        {activeTab === 'pin' ? (
          renderPinDataTab(
            selectedStep.id,
            `steps.${step.id ?? selectedStep.stepKey}.outputs`,
          )
        ) : activeTab === 'test' ? (
          renderTestTab(selectedStep)
        ) : (
          <>
            {(isVisualReadOnly || nodeIssues.length > 0) && (
              <UIInspectorSection title={t('inspector.blockingError')}>
                {isVisualReadOnly && (
                  <UIAlert variant="warning" showIcon message={t('inspector.readOnlyHint')} />
                )}
                {nodeIssues.length > 0 && (
                  <UIAlert
                    variant="error"
                    showIcon
                    testId="step-validation-errors"
                    title={t('inspector.blockingError')}
                    message={nodeIssues.map((issue, idx) => (
                      <div key={`${issue.code}-${idx}`} data-issue-code={issue.code}>
                        {issue.message}
                      </div>
                    ))}
                  />
                )}
              </UIInspectorSection>
            )}

            <UIInspectorSection title={t('inspector.section.general')}>
              <UIField label={t('inspector.field.name')}>
                <UIInput
                  size="sm"
                  value={step.name}
                  disabled={isVisualReadOnly}
                  data-testid="step-name-input"
                  onChange={(value) => updateStepField('name', value)}
                />
              </UIField>

              <UIField label={t('inspector.field.uses')}>
                <UIInput
                  size="sm"
                  className={styles.inputMono}
                  value={step.uses ?? ''}
                  disabled={isVisualReadOnly}
                  data-testid="step-uses-input"
                  onChange={(value) => updateStepField('uses', value)}
                />
              </UIField>
            </UIInspectorSection>

            <UIInspectorSection
              title={t('inspector.tabs.parameters')}
              action={
                <>
                  {varPickerButton}
                  {!isVisualReadOnly && (
                    <button
                      type="button"
                      className={styles.sectionLinkBtn}
                      onClick={() => setParamFormOpen((prev) => !prev)}
                    >
                      {paramFormOpen ? t('save.close') : `+ ${t('inspector.field.addParam')}`}
                    </button>
                  )}
                </>
              }
            >
              {hasRunShorthand && (
                <UIField label={t('inspector.field.runCommand')}>
                  <UIInputTextArea
                    size="sm"
                    className={styles.inputMono}
                    rows={4}
                    value={runCommandValue}
                    disabled={isVisualReadOnly}
                    onFocus={() => setActiveInputName('run')}
                    data-testid="step-run-input"
                    onChange={(e) => updateStepField('run', e.target.value, true)}
                  />
                </UIField>
              )}

              {builtinSchema &&
                builtinSchema.inputs.map((field) => {
                  if (
                    hasRunShorthand &&
                    builtinSchema.uses === 'builtin:shell' &&
                    field.name === 'command'
                  ) {
                    return null;
                  }
                  const rawVal = step.with?.[field.name];
                  const fieldHasError = nodeIssues.some(
                    (issue) => issue.fieldPath === `with.${field.name}`,
                  );

                  if (field.type === 'boolean') {
                    return (
                      <div key={field.name} className={styles.inspectorSwitchRow}>
                        <span className={styles.inputMono} style={{ fontSize: 12 }}>
                          {field.name}
                          {field.required ? ' *' : ''}
                        </span>
                        <UISwitch
                          size="small"
                          checked={Boolean(rawVal)}
                          disabled={isVisualReadOnly}
                          data-testid={`step-with-${field.name}`}
                          onChange={(checked) => updateWithField(field.name, checked, false)}
                        />
                      </div>
                    );
                  }

                  if (field.type === 'number') {
                    const isDurationMs = field.name.endsWith('Ms') && typeof rawVal === 'number';
                    if (isDurationMs || field.name === 'timeoutMs' || field.name === 'lookbackMs') {
                      const split = typeof rawVal === 'number' && Number.isFinite(rawVal)
                        ? splitDurationMs(rawVal)
                        : { value: '', unit: 'm' as DurationUnit };
                      const ru = isRuLabel(t);
                      const unitOptions = [
                        { label: ru ? 'мс' : 'ms', value: 'ms' },
                        { label: ru ? 'с' : 's', value: 's' },
                        { label: ru ? 'мин' : 'min', value: 'm' },
                        { label: ru ? 'ч' : 'h', value: 'h' },
                      ];
                      return (
                        <UIField
                          key={field.name}
                          label={humanizeParamLabel(field.name, field.required, t)}
                        >
                          <div className={styles.durationControl} title={field.name}>
                            <UIInput
                              size="sm"
                              type="number"
                              className={styles.inputMono}
                              status={fieldHasError ? 'error' : undefined}
                              value={split.value === '' ? '' : String(split.value)}
                              disabled={isVisualReadOnly}
                              data-testid={`step-with-${field.name}`}
                              onChange={(value) => {
                                if (value === '') {
                                  updateWithField(field.name, '', true);
                                  return;
                                }
                                const parsed = Number(value);
                                if (!Number.isNaN(parsed) && parsed >= 0) {
                                  updateWithField(
                                    field.name,
                                    Math.round(parsed * DURATION_MULTIPLIER[split.unit]),
                                    true,
                                  );
                                }
                              }}
                            />
                            <UISelect
                              size="small"
                              disabled={isVisualReadOnly}
                              value={split.unit}
                              options={unitOptions}
                              onChange={(nextUnit) => {
                                const unit = nextUnit as DurationUnit;
                                const baseVal = split.value === '' ? 1 : Number(split.value);
                                updateWithField(
                                  field.name,
                                  Math.round(baseVal * DURATION_MULTIPLIER[unit]),
                                  true,
                                );
                              }}
                            />
                          </div>
                        </UIField>
                      );
                    }
                    return (
                      <UIField key={field.name} label={humanizeParamLabel(field.name, field.required, t)}>
                        <UIInput
                          size="sm"
                          type="number"
                          className={styles.inputMono}
                          status={fieldHasError ? 'error' : undefined}
                          value={typeof rawVal === 'number' ? String(rawVal) : ''}
                          disabled={isVisualReadOnly}
                          data-testid={`step-with-${field.name}`}
                          onChange={(value) => {
                            if (value === '') {
                              updateWithField(field.name, '', true);
                              return;
                            }
                            const parsed = Number(value);
                            if (!Number.isNaN(parsed)) {
                              updateWithField(field.name, parsed, true);
                            }
                          }}
                        />
                      </UIField>
                    );
                  }

                  const enumOpts = ENUM_PARAM_OPTIONS[field.name];
                  if (enumOpts) {
                    const ru = isRuLabel(t);
                    return (
                      <UIField key={field.name} label={humanizeParamLabel(field.name, field.required, t)}>
                        <UISelect
                          size="small"
                          style={{ width: '100%' }}
                          disabled={isVisualReadOnly}
                          value={typeof rawVal === 'string' && rawVal ? rawVal : enumOpts[0]!.value}
                          options={enumOpts.map((opt) => ({
                            value: opt.value,
                            label: ru ? opt.ru : opt.en,
                          }))}
                          data-testid={`step-with-${field.name}`}
                          onChange={(value) => updateWithField(field.name, String(Array.isArray(value) ? (value[0] ?? '') : value), true)}
                        />
                      </UIField>
                    );
                  }

                  if (builtinSchema.uses === 'builtin:shell' && field.name === 'command') {
                    return (
                      <UIField key={field.name} label={humanizeParamLabel(field.name, field.required, t)}>
                        <UIInputTextArea
                          size="sm"
                          rows={3}
                          className={styles.inputMono}
                          status={fieldHasError ? 'error' : undefined}
                          value={typeof rawVal === 'string' ? rawVal : ''}
                          placeholder={t(field.descriptionKey)}
                          disabled={isVisualReadOnly}
                          aria-invalid={fieldHasError ? 'true' : undefined}
                          onFocus={() => setActiveInputName(field.name)}
                          data-testid={`step-with-${field.name}`}
                          onChange={(e) => updateWithField(field.name, e.target.value, true)}
                        />
                      </UIField>
                    );
                  }

                  return (
                    <UIField key={field.name} label={humanizeParamLabel(field.name, field.required, t)}>
                      <UIInput
                        size="sm"
                        className={styles.inputMono}
                        status={fieldHasError ? 'error' : undefined}
                        value={
                          typeof rawVal === 'string'
                            ? rawVal
                            : rawVal !== undefined
                              ? JSON.stringify(rawVal)
                              : ''
                        }
                        placeholder={t(field.descriptionKey)}
                        disabled={isVisualReadOnly}
                        aria-invalid={fieldHasError ? 'true' : undefined}
                        onFocus={() => setActiveInputName(field.name)}
                        data-testid={`step-with-${field.name}`}
                        onChange={(value) => updateWithField(field.name, value, true)}
                      />
                    </UIField>
                  );
                })}

              {!builtinSchema &&
                catalogMatch?.inputs &&
                Object.entries(catalogMatch.inputs).map(([inputKey, inputSpec]) => {
                  const rawVal = step.with?.[inputKey];
                  return (
                    <UIField key={inputKey} label={`${inputKey}${inputSpec.required ? ' *' : ''}`}>
                      <UIInput
                        size="sm"
                        className={styles.inputMono}
                        value={
                          typeof rawVal === 'string'
                            ? rawVal
                            : rawVal !== undefined
                              ? JSON.stringify(rawVal)
                              : ''
                        }
                        placeholder={inputSpec.description ?? ''}
                        disabled={isVisualReadOnly}
                        onFocus={() => setActiveInputName(inputKey)}
                        data-testid={`step-with-${inputKey}`}
                        onChange={(value) => updateWithField(inputKey, value, true)}
                      />
                    </UIField>
                  );
                })}

              {!builtinSchema &&
                existingWithEntries
                  .filter(([k]) => !(catalogMatch?.inputs && k in catalogMatch.inputs))
                  .map(([k, v]) => (
                    <div key={k} className={styles.fieldGroup}>
                      <span className={styles.fieldLabel}>
                        <span className={styles.inputMono}>{k}</span>
                        <button
                          type="button"
                          className={styles.inspectorIconDangerBtn}
                          disabled={isVisualReadOnly}
                          aria-label={`${t('inspector.field.remove')} ${k}`}
                          onClick={() => updateWithField(k, '', false)}
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      </span>
                      <UIInput
                        size="sm"
                        className={styles.inputMono}
                        value={typeof v === 'string' ? v : JSON.stringify(v)}
                        disabled={isVisualReadOnly}
                        onFocus={() => setActiveInputName(k)}
                        onChange={(value) => updateWithField(k, value, true)}
                      />
                    </div>
                  ))}

              {paramFormOpen && (
                <div className={styles.inspectorInsetBox}>
                  <div className={styles.inlineActions}>
                    <UIInput
                      size="sm"
                      className={styles.inputMono}
                      placeholder={t('inspector.field.paramKey')}
                      value={newWithKey}
                      disabled={isVisualReadOnly}
                      onChange={(value) => setNewWithKey(value)}
                    />
                    <UIInput
                      size="sm"
                      className={styles.inputMono}
                      placeholder={t('inspector.field.paramValue')}
                      value={newWithValue}
                      disabled={isVisualReadOnly}
                      onChange={(value) => setNewWithValue(value)}
                    />
                  </div>
                  <UIButton
                    size="sm"
                    icon={<Plus size={12} aria-hidden="true" />}
                    disabled={isVisualReadOnly || !newWithKey.trim()}
                    onClick={() => {
                      updateWithField(newWithKey.trim(), newWithValue, false);
                      setNewWithKey('');
                      setNewWithValue('');
                      setParamFormOpen(false);
                    }}
                  >
                    {t('inspector.field.addParam')}
                  </UIButton>
                </div>
              )}
            </UIInspectorSection>

            <UIInspectorSection
              title={t('inspector.section.advanced')}
              badge={step.if ? 'if' : undefined}
              collapsible
              defaultOpen={Boolean(step.if) || hasAdvancedIssue}
              testId="inspector-advanced-section"
            >
              <UIField label={t('inspector.field.id')} hint={t('inspector.hint.stepId')}>
                <UIInput
                  size="sm"
                  className={styles.inputMono}
                  value={step.id ?? ''}
                  disabled={isVisualReadOnly}
                  data-testid="step-id-input"
                  onChange={(value) => updateStepField('id', value)}
                />
              </UIField>

              <UIField label={t('inspector.field.if')} hint={t('inspector.hint.condition')}>
                <UIInput
                  size="sm"
                  className={styles.inputMono}
                  value={step.if ?? ''}
                  disabled={isVisualReadOnly}
                  onFocus={() => setActiveInputName('if')}
                  data-testid="step-if-input"
                  onChange={(value) => updateStepField('if', value)}
                />
              </UIField>
            </UIInspectorSection>

            <div className={styles.inspectorFooterDanger}>
              <UIButton
                size="sm"
                danger
                icon={<Trash2 size={13} aria-hidden="true" />}
                disabled={isVisualReadOnly || !job || job.steps.length <= 1}
                onClick={() =>
                  onApplyPatches([
                    {
                      op: 'remove_step',
                      jobId: selectedStep.jobKey,
                      stepIndex: selectedStep.index,
                    },
                  ])
                }
              >
                {t('inspector.removeStep')}
              </UIButton>
            </div>
          </>
        )}
      </UIInspectorPanel>
    );
  }

  // ── 4. Default Workflow Summary Inspector ────────────────────────────
  const hasTriggerReady = spec.on.manual === true || externalTriggerCount > 0;
  const totalJobs = Object.keys(spec.jobs).length;
  const totalSteps = Object.values(spec.jobs).reduce((sum, j) => sum + j.steps.length, 0);
  const errorIssueCount = validationIssues.filter((i) => i.severity === 'error').length;
  const hasStepsReady = totalJobs > 0 && totalSteps > 0;
  const hasValidationReady = errorIssueCount === 0;

  return (
    <UIInspectorPanel
      open={inspectorOpen}
      mobileOpen={mobileOpen}
      side="right"
      defaultWidth={352}
      minWidth={300}
      maxWidth={540}
      storageKey="kb-wf-inspector-width"
      icon={<Workflow size={13} aria-hidden="true" />}
      title={t('inspector.workflowSummary')}
      subtitle={`${spec.name} · v${spec.version}`}
      onClose={handleClose}
      closeLabel={t('save.close')}
      resizeHandleLabel={t('inspector.resizeHandle', undefined, 'Resize panel')}
      ariaLabel={t('inspector.title')}
      testId="node-inspector"
      footer={
        sourceProvenance ? (
          <div className={styles.provenanceFooter} data-testid="inspector-source-provenance">
            {sourceProvenance}
          </div>
        ) : undefined
      }
    >
      <UIInspectorSection
        title={t('readiness.title')}
        testId="workflow-readiness-checklist"
      >
        <button
          type="button"
          className={styles.readinessItem}
          onClick={() => onSelectNode?.('trigger')}
        >
          {hasTriggerReady ? (
            <CheckCircle2 size={14} aria-hidden="true" className={styles.textSuccess} />
          ) : (
            <Circle size={14} aria-hidden="true" className={styles.textWarning} />
          )}
          <div className={styles.readinessItemText}>
            <span className={styles.readinessItemLabel}>{t('readiness.trigger')}</span>
            <span className={styles.fieldHint}>
              {hasTriggerReady
                ? t('readiness.triggerReady')
                : t('readiness.triggerMissing')}
            </span>
          </div>
        </button>

        <div className={styles.readinessItem}>
          {hasStepsReady ? (
            <CheckCircle2 size={14} aria-hidden="true" className={styles.textSuccess} />
          ) : (
            <Circle size={14} aria-hidden="true" className={styles.textWarning} />
          )}
          <div className={styles.readinessItemText}>
            <span className={styles.readinessItemLabel}>{t('readiness.structure')}</span>
            <span className={styles.fieldHint}>
              {t('readiness.structureDetail', { jobs: totalJobs, steps: totalSteps })}
            </span>
          </div>
        </div>

        <div className={styles.readinessItem}>
          {hasValidationReady ? (
            <CheckCircle2 size={14} aria-hidden="true" className={styles.textSuccess} />
          ) : (
            <AlertCircle size={14} aria-hidden="true" style={{ color: 'var(--error, #ef4444)' }} />
          )}
          <div className={styles.readinessItemText}>
            <span className={styles.readinessItemLabel}>{t('readiness.validation')}</span>
            <span className={styles.fieldHint}>
              {hasValidationReady
                ? t('readiness.validationClean')
                : t('readiness.validationErrors', { count: errorIssueCount })}
            </span>
          </div>
        </div>
      </UIInspectorSection>

      <UIInspectorSection title={t('inspector.section.general')}>
        <UIField label={t('inspector.field.workflowName')}>
          <UIInput
            size="sm"
            value={workflowNameDraft}
            disabled={isVisualReadOnly}
            data-testid="workflow-name-input"
            onChange={(nextVal) => {
              setWorkflowNameDraft(nextVal);
              if (nextVal.trim().length > 0) {
                onApplyPatches([{ op: 'set_scalar', path: ['name'], value: nextVal }], {
                  coalesce: true,
                });
              }
            }}
            onBlur={() => {
              if (workflowNameDraft.trim().length === 0) {
                setWorkflowNameDraft(spec.name);
              }
            }}
          />
        </UIField>

        <UIField label={t('inspector.field.description')}>
          <UIInputTextArea
            size="sm"
            rows={2}
            value={spec.description ?? ''}
            disabled={isVisualReadOnly}
            data-testid="workflow-description-input"
            onChange={(e) =>
              onApplyPatches(
                e.target.value === ''
                  ? [{ op: 'delete_key', path: ['description'] }]
                  : [{ op: 'set_scalar', path: ['description'], value: e.target.value }],
                { coalesce: true },
              )
            }
          />
        </UIField>

        {spec.on.manual === false && externalTriggerCount === 0 && (
          <UIAlert
            variant="warning"
            showIcon
            message={t('inspector.noActiveTriggersNotice')}
          />
        )}
      </UIInspectorSection>

      <UIInspectorSection title={t('save.permissionsTitle')} collapsible defaultOpen={false}>
        {derivedPermissions.usesShell && (
          <div className={styles.permissionBullet}>• {t('save.permissionsShell')}</div>
        )}
        {derivedPermissions.usesWorkspacePatch && (
          <div className={styles.permissionBullet}>• {t('save.permissionsWorkspacePatch')}</div>
        )}
        {derivedPermissions.usesApproval && (
          <div className={styles.permissionBullet}>• {t('save.permissionsApproval')}</div>
        )}
        {derivedPermissions.usesWaitEvent && (
          <div className={styles.permissionBullet}>• {t('save.permissionsWaitEvent')}</div>
        )}
        {derivedPermissions.secrets.length > 0 && (
          <div className={styles.stepSublabel}>
            • {t('save.permissionsSecrets', { list: derivedPermissions.secrets.join(', ') })}
          </div>
        )}
        {derivedPermissions.plugins.length > 0 && (
          <div className={styles.stepSublabel}>
            • {t('save.permissionsPlugins', { list: derivedPermissions.plugins.join(', ') })}
          </div>
        )}
      </UIInspectorSection>

      {validationIssues.length > 0 && (
        <UIInspectorSection title={t('inspector.validationIssues', { count: validationIssues.length })}>
          <UIAlert
            variant="error"
            showIcon
            message={validationIssues.map((issue, idx) => (
              <div key={`${issue.code}-${idx}`}>{issue.message}</div>
            ))}
          />
        </UIInspectorSection>
      )}
    </UIInspectorPanel>
  );
};
