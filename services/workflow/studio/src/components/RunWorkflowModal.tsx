import { useWorkflowStudioI18n } from '../i18n/messages';
/**
 * @module @kb-labs/studio-app/modules/workflows/components/run-workflow-modal
 * Modal dialog for running a workflow with optional input parameters.
 * Supports two modes:
 *   1. Single workflow (workflow prop) — used from definition page
 *   2. Workflow picker (workflows prop) — used from dashboard
 */

import * as React from 'react';
import { UIModal, UIButton, UISpace, UITypographyText, UIInput, UIInputTextArea, UIInputNumber, UISwitch, UISelect, UIIcon } from '@kb-labs/sdk/studio';
import type { WorkflowInfo } from '@kb-labs/workflow-contracts';
import { presentWorkflowIdentity } from './shared/workflow-presentation';

type InputField = NonNullable<WorkflowInfo['inputs']>[string];

export function requiredInputErrors(
  inputs: Record<string, InputField>,
  values: Record<string, unknown>,
  formatMessage?: (name: string) => string,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(inputs)
      .filter(([name, schema]) => {
        const value = Object.hasOwn(values, name) ? values[name] : schema.default;
        return schema.required && (
          value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
        );
      })
      .map(([name]) => [name, formatMessage ? formatMessage(name) : `${name} is required`]),
  );
}

export function runWithRequiredInputs(
  workflowId: string,
  inputs: Record<string, InputField>,
  values: Record<string, unknown>,
  onRun: (workflowId: string, values: Record<string, unknown>) => void,
): Record<string, string> {
  const errors = requiredInputErrors(inputs, values);
  if (Object.keys(errors).length === 0) {onRun(workflowId, values)}
  return errors;
}

interface RunWorkflowModalBaseProps {
  open: boolean;
  onClose: () => void;
  onRun: (workflowId: string, input: Record<string, unknown>) => void | Promise<void>;
  loading?: boolean;
}

interface SingleWorkflowProps extends RunWorkflowModalBaseProps {
  workflow: WorkflowInfo | null;
  workflows?: never;
}

interface MultiWorkflowProps extends RunWorkflowModalBaseProps {
  workflow?: never;
  workflows: WorkflowInfo[];
}

export type RunWorkflowModalProps = SingleWorkflowProps | MultiWorkflowProps;

export function DynamicField({
  name,
  schema,
  value,
  error,
  disabled,
  onChange }: {
  name: string;
  schema: InputField;
  value: unknown;
  error?: string;
  disabled?: boolean;
  onChange: (val: unknown) => void;
}) {
  const inputId = `workflow-input-${name}`;
  const errorId = `${inputId}-error`;
  const label = (
    <UISpace className="gap-tight" style={{ marginBottom: 4 }}>
      <label className="typo-label" htmlFor={inputId}>
        {name}
        {schema.required && (
          <span aria-hidden="true" style={{ color: 'var(--color-error)', marginLeft: 2 }}>*</span>
        )}
      </label>
      {schema.description && (
        <UITypographyText className="typo-caption text-tertiary">
          — {schema.description}
        </UITypographyText>
      )}
    </UISpace>
  );

  if (schema.type === 'boolean') {
    return (
      <div style={{ marginBottom: 16 }}>
        {label}
        <div>
          <UISwitch
            disabled={disabled}
            id={inputId}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            checked={value !== undefined ? Boolean(value) : (schema.default as boolean ?? false)}
            onChange={onChange}
          />
        </div>
        {error && <div id={errorId} role="alert" style={{ color: 'var(--color-error)' }}>{error}</div>}
      </div>
    );
  }

  if (schema.type === 'number') {
    return (
      <div style={{ marginBottom: 16 }}>
        {label}
        <UIInputNumber
          disabled={disabled}
          id={inputId}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          style={{ width: '100%' }}
          value={value as number | undefined}
          placeholder={schema.default !== undefined ? String(schema.default) : undefined}
          onChange={onChange}
        />
        {error && <div id={errorId} role="alert" style={{ color: 'var(--color-error)' }}>{error}</div>}
      </div>
    );
  }

  return (
    <div style={{ marginBottom: 16 }}>
      {label}
      <UIInput
        disabled={disabled}
        id={inputId}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        value={value as string | undefined}
        placeholder={schema.default !== undefined ? String(schema.default) : undefined}
        onChange={(val) => onChange(val)}
      />
      {error && <div id={errorId} role="alert" style={{ color: 'var(--color-error)' }}>{error}</div>}
    </div>
  );
}

export function RunWorkflowModal(props: RunWorkflowModalProps) {
  const { open, onClose, onRun, loading } = props;
  const { t } = useWorkflowStudioI18n();

  const isMulti = 'workflows' in props && Array.isArray(props.workflows);
  const workflowList: WorkflowInfo[] = isMulti ? (props as MultiWorkflowProps).workflows : [];

  const [selectedId, setSelectedId] = React.useState<string | undefined>(undefined);
  const [jsonValue, setJsonValue] = React.useState('{}');
  const [jsonError, setJsonError] = React.useState<string | null>(null);
  const [fieldValues, setFieldValues] = React.useState<Record<string, unknown>>({});
  const [requiredErrors, setRequiredErrors] = React.useState<Record<string, string>>({});
  const [starting, setStarting] = React.useState(false);
  const [launchError, setLaunchError] = React.useState<string | null>(null);
  const launchLock = React.useRef(false);
  const pending = starting || Boolean(loading);

  // Resolve the active workflow
  const activeWorkflow: WorkflowInfo | null = isMulti
    ? workflowList.find((w) => w.id === selectedId) ?? null
    : (props as SingleWorkflowProps).workflow ?? null;

  const inputs = activeWorkflow?.inputs;
  const hasSchema = !!inputs && Object.keys(inputs).length > 0;

  // Reset form when modal opens or workflow changes
  React.useEffect(() => {
    if (open) {
      setLaunchError(null);
      setStarting(false);
      launchLock.current = false;
      setJsonValue('{}');
      setJsonError(null);
      setRequiredErrors({});
      if (!isMulti) {
        setSelectedId(undefined);
      }
      if (inputs) {
        const defaults: Record<string, unknown> = {};
        for (const [key, schema] of Object.entries(inputs)) {
          if (schema.default !== undefined) {
            defaults[key] = schema.default;
          }
        }
        setFieldValues(defaults);
      } else {
        setFieldValues({});
      }
    }
  }, [open, activeWorkflow?.id, inputs, isMulti]);

  // Reset fields when selected workflow changes in multi mode
  React.useEffect(() => {
    if (!isMulti || !selectedId) {return;}
    setJsonValue('{}');
    setJsonError(null);
    setRequiredErrors({});
    if (inputs) {
      const defaults: Record<string, unknown> = {};
      for (const [key, schema] of Object.entries(inputs)) {
        if (schema.default !== undefined) {
          defaults[key] = schema.default;
        }
      }
      setFieldValues(defaults);
    } else {
      setFieldValues({});
    }
  }, [selectedId, inputs, isMulti]);

  const handleJsonChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setJsonValue(val);
    if (!val.trim() || val.trim() === '{}') {
      setJsonError(null);
      return;
    }
    try {
      JSON.parse(val);
      setJsonError(null);
    } catch {
      setJsonError(t('workflow.runModal.invalidJson', undefined, 'Invalid JSON'));
    }
  };

  const submit = async (workflowId: string, values: Record<string, unknown>) => {
    if (launchLock.current || pending) {return;}
    launchLock.current = true;
    setStarting(true);
    setLaunchError(null);
    try {
      await onRun(workflowId, values);
    } catch (error) {
      setLaunchError(error instanceof Error ? error.message : t('workflow.runModal.launchErrorFallback', undefined, 'The workflow could not be started. Please try again.'));
      launchLock.current = false;
      setStarting(false);
    }
  };

  const handleRun = () => {
    if (!activeWorkflow || launchLock.current || pending) {return;}
    if (hasSchema) {
      const errors = requiredInputErrors(inputs!, fieldValues, (name) => t('workflow.runModal.requiredError', { name }, `${name} is required`));
      setRequiredErrors(errors);
      if (Object.keys(errors).length === 0) {void submit(activeWorkflow.id, fieldValues);}
      return;
    } else {
      const trimmed = jsonValue.trim();
      if (!trimmed || trimmed === '{}') {
        void submit(activeWorkflow.id, {});
        return;
      }
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        void submit(activeWorkflow.id, parsed);
      } catch {
        setJsonError(t('workflow.runModal.invalidJson', undefined, 'Invalid JSON'));
      }
    }
  };

  const footer = (
    <UISpace style={{ justifyContent: 'flex-end' }}>
      <UIButton onClick={() => { if (!pending) {onClose();} }} disabled={pending}>
        {t('workflow.actions.cancel', undefined, 'Cancel')}
      </UIButton>
      <UIButton
        variant="primary"
        style={{ minWidth: 100 }}
        icon={pending ? undefined : <UIIcon name="PlayCircleOutlined" />}
        disabled={pending || !activeWorkflow || (!hasSchema && !!jsonError)}
        onClick={handleRun}
      >
        {pending ? t('workflow.actions.starting', undefined, 'Starting…') : t('workflow.actions.run', undefined, 'Run')}
      </UIButton>
    </UISpace>
  );

  const title = activeWorkflow
    ? t('workflow.runModal.titleWithName', { name: activeWorkflow.name }, `Run Workflow: ${activeWorkflow.name}`)
    : t('workflow.runModal.title', undefined, 'Run Workflow');

  return (
    <UIModal
      open={open}
      title={<h2 style={{ margin: 0, font: 'inherit' }}>{title}</h2>}
      onCancel={() => { if (!pending) {onClose();} }}
      closable={!pending}
      footer={footer}
      maskClosable={!pending}
    >
      {launchError && <div role="alert" style={{ color: 'var(--color-error)', marginBottom: 12, overflowWrap: 'anywhere' }}>
        {t('workflow.runModal.launchErrorPrefix', { error: launchError }, `Could not start workflow. ${launchError}`)}
      </div>}
      {pending && <div role="status" style={{ position: 'absolute', width: 1, height: 1, padding: 0, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' }}>{t('workflow.runModal.startingWorkflow', undefined, 'Starting workflow…')}</div>}
      {/* Workflow picker (multi mode only) */}
      {isMulti && (
        <div>
          <label htmlFor="workflow-select" className="typo-label" style={{ display: 'block', marginBottom: 8 }}>
            {t('workflow.runModal.selectWorkflow', undefined, 'Select Workflow')}
          </label>
          <UISelect
            disabled={pending}
            id="workflow-select"
            style={{ width: '100%' }}
            placeholder={t('workflow.runModal.chooseWorkflow', undefined, 'Choose a workflow...')}
            value={selectedId}
            onChange={(val) => setSelectedId(val as string)}
            showSearch
            filterOption={(input, option) => {
              const q = input.toLowerCase();
              const hay = `${String(option?.label ?? '')} ${String(option?.value ?? '')} ${String((option as { description?: string } | undefined)?.description ?? '')}`.toLowerCase();
              return hay.includes(q);
            }}
            options={workflowList.map((w) => {
              const identity = presentWorkflowIdentity({
                id: w.id,
                name: w.name,
                description: w.description,
                source: w.source,
                pluginId: w.pluginId,
              });
              const meta = [identity.sourceBadge, identity.subtitle].filter(Boolean).join(' · ');
              return {
                label: identity.title,
                value: w.id,
                description: meta || undefined,
              };
            })}
          />
        </div>
      )}

      {/* Input form (shown when workflow is selected) */}
      {activeWorkflow && hasSchema && (
        <div style={{ marginTop: isMulti ? 16 : undefined }}>
          {Object.entries(inputs!).map(([key, schema]) => (
            <DynamicField
              key={key}
              name={key}
              schema={schema}
              disabled={pending}
              value={fieldValues[key]}
              error={requiredErrors[key]}
              onChange={(val) => {
                setFieldValues((prev) => ({ ...prev, [key]: val }));
                setRequiredErrors((prev) => {
                  const next = { ...prev };
                  delete next[key];
                  return next;
                });
              }}
            />
          ))}
        </div>
      )}

      {activeWorkflow && !hasSchema && (
        <div style={{ marginTop: isMulti ? 16 : undefined }}>
          <UITypographyText className="typo-label" style={{ display: 'block', marginBottom: 8 }}>
            {t('workflow.runModal.inputPayloadJson', undefined, 'Input payload (JSON)')}
          </UITypographyText>
          <UIInputTextArea
            disabled={pending}
            value={jsonValue}
            onChange={handleJsonChange}
            rows={6}
            placeholder="{}"
            style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 13 }}
            status={jsonError ? 'error' : undefined}
          />
          {jsonError && (
            <UITypographyText className="typo-caption text-error" style={{ display: 'block', marginTop: 4 }}>
              {jsonError}
            </UITypographyText>
          )}
          <UITypographyText className="typo-caption text-tertiary" style={{ display: 'block', marginTop: 8 }}>
            {t('workflow.runModal.emptyPayloadPrefix', undefined, 'Leave empty or ')}<code>{'{}'}</code>{t('workflow.runModal.emptyPayloadSuffix', undefined, ' to run without parameters')}
          </UITypographyText>
        </div>
      )}
    </UIModal>
  );
}
