import React, { useEffect, useMemo, useState } from 'react';
import {
  UIAlert,
  UIButton,
  UICheckbox,
  UIField,
  UIInput,
  UIInputTextArea,
  UISelect,
  UITabs,
  UITag,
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
          <UIAlert
            variant="info"
            showIcon
            icon={<Info size={13} aria-hidden="true" />}
            message={t('pin.introHint')}
          />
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

        {pinError && <UIAlert variant="error" showIcon message={pinError} />}

        <div className={styles.pinActionRow}>
          <UIButton
            size="sm"
            icon={<Pin size={12} aria-hidden="true" />}
            onClick={handleSavePinClick}
            data-testid="pin-save-btn"
          >
            {t('pin.save')}
          </UIButton>
          {activePin && (
            <UIButton
              size="sm"
              danger
              icon={<Trash2 size={12} aria-hidden="true" />}
              onClick={() => void onDeletePin?.(nodeKey)}
              data-testid="pin-delete-btn"
            >
              {t('pin.delete')}
            </UIButton>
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
        <UIAlert
          variant="info"
          showIcon
          icon={<Info size={13} aria-hidden="true" />}
          message={t('test.introHint')}
        />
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

        {result && (
          <div className={styles.fieldGroup} data-testid="test-step-output">
            <div className={styles.fieldLabel}>
              <span>{t('test.outputTitle')}</span>
              <span className={styles.stepKindLabel}>{result.durationMs}ms</span>
            </div>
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
                <pre className={styles.diffPre}>
                  {JSON.stringify(result.output, null, 2)}
                </pre>
                {result.message && <UIAlert variant="info" message={result.message} />}
              </>
            )}
            {result.status !== 'sandbox_required' && result.logs.length > 0 && (
              <UIAlert
                variant="info"
                message={result.logs.map((line, idx) => (
                  <div key={idx}>{line}</div>
                ))}
              />
            )}
          </div>
        )}
      </div>
    );
  };

  const renderInspectorTabs = (showTestTab: boolean) => {
    const resolvedActiveKey =
      !showTestTab && activeTab === 'test' ? 'config' : activeTab;
    return (
      <div className={styles.inspectorTabsWrap}>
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
      </div>
    );
  };

  const asideClass = `${styles.inspector} ${!inspectorOpen ? styles.inspectorCollapsed : ''} ${mobileOpen ? styles.inspectorMobileOpen : ''}`;

  const renderHeader = (title: string, subtitle?: string) => (
    <div className={styles.inspectorHeader}>
      <div className={styles.inspectorHeaderTop}>
        <div>
          <div className={styles.inspectorTitle}>{title}</div>
          {subtitle && <div className={styles.inspectorSubtitle}>{subtitle}</div>}
        </div>
        {onCloseMobile && (
          <UIButton
            size="sm"
            variant="text"
            className={styles.mobileOnlyBtn}
            aria-label={t('save.close')}
            icon={<X size={14} aria-hidden="true" />}
            onClick={onCloseMobile}
          />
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
            <UITag className={styles.monoTag} data-testid="inspector-source-provenance">
              {sourceProvenance}
            </UITag>
          )}
          {isVisualReadOnly && (
            <UIAlert variant="warning" showIcon message={t('inspector.readOnlyHint')} />
          )}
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
            {isVisualReadOnly && (
              <UIAlert variant="warning" showIcon message={t('inspector.readOnlyHint')} />
            )}

            <div className={styles.fieldGroup}>
              <UICheckbox
                checked={manualEnabled}
                disabled={isVisualReadOnly}
                data-testid="trigger-manual-toggle"
                description={t('inspector.hint.manualTrigger')}
                onChange={(checked) =>
                  onApplyPatches([{ op: 'set_on_manual', enabled: checked }])
                }
              >
                {t('inspector.field.manualTrigger')}
              </UICheckbox>
            </div>

            {noActiveTriggers && (
              <UIAlert
                variant="warning"
                showIcon
                message={t('inspector.noActiveTriggersNotice')}
                testId="no-active-triggers-notice"
              />
            )}

            <div className={styles.fieldGroup}>
              <div className={styles.fieldLabel}>{t('inspector.connectedTriggersTitle')}</div>
              {workflowTriggers.length === 0 && workflowCrons.length === 0 ? (
                <UIAlert
                  variant="info"
                  showIcon
                  icon={<Zap size={14} aria-hidden="true" />}
                  testId="trigger-empty-guidance"
                  message={
                    <div className={styles.stackSm}>
                      <span>{t('inspector.connectedTriggersEmpty')}</span>
                      {onNavigateTriggers && (
                        <UIButton
                          size="sm"
                          icon={<ExternalLink size={12} aria-hidden="true" />}
                          onClick={onNavigateTriggers}
                          data-testid="open-triggers-page-btn"
                          style={{ alignSelf: 'flex-start' }}
                        >
                          {t('inspector.openTriggersPage')}
                        </UIButton>
                      )}
                    </div>
                  }
                />
              ) : (
                <div className={styles.stackSm}>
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
                    <UIButton
                      size="sm"
                      icon={<ExternalLink size={12} aria-hidden="true" />}
                      onClick={onNavigateTriggers}
                      style={{ alignSelf: 'flex-start' }}
                    >
                      {t('inspector.manageTriggers')}
                    </UIButton>
                  )}
                </div>
              )}
            </div>

            {spec.inputs && Object.keys(spec.inputs).length > 0 && (
              <div className={styles.fieldGroup}>
                <div className={styles.fieldLabel}>{t('inspector.expressionGroup.inputs')}</div>
                <div className={styles.chipBar}>
                  {Object.entries(spec.inputs).map(([inputKey, field]) => (
                    <UITag key={inputKey} className={styles.monoTag}>
                      {inputKey}: {field.type}
                    </UITag>
                  ))}
                </div>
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
          {isVisualReadOnly && (
            <UIAlert variant="warning" showIcon message={t('inspector.readOnlyHint')} />
          )}

          <UIField
            label={t('inspector.field.runsOn')}
            hint={job.runsOn === 'sandbox' ? t('env.sandboxHint') : t('env.localHint')}
          >
            <UISelect
              size="sm"
              fullWidth
              value={job.runsOn}
              disabled={isVisualReadOnly}
              data-testid="job-runs-on-select"
              options={[
                { value: 'sandbox', label: t('env.sandboxOption') },
                { value: 'local', label: t('env.localOption') },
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
          </UIField>

          <UIField label={t('inspector.field.needs')} hint={t('inspector.hint.needs')}>
            {otherJobKeys.length === 0 ? (
              <div className={styles.stepSublabel}>—</div>
            ) : (
              <div className={styles.stackSm}>
                {otherJobKeys.map((depKey) => (
                  <UICheckbox
                    key={depKey}
                    checked={currentNeeds.includes(depKey)}
                    disabled={isVisualReadOnly}
                    data-testid={`job-need-checkbox-${depKey}`}
                    onChange={() => toggleNeed(depKey)}
                  >
                    <span className={styles.inputMono}>{depKey}</span>
                  </UICheckbox>
                ))}
              </div>
            )}
          </UIField>

          <div className={styles.fieldGroup}>
            <div className={styles.fieldLabel}>
              <span>{t('inspector.field.outputs')}</span>
              <UIButton
                size="sm"
                variant="link"
                disabled={isVisualReadOnly}
                onClick={() => setOutputFormOpen((prev) => !prev)}
                data-testid="toggle-add-output-btn"
              >
                {outputFormOpen ? t('save.close') : `+ ${t('inspector.field.addOutput')}`}
              </UIButton>
            </div>
            {Object.keys(currentOutputs).length === 0 && !outputFormOpen && (
              <span className={styles.fieldHint}>{t('inspector.hint.outputsEmpty')}</span>
            )}
            {Object.entries(currentOutputs).map(([key, value]) => {
              const source = typeof value === 'string' ? value : value.source;
              return (
                <div key={key} className={styles.progressStepRow}>
                  <div style={{ minWidth: 0 }}>
                    <div className={styles.inputMono} style={{ fontSize: 12 }}>
                      {key}
                    </div>
                    <div className={styles.stepSublabel}>{source}</div>
                  </div>
                  <UIButton
                    size="sm"
                    variant="text"
                    danger
                    disabled={isVisualReadOnly}
                    aria-label={`${t('inspector.field.remove')} ${key}`}
                    icon={<Trash2 size={12} aria-hidden="true" />}
                    onClick={() => handleRemoveOutput(key)}
                  />
                </div>
              );
            })}

            {outputFormOpen && (
              <div className={styles.stackSm} style={{ marginTop: 4 }}>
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
          </div>

          {nodeIssues.length > 0 && (
            <UIAlert
              variant="error"
              showIcon
              message={nodeIssues.map((issue, idx) => (
                <div key={`${issue.code}-${idx}`}>{issue.message}</div>
              ))}
            />
          )}

          {onRemoveJob && (
            <UIButton
              size="sm"
              danger
              icon={<Trash2 size={12} aria-hidden="true" />}
              disabled={isVisualReadOnly || Object.keys(spec.jobs).length <= 1}
              onClick={() => onRemoveJob(selectedJobKey)}
              data-testid="remove-job-btn"
            >
              {t('canvas.removeJob')}
            </UIButton>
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

            <UIField label={t('inspector.field.name')}>
              <UIInput
                size="sm"
                value={step.name}
                disabled={isVisualReadOnly}
                data-testid="step-name-input"
                onChange={(value) => updateStepField('name', value)}
              />
            </UIField>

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

            {builtinSchema && builtinSchema.inputs.length > 0 && (
              <div className={styles.fieldGroup}>
                <div className={styles.fieldLabel}>
                  <span>{t('inspector.tabs.parameters')}</span>
                  <UIButton
                    size="sm"
                    variant="link"
                    disabled={isVisualReadOnly}
                    onClick={() => setParamFormOpen((prev) => !prev)}
                  >
                    {paramFormOpen ? t('save.close') : `+ ${t('inspector.field.addParam')}`}
                  </UIButton>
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
                      <UICheckbox
                        key={field.name}
                        checked={Boolean(rawVal)}
                        disabled={isVisualReadOnly}
                        data-testid={`step-with-${field.name}`}
                        onChange={(checked) => updateWithField(field.name, checked, false)}
                      >
                        {field.name}
                        {field.required ? ' *' : ''}
                      </UICheckbox>
                    );
                  }

                  if (field.type === 'number') {
                    return (
                      <UIField key={field.name} label={`${field.name}${field.required ? ' *' : ''}`}>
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

                  if (builtinSchema.uses === 'builtin:shell' && field.name === 'command') {
                    return (
                      <UIField key={field.name} label={`${field.name}${field.required ? ' *' : ''}`}>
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
                    <UIField key={field.name} label={`${field.name}${field.required ? ' *' : ''}`}>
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
              </div>
            )}

            {!builtinSchema && (
              <div className={styles.fieldGroup}>
                <div className={styles.fieldLabel}>
                  <span>{t('inspector.tabs.parameters')}</span>
                  <UIButton
                    size="sm"
                    variant="link"
                    disabled={isVisualReadOnly}
                    onClick={() => setParamFormOpen((prev) => !prev)}
                  >
                    {paramFormOpen ? t('save.close') : `+ ${t('inspector.field.addParam')}`}
                  </UIButton>
                </div>
                {catalogMatch?.inputs &&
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

                {existingWithEntries
                  .filter(([k]) => !(catalogMatch?.inputs && k in catalogMatch.inputs))
                  .map(([k, v]) => (
                    <div key={k} className={styles.fieldGroup}>
                      <span className={styles.fieldLabel}>
                        <span className={styles.inputMono}>{k}</span>
                        <UIButton
                          size="sm"
                          variant="text"
                          danger
                          disabled={isVisualReadOnly}
                          aria-label={`${t('inspector.field.remove')} ${k}`}
                          icon={<Trash2 size={11} aria-hidden="true" />}
                          onClick={() => updateWithField(k, '', false)}
                        />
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
                  <>
                    <div className={styles.inlineActions} style={{ marginTop: 4 }}>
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

            <div className={styles.inlineActions} style={{ paddingTop: 6, flexWrap: 'wrap' }}>
              <UIButton
                size="sm"
                icon={<ArrowUp size={12} aria-hidden="true" />}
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
                {t('inspector.moveUp')}
              </UIButton>
              <UIButton
                size="sm"
                icon={<ArrowDown size={12} aria-hidden="true" />}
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
                {t('inspector.moveDown')}
              </UIButton>
              <UIButton
                size="sm"
                danger
                icon={<Trash2 size={12} aria-hidden="true" />}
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

        <UIField label={t('inspector.field.workflowName')}>
          <UIInput
            size="sm"
            value={workflowNameDraft}
            disabled={isVisualReadOnly}
            data-testid="workflow-name-input"
            onChange={(nextVal) => {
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
          <UIAlert
            variant="error"
            showIcon
            title={t('inspector.validationIssues', { count: validationIssues.length })}
            message={validationIssues.map((issue, idx) => (
              <div key={`${issue.code}-${idx}`}>{issue.message}</div>
            ))}
          />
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
