import React, { useEffect, useMemo, useState } from 'react';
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
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Copy,
  ExternalLink,
  FlaskConical,
  Info,
  Lock,
  Pin,
  Play,
  Plus,
  Trash2,
  X,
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
  isVisualReadOnly: boolean;
  catalogItems?: readonly CatalogWorkflowEntry[];
  pinsByNodeKey?: Readonly<Record<string, PinDataRecordWire>>;
  testResultsByNodeId?: Readonly<Record<string, TestStepResponse>>;
  testErrorsByNodeId?: Readonly<Record<string, string>>;
  testingNodeId?: string | null;
  sourceProvenance?: string;
  inspectorOpen?: boolean;
  mobileOpen?: boolean;
  t: TranslateFn;
  onCloseMobile?: () => void;
  onSelectNode?: (nodeId: string | null) => void;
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
    if (builtin.testBehavior === 'sandbox_required') return 'sandbox_required';
    if (builtin.testBehavior === 'pure') return 'pure';
    if (builtin.testBehavior === 'synthetic_decision') return 'synthetic_decision';
  }
  return 'simulated';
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
      if (out.length >= 12) return;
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
  isVisualReadOnly,
  catalogItems = [],
  pinsByNodeKey = {},
  testResultsByNodeId = {},
  testErrorsByNodeId = {},
  testingNodeId = null,
  sourceProvenance,
  inspectorOpen = true,
  mobileOpen = false,
  t,
  onCloseMobile,
  onSelectNode,
  onNavigateTriggers,
  onApplyPatches,
  onRemoveJob,
  onSavePin,
  onDeletePin,
  onTestStep,
}) => {
  const [activeTab, setActiveTab] = useState<InspectorTab>('config');
  const [outputFormOpen, setOutputFormOpen] = useState(false);
  const [paramFormOpen, setParamFormOpen] = useState(false);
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
  const [copiedChip, setCopiedChip] = useState<string | null>(null);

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

  const rawStepHasRunKey = useMemo(() => {
    if (!rawYaml || !selectedStep) return false;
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
    setTestInputError(null);
  }, [activePinKey, activePin?.pinId, activePin?.ttl]); // eslint-disable-line react-hooks/exhaustive-deps

  const availableExpressionChips = useMemo(() => {
    if (!spec || !selectedStep) {
      return { trigger: [] as string[], inputs: [] as string[], steps: [] as string[], jobs: [] as string[] };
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

  const copyExpressionChip = async (chip: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(chip);
      }
    } catch {
      // Clipboard API may be unavailable in headless tests
    }
    setCopiedChip(chip);
    window.setTimeout(() => {
      setCopiedChip((prev) => (prev === chip ? null : prev));
    }, 1500);
  };

  const renderPinDataTab = (nodeKey: string, expressionPrefix: string) => {
    const redactedEntries = activePin ? extractRedactedFields(activePin.payload) : [];
    const pinPaths: string[] = [];
    if (activePin) {
      extractLeafExpressionPaths(activePin.payload, '', pinPaths);
    }

    const handleSavePinClick = () => {
      try {
        const parsed = JSON.parse(pinJsonText) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setPinError(t('pin.errorObject'));
          return;
        }
        setPinError(null);
        void onSavePin?.(nodeKey, parsed as Record<string, unknown>, pinTtl);
      } catch {
        setPinError(t('pin.errorJson'));
      }
    };

    return (
      <div className={styles.inspectorBody} data-testid="pin-data-tab">
        {!activePin && (
          <div className={styles.calloutInfo}>
            <Info size={13} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{t('pin.introHint')}</span>
          </div>
        )}
        {activePin?.stale && (
          <div className={styles.noticeBox} role="status" data-testid="pin-drift-warning">
            <AlertTriangle size={13} aria-hidden="true" />
            <div>
              <strong>{t('pin.driftTitle')}</strong>
            </div>
          </div>
        )}

        {activePin && (
          <div className={styles.pinMetaRow}>
            <span className={styles.metaBadge} data-testid="pin-scope-badge">
              <Lock size={10} aria-hidden="true" />
              {activePin.scope === 'project' ? t('pin.scopeShared') : t('pin.scopePrivate')}
            </span>
            <span className={styles.metaBadge} data-testid="pin-ttl-badge">
              {t(`pin.ttl.${activePin.ttl}`, undefined, activePin.ttl)}
            </span>
            {activePin.sourceKind === 'fixture' && (
              <span className={styles.metaBadgeMuted}>{t('pin.fixtureBadge')}</span>
            )}
            {activePin.truncated && (
              <span className={styles.metaBadgeMuted}>{t('pin.truncated')}</span>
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

        <label className={styles.fieldGroup}>
          <span className={styles.fieldLabel}>{t('pin.ttlLabel')}</span>
          <select
            className={styles.select}
            value={pinTtl}
            onChange={(e) => setPinTtl(e.target.value as PinDataTtl)}
            data-testid="pin-ttl-select"
          >
            <option value="session">{t('pin.ttl.session')}</option>
            <option value="24h">{t('pin.ttl.24h')}</option>
            <option value="7d">{t('pin.ttl.7d')}</option>
          </select>
        </label>

        <label className={styles.fieldGroup}>
          <span className={styles.fieldLabel}>{t('pin.jsonLabel')}</span>
          <textarea
            className={`${styles.textarea} ${styles.inputMono}`}
            rows={7}
            value={pinJsonText}
            onChange={(e) => setPinJsonText(e.target.value)}
            placeholder='{"repository": {"full_name": "kb-labs/core"}}'
            data-testid="pin-json-textarea"
          />
        </label>

        {pinError && (
          <div className={styles.errorBox} role="alert">
            {pinError}
          </div>
        )}

        <div className={styles.pinActionRow}>
          <button
            type="button"
            className={styles.toolBtn}
            onClick={handleSavePinClick}
            data-testid="pin-save-btn"
          >
            <Pin size={12} aria-hidden="true" />
            {t('pin.save')}
          </button>
          {activePin && (
            <button
              type="button"
              className={styles.toolBtn}
              onClick={() => void onDeletePin?.(nodeKey)}
              data-testid="pin-delete-btn"
            >
              <Trash2 size={12} aria-hidden="true" />
              {t('pin.delete')}
            </button>
          )}
        </div>

        {pinPaths.length > 0 && (
          <div className={styles.fieldGroup} data-testid="pin-expression-chips">
            <span className={styles.fieldLabel}>{t('pin.copyChipLabel')}</span>
            <div className={styles.chipBar}>
              {pinPaths.map((leafPath) => {
                const expr = `\${{ ${expressionPrefix}.${leafPath} }}`;
                const isCopied = copiedChip === expr;
                return (
                  <button
                    key={expr}
                    type="button"
                    className={styles.exprChip}
                    onClick={() => void copyExpressionChip(expr)}
                    data-testid={`pin-chip-${leafPath}`}
                  >
                    {isCopied ? <Check size={10} aria-hidden="true" /> : <Copy size={10} aria-hidden="true" />}{' '}
                    {expr}
                  </button>
                );
              })}
            </div>
          </div>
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
      <div className={styles.inspectorBody} data-testid="test-step-tab">
        <div className={styles.calloutInfo}>
          <Info size={13} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{t('test.introHint')}</span>
        </div>
        <div className={styles.testHeaderRow}>
          <span
            className={styles.containmentBadge}
            data-testid="test-containment-badge"
            data-containment={effectiveContainment}
          >
            <FlaskConical size={11} aria-hidden="true" />
            {t(`test.containment.${effectiveContainment}`)}
          </span>
          <span className={styles.upstreamZeroBadge} data-testid="test-upstream-zero">
            {t('test.upstreamExecuted', {
              count: result?.upstreamExecutedCount ?? 0,
            })}
          </span>
        </div>

        {isApproval && (
          <label className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>{t('test.syntheticApprovalLabel')}</span>
            <select
              className={styles.select}
              value={syntheticApproval}
              onChange={(e) =>
                setSyntheticApproval(e.target.value as 'approved' | 'rejected')
              }
              data-testid="test-synthetic-approval-select"
            >
              <option value="approved">{t('test.approvalApproved')}</option>
              <option value="rejected">{t('test.approvalRejected')}</option>
            </select>
          </label>
        )}

        {isWaitEvent && (
          <label className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>{t('test.syntheticEventLabel')}</span>
            <textarea
              className={`${styles.textarea} ${styles.inputMono}`}
              rows={4}
              value={syntheticEventText}
              onChange={(e) => setSyntheticEventText(e.target.value)}
              data-testid="test-synthetic-event-input"
            />
          </label>
        )}

        {testInputError && (
          <div className={styles.errorBox} role="alert">
            {testInputError}
          </div>
        )}

        <button
          type="button"
          className={styles.toolBtn}
          disabled={isTesting}
          onClick={handleRunTest}
          data-testid="test-this-step-btn"
        >
          <Play size={12} aria-hidden="true" />
          {isTesting ? t('test.running') : t('test.runButton')}
        </button>

        {testError && (
          <div className={styles.errorBox} role="alert" data-testid="test-step-error">
            {testError}
          </div>
        )}

        {result && (
          <div className={styles.fieldGroup} data-testid="test-step-output">
            <div className={styles.fieldLabel}>
              <span>{t('test.outputTitle')}</span>
              <span className={styles.stepKindLabel}>{result.durationMs}ms</span>
            </div>
            {result.status === 'sandbox_required' ? (
              <div className={styles.calloutInfo} data-testid="test-sandbox-guidance">
                <Info size={14} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <strong>{t('test.sandboxGuidanceTitle')}</strong>
                  <span>{t('test.sandboxGuidanceBody')}</span>
                  <button
                    type="button"
                    className={styles.toolBtn}
                    style={{ alignSelf: 'flex-start' }}
                    onClick={() => setActiveTab('pin')}
                  >
                    <Pin size={12} aria-hidden="true" />
                    {t('test.goToPinData')}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <pre className={styles.diffPre}>
                  {JSON.stringify(result.output, null, 2)}
                </pre>
                {result.message && (
                  <div className={styles.noticeBox}>{result.message}</div>
                )}
              </>
            )}
            {result.status !== 'sandbox_required' && result.logs.length > 0 && (
              <div className={styles.noticeBox}>
                {result.logs.map((line, idx) => (
                  <div key={idx}>{line}</div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderInspectorTabs = (showTestTab: boolean) => (
    <div
      role="tablist"
      aria-label={t('inspector.tabsAria')}
      className={styles.inspectorTabs}
    >
      {(
        [
          ['config', 'inspector.tabs.config'],
          ['pin', 'inspector.tabs.pinData'],
          ...(showTestTab ? ([['test', 'inspector.tabs.test']] as const) : []),
        ] as const
      ).map(([tabId, labelKey]) => {
        const active = activeTab === tabId || (!showTestTab && activeTab === 'test' && tabId === 'config');
        return (
          <button
            key={tabId}
            type="button"
            role="tab"
            aria-selected={active}
            className={`${styles.inspectorTabBtn} ${active ? styles.inspectorTabBtnActive : ''}`}
            onClick={() => setActiveTab(tabId)}
            data-testid={`inspector-tab-${tabId}`}
          >
            {t(labelKey)}
          </button>
        );
      })}
    </div>
  );

  const asideClass = `${styles.inspector} ${!inspectorOpen ? styles.inspectorCollapsed : ''} ${mobileOpen ? styles.inspectorMobileOpen : ''}`;

  const renderHeader = (title: string, subtitle?: string) => (
    <div className={styles.inspectorHeader}>
      <div className={styles.inspectorHeaderTop}>
        <div>
          <div className={styles.inspectorTitle}>{title}</div>
          {subtitle && <div className={styles.inspectorSubtitle}>{subtitle}</div>}
        </div>
        {onCloseMobile && (
          <button
            type="button"
            className={`${styles.toolBtn} ${styles.mobileOnlyBtn}`}
            aria-label={t('save.close')}
            onClick={onCloseMobile}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );

  if (!spec) {
    return (
      <aside className={asideClass} aria-label={t('inspector.title')} data-testid="node-inspector">
        {renderHeader(t('inspector.workflowSummary'))}
        <div className={styles.inspectorBody}>
          {sourceProvenance && (
            <div className={styles.provenancePill} data-testid="inspector-source-provenance">
              {sourceProvenance}
            </div>
          )}
          {isVisualReadOnly && <div className={styles.noticeBox}>{t('inspector.readOnlyHint')}</div>}
        </div>
      </aside>
    );
  }

  // ── 1. Trigger Inspector ─────────────────────────────────────────────
  if (selectedNodeId === 'trigger') {
    const manualEnabled = spec.on.manual === true;
    const noActiveTriggers = !manualEnabled && externalTriggerCount === 0;

    return (
      <aside className={asideClass} aria-label={t('inspector.title')} data-testid="node-inspector">
        {renderHeader(t('inspector.triggerConfig'), t('inspector.triggerSubtitle'))}
        {renderInspectorTabs(false)}
        {activeTab === 'pin' ? (
          renderPinDataTab('trigger', 'trigger.data')
        ) : (
          <div className={styles.inspectorBody}>
            {isVisualReadOnly && <div className={styles.noticeBox}>{t('inspector.readOnlyHint')}</div>}

            <div className={styles.fieldGroup}>
              <label className={styles.layerRow} style={{ color: 'var(--text-primary, #f4f4f5)' }}>
                <span>{t('inspector.field.manualTrigger')}</span>
                <input
                  type="checkbox"
                  className={styles.monoCheckbox}
                  checked={manualEnabled}
                  disabled={isVisualReadOnly}
                  data-testid="trigger-manual-toggle"
                  onChange={(e) =>
                    onApplyPatches([{ op: 'set_on_manual', enabled: e.target.checked }])
                  }
                />
              </label>
              <span className={styles.fieldHint}>{t('inspector.hint.manualTrigger')}</span>
            </div>

            {noActiveTriggers && (
              <div className={styles.noticeBox} role="status" data-testid="no-active-triggers-notice">
                {t('inspector.noActiveTriggersNotice')}
              </div>
            )}

            <div className={styles.fieldGroup}>
              <div className={styles.fieldLabel}>{t('inspector.connectedTriggersTitle')}</div>
              {workflowTriggers.length === 0 && workflowCrons.length === 0 ? (
                <div className={styles.calloutInfo} data-testid="trigger-empty-guidance">
                  <Zap size={14} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span>{t('inspector.connectedTriggersEmpty')}</span>
                    {onNavigateTriggers && (
                      <button
                        type="button"
                        className={styles.toolBtn}
                        style={{ alignSelf: 'flex-start' }}
                        onClick={onNavigateTriggers}
                        data-testid="open-triggers-page-btn"
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                        {t('inspector.openTriggersPage')}
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {workflowTriggers.map((tr, i) => (
                    <div key={tr.id ?? i} className={styles.connectedRow}>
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
                    <button
                      type="button"
                      className={styles.toolBtn}
                      style={{ alignSelf: 'flex-start' }}
                      onClick={onNavigateTriggers}
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      {t('inspector.manageTriggers')}
                    </button>
                  )}
                </div>
              )}
            </div>

            {spec.inputs && Object.keys(spec.inputs).length > 0 && (
              <div className={styles.fieldGroup}>
                <div className={styles.fieldLabel}>{t('inspector.expressionGroup.inputs')}</div>
                {Object.entries(spec.inputs).map(([inputKey, field]) => (
                  <div key={inputKey} className={styles.provenancePill}>
                    <span>{inputKey}</span>
                    <span>: {field.type}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </aside>
    );
  }

  // ── 2. Job Inspector ─────────────────────────────────────────────────
  if (selectedJobKey && spec.jobs[selectedJobKey]) {
    const job = spec.jobs[selectedJobKey]!;
    const otherJobKeys = Object.keys(spec.jobs).filter((k) => k !== selectedJobKey);
    const currentNeeds = job.needs ?? [];
    const currentOutputs = job.outputs ?? {};

    const toggleNeed = (depKey: string) => {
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

    const handleRemoveOutput = (outputKey: string) => {
      const nextOutputs: Record<string, string | { source: string }> = {};
      for (const [k, v] of Object.entries(currentOutputs)) {
        if (k !== outputKey) {
          nextOutputs[k] = v;
        }
      }
      onApplyPatches([{ op: 'set_job_outputs', jobId: selectedJobKey, outputs: nextOutputs }]);
    };

    return (
      <aside className={asideClass} aria-label={t('inspector.title')} data-testid="node-inspector">
        {renderHeader(
          t('inspector.jobConfig'),
          t('inspector.jobSubtitle', { job: selectedJobKey }),
        )}

        <div className={styles.inspectorBody}>
          {isVisualReadOnly && <div className={styles.noticeBox}>{t('inspector.readOnlyHint')}</div>}

          <label className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>{t('inspector.field.runsOn')}</span>
            <select
              className={styles.select}
              value={job.runsOn}
              disabled={isVisualReadOnly}
              data-testid="job-runs-on-select"
              onChange={(e) =>
                onApplyPatches(
                  [
                    {
                      op: 'set_scalar',
                      path: ['jobs', selectedJobKey, 'runsOn'],
                      value: e.target.value,
                    },
                  ],
                  { immediateValidate: true },
                )
              }
            >
              <option value="sandbox">{t('env.sandboxOption')}</option>
              <option value="local">{t('env.localOption')}</option>
            </select>
            <span className={styles.fieldHint}>
              {job.runsOn === 'sandbox' ? t('env.sandboxHint') : t('env.localHint')}
            </span>
          </label>

          <div className={styles.fieldGroup}>
            <div className={styles.fieldLabel}>{t('inspector.field.needs')}</div>
            <span className={styles.fieldHint}>{t('inspector.hint.needs')}</span>
            {otherJobKeys.length === 0 ? (
              <div className={styles.stepSublabel}>—</div>
            ) : (
              otherJobKeys.map((depKey) => (
                <label key={depKey} className={styles.layerRow}>
                  <span className={styles.inputMono}>{depKey}</span>
                  <input
                    type="checkbox"
                    className={styles.monoCheckbox}
                    checked={currentNeeds.includes(depKey)}
                    disabled={isVisualReadOnly}
                    data-testid={`job-need-checkbox-${depKey}`}
                    onChange={() => toggleNeed(depKey)}
                  />
                </label>
              ))
            )}
          </div>

          <div className={styles.fieldGroup}>
            <div className={styles.fieldLabel}>
              <span>{t('inspector.field.outputs')}</span>
              <button
                type="button"
                className={styles.inlineLinkBtn}
                disabled={isVisualReadOnly}
                onClick={() => setOutputFormOpen((prev) => !prev)}
                data-testid="toggle-add-output-btn"
              >
                {outputFormOpen ? t('save.close') : `+ ${t('inspector.field.addOutput')}`}
              </button>
            </div>
            {Object.keys(currentOutputs).length === 0 && !outputFormOpen && (
              <span className={styles.fieldHint}>{t('inspector.hint.outputsEmpty')}</span>
            )}
            {Object.entries(currentOutputs).map(([key, value]) => {
              const source = typeof value === 'string' ? value : value.source;
              return (
                <div
                  key={key}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '6px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--border-primary, #27272a)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div className={styles.inputMono} style={{ fontSize: 12 }}>
                      {key}
                    </div>
                    <div className={styles.stepSublabel}>{source}</div>
                  </div>
                  <button
                    type="button"
                    className={styles.toolBtn}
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
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                <input
                  type="text"
                  className={`${styles.input} ${styles.inputMono}`}
                  placeholder={t('inspector.field.outputKey')}
                  value={newOutputKey}
                  disabled={isVisualReadOnly}
                  onChange={(e) => setNewOutputKey(e.target.value)}
                  data-testid="job-output-key-input"
                />
                <input
                  type="text"
                  className={`${styles.input} ${styles.inputMono}`}
                  placeholder={t('inspector.hint.outputSourcePlaceholder')}
                  value={newOutputSource}
                  disabled={isVisualReadOnly}
                  onChange={(e) => setNewOutputSource(e.target.value)}
                  data-testid="job-output-source-input"
                />
                <button
                  type="button"
                  className={styles.toolBtn}
                  disabled={isVisualReadOnly || !newOutputKey.trim() || !newOutputSource.trim()}
                  onClick={() => {
                    handleAddOutput();
                    setOutputFormOpen(false);
                  }}
                  data-testid="job-output-add-btn"
                >
                  <Plus size={12} aria-hidden="true" />
                  {t('inspector.field.addOutput')}
                </button>
              </div>
            )}
          </div>

          {nodeIssues.length > 0 && (
            <div className={styles.errorBox} role="alert">
              {nodeIssues.map((issue, idx) => (
                <div key={`${issue.code}-${idx}`}>{issue.message}</div>
              ))}
            </div>
          )}

          {onRemoveJob && (
            <button
              type="button"
              className={styles.toolBtn}
              disabled={isVisualReadOnly || Object.keys(spec.jobs).length <= 1}
              onClick={() => onRemoveJob(selectedJobKey)}
              data-testid="remove-job-btn"
            >
              <Trash2 size={12} aria-hidden="true" />
              {t('canvas.removeJob')}
            </button>
          )}
        </div>
      </aside>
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
    };

    const allChips = [
      ...availableExpressionChips.trigger,
      ...availableExpressionChips.inputs,
      ...availableExpressionChips.steps,
      ...availableExpressionChips.jobs,
    ];

    return (
      <aside className={asideClass} aria-label={t('inspector.title')} data-testid="node-inspector">
        {renderHeader(t('inspector.stepConfig'), selectedStep.id)}
        {renderInspectorTabs(true)}

        {activeTab === 'pin' ? (
          renderPinDataTab(
            selectedStep.id,
            `steps.${step.id ?? selectedStep.stepKey}.outputs`,
          )
        ) : activeTab === 'test' ? (
          renderTestTab(selectedStep)
        ) : (
          <div className={styles.inspectorBody}>
            {isVisualReadOnly && <div className={styles.noticeBox}>{t('inspector.readOnlyHint')}</div>}

            {nodeIssues.length > 0 && (
              <div className={styles.errorBox} role="alert" data-testid="step-validation-errors">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                  <AlertCircle size={14} aria-hidden="true" />
                  {t('inspector.blockingError')}
                </div>
                {nodeIssues.map((issue, idx) => (
                  <div key={`${issue.code}-${idx}`} data-issue-code={issue.code}>
                    {issue.message}
                  </div>
                ))}
              </div>
            )}

            <label className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>{t('inspector.field.name')}</span>
              <input
                type="text"
                className={styles.input}
                value={step.name}
                disabled={isVisualReadOnly}
                data-testid="step-name-input"
                onChange={(e) => updateStepField('name', e.target.value)}
              />
            </label>

            <label className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>{t('inspector.field.id')}</span>
              <input
                type="text"
                className={`${styles.input} ${styles.inputMono}`}
                value={step.id ?? ''}
                disabled={isVisualReadOnly}
                data-testid="step-id-input"
                onChange={(e) => updateStepField('id', e.target.value)}
              />
              <span className={styles.fieldHint}>{t('inspector.hint.stepId')}</span>
            </label>

            <label className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>{t('inspector.field.uses')}</span>
              <input
                type="text"
                className={`${styles.input} ${styles.inputMono}`}
                value={step.uses ?? ''}
                disabled={isVisualReadOnly}
                data-testid="step-uses-input"
                onChange={(e) => updateStepField('uses', e.target.value)}
              />
            </label>

            <label className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>{t('inspector.field.if')}</span>
              <input
                type="text"
                className={`${styles.input} ${styles.inputMono}`}
                value={step.if ?? ''}
                disabled={isVisualReadOnly}
                onFocus={() => setActiveInputName('if')}
                data-testid="step-if-input"
                onChange={(e) => updateStepField('if', e.target.value)}
              />
              <span className={styles.fieldHint}>{t('inspector.hint.condition')}</span>
            </label>

            {hasRunShorthand && (
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>{t('inspector.field.runCommand')}</span>
                <textarea
                  className={`${styles.textarea} ${styles.inputMono}`}
                  rows={4}
                  value={runCommandValue}
                  disabled={isVisualReadOnly}
                  onFocus={() => setActiveInputName('run')}
                  data-testid="step-run-input"
                  onChange={(e) => updateStepField('run', e.target.value, true)}
                />
              </label>
            )}

            {builtinSchema && builtinSchema.inputs.length > 0 && (
              <div className={styles.fieldGroup}>
                <div className={styles.fieldLabel}>
                  <span>{t('inspector.tabs.parameters')}</span>
                  <button
                    type="button"
                    className={styles.inlineLinkBtn}
                    disabled={isVisualReadOnly}
                    onClick={() => setParamFormOpen((prev) => !prev)}
                  >
                    {paramFormOpen ? t('save.close') : `+ ${t('inspector.field.addParam')}`}
                  </button>
                </div>
                {builtinSchema.inputs.map((field) => {
                  // Avoid rendering duplicate `with.command` when step uses `run: |` shorthand.
                  if (hasRunShorthand && builtinSchema.uses === 'builtin:shell' && field.name === 'command') {
                    return null;
                  }
                  const rawVal = step.with?.[field.name];
                  const fieldHasError = nodeIssues.some(
                    (issue) => issue.fieldPath === `with.${field.name}`,
                  );

                  if (field.type === 'boolean') {
                    return (
                      <label key={field.name} className={styles.layerRow}>
                        <span>
                          {field.name}
                          {field.required ? ' *' : ''}
                        </span>
                        <input
                          type="checkbox"
                          checked={Boolean(rawVal)}
                          disabled={isVisualReadOnly}
                          data-testid={`step-with-${field.name}`}
                          onChange={(e) => updateWithField(field.name, e.target.checked, false)}
                        />
                      </label>
                    );
                  }

                  if (field.type === 'number') {
                    return (
                      <label key={field.name} className={styles.fieldGroup}>
                        <span className={styles.fieldLabel}>
                          <span>
                            {field.name}
                            {field.required ? ' *' : ''}
                          </span>
                        </span>
                        <input
                          type="number"
                          className={`${styles.input} ${styles.inputMono} ${
                            fieldHasError ? styles.inputError : ''
                          }`}
                          value={typeof rawVal === 'number' ? rawVal : ''}
                          disabled={isVisualReadOnly}
                          data-testid={`step-with-${field.name}`}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isNaN(parsed)) {
                              updateWithField(field.name, parsed, true);
                            }
                          }}
                        />
                      </label>
                    );
                  }

                  if (builtinSchema.uses === 'builtin:shell' && field.name === 'command') {
                    return (
                      <label key={field.name} className={styles.fieldGroup}>
                        <span className={styles.fieldLabel}>
                          <span>
                            {field.name}
                            {field.required ? ' *' : ''}
                          </span>
                        </span>
                        <textarea
                          rows={3}
                          className={`${styles.textarea} ${styles.inputMono} ${
                            fieldHasError ? styles.inputError : ''
                          }`}
                          value={typeof rawVal === 'string' ? rawVal : ''}
                          placeholder={t(field.descriptionKey)}
                          disabled={isVisualReadOnly}
                          aria-invalid={fieldHasError ? 'true' : undefined}
                          onFocus={() => setActiveInputName(field.name)}
                          data-testid={`step-with-${field.name}`}
                          onChange={(e) => updateWithField(field.name, e.target.value, true)}
                        />
                      </label>
                    );
                  }

                  return (
                    <label key={field.name} className={styles.fieldGroup}>
                      <span className={styles.fieldLabel}>
                        <span>
                          {field.name}
                          {field.required ? ' *' : ''}
                        </span>
                      </span>
                      <input
                        type="text"
                        className={`${styles.input} ${styles.inputMono} ${
                          fieldHasError ? styles.inputError : ''
                        }`}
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
                        onChange={(e) => updateWithField(field.name, e.target.value, true)}
                      />
                    </label>
                  );
                })}
              </div>
            )}

            {!builtinSchema && (
              <div className={styles.fieldGroup}>
                <div className={styles.fieldLabel}>
                  <span>{t('inspector.tabs.parameters')}</span>
                  <button
                    type="button"
                    className={styles.inlineLinkBtn}
                    disabled={isVisualReadOnly}
                    onClick={() => setParamFormOpen((prev) => !prev)}
                  >
                    {paramFormOpen ? t('save.close') : `+ ${t('inspector.field.addParam')}`}
                  </button>
                </div>
                {catalogMatch?.inputs &&
                  Object.entries(catalogMatch.inputs).map(([inputKey, inputSpec]) => {
                    const rawVal = step.with?.[inputKey];
                    return (
                      <label key={inputKey} className={styles.fieldGroup}>
                        <span className={styles.fieldLabel}>
                          <span>
                            {inputKey}
                            {inputSpec.required ? ' *' : ''}
                          </span>
                        </span>
                        <input
                          type="text"
                          className={`${styles.input} ${styles.inputMono}`}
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
                          onChange={(e) => updateWithField(inputKey, e.target.value, true)}
                        />
                      </label>
                    );
                  })}

                {existingWithEntries
                  .filter(([k]) => !(catalogMatch?.inputs && k in catalogMatch.inputs))
                  .map(([k, v]) => (
                    <div key={k} className={styles.fieldGroup}>
                      <span className={styles.fieldLabel}>
                        <span className={styles.inputMono}>{k}</span>
                        <button
                          type="button"
                          className={styles.toolBtn}
                          style={{ height: 22, padding: '0 6px' }}
                          disabled={isVisualReadOnly}
                          aria-label={`${t('inspector.field.remove')} ${k}`}
                          onClick={() => updateWithField(k, '', false)}
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      </span>
                      <input
                        type="text"
                        className={`${styles.input} ${styles.inputMono}`}
                        value={typeof v === 'string' ? v : JSON.stringify(v)}
                        disabled={isVisualReadOnly}
                        onFocus={() => setActiveInputName(k)}
                        onChange={(e) => updateWithField(k, e.target.value, true)}
                      />
                    </div>
                  ))}

                {paramFormOpen && (
                  <>
                    <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                      <input
                        type="text"
                        className={`${styles.input} ${styles.inputMono}`}
                        placeholder={t('inspector.field.paramKey')}
                        value={newWithKey}
                        disabled={isVisualReadOnly}
                        onChange={(e) => setNewWithKey(e.target.value)}
                      />
                      <input
                        type="text"
                        className={`${styles.input} ${styles.inputMono}`}
                        placeholder={t('inspector.field.paramValue')}
                        value={newWithValue}
                        disabled={isVisualReadOnly}
                        onChange={(e) => setNewWithValue(e.target.value)}
                      />
                    </div>
                    <button
                      type="button"
                      className={styles.toolBtn}
                      disabled={isVisualReadOnly || !newWithKey.trim()}
                      onClick={() => {
                        updateWithField(newWithKey.trim(), newWithValue, false);
                        setNewWithKey('');
                        setNewWithValue('');
                        setParamFormOpen(false);
                      }}
                    >
                      <Plus size={12} aria-hidden="true" />
                      {t('inspector.field.addParam')}
                    </button>
                  </>
                )}
              </div>
            )}

            {allChips.length > 0 && (
              <div className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>{t('inspector.insertExpression')}</span>
                <div className={styles.chipBar}>
                  {allChips.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      className={styles.exprChip}
                      disabled={isVisualReadOnly}
                      onClick={() => insertExpressionChip(chip)}
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingTop: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={styles.toolBtn}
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
                <ArrowUp size={12} aria-hidden="true" />
                {t('inspector.moveUp')}
              </button>
              <button
                type="button"
                className={styles.toolBtn}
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
                <ArrowDown size={12} aria-hidden="true" />
                {t('inspector.moveDown')}
              </button>
              <button
                type="button"
                className={styles.toolBtn}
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
                <Trash2 size={12} aria-hidden="true" />
                {t('inspector.removeStep')}
              </button>
            </div>
          </div>
        )}
      </aside>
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
    <aside className={asideClass} aria-label={t('inspector.title')} data-testid="node-inspector">
      {renderHeader(t('inspector.workflowSummary'), `${spec.name} · v${spec.version}`)}

      <div className={styles.inspectorBody}>
        <section className={styles.readinessCard} aria-label={t('readiness.title')} data-testid="workflow-readiness-checklist">
          <div className={styles.readinessTitle}>{t('readiness.title')}</div>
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

          <div className={styles.readinessNextHint}>{t('readiness.nextStep')}</div>
        </section>

        <label className={styles.fieldGroup}>
          <span className={styles.fieldLabel}>{t('inspector.field.workflowName')}</span>
          <input
            type="text"
            className={styles.input}
            value={workflowNameDraft}
            disabled={isVisualReadOnly}
            data-testid="workflow-name-input"
            onChange={(e) => {
              const nextVal = e.target.value;
              setWorkflowNameDraft(nextVal);
              // Keep empty intermediate text local so clearing to rename never triggers invalid YAML lock.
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
        </label>

        <label className={styles.fieldGroup}>
          <span className={styles.fieldLabel}>{t('inspector.field.description')}</span>
          <textarea
            className={styles.textarea}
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
        </label>

        {spec.on.manual === false && externalTriggerCount === 0 && (
          <div className={styles.noticeBox} role="status">
            {t('inspector.noActiveTriggersNotice')}
          </div>
        )}

        <div className={styles.fieldGroup}>
          <div className={styles.fieldLabel}>{t('save.permissionsTitle')}</div>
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
        </div>

        {validationIssues.length > 0 && (
          <div className={styles.errorBox} role="alert">
            <div style={{ fontWeight: 600, marginBottom: 4 }}>
              {t('inspector.validationIssues', { count: validationIssues.length })}
            </div>
            {validationIssues.map((issue, idx) => (
              <div key={`${issue.code}-${idx}`}>{issue.message}</div>
            ))}
          </div>
        )}

        {sourceProvenance && (
          <div className={styles.provenanceFooter} data-testid="inspector-source-provenance">
            {sourceProvenance}
          </div>
        )}
      </div>
    </aside>
  );
};
