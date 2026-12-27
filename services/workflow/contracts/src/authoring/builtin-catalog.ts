/**
 * @module @kb-labs/workflow-contracts/authoring/builtin-catalog
 *
 * Canonical schema catalog for built-in workflow step handlers.
 * Single source of truth shared between server validators and Studio UI.
 */

export type BuiltinFieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'object'
  | 'array'
  | 'unknown'

export type BuiltinTestBehavior =
  | 'simulated_by_default'
  | 'sandbox_required'
  | 'synthetic_decision'
  | 'pure'

export interface BuiltinFieldSchema {
  readonly name: string
  readonly type: BuiltinFieldType
  readonly required: boolean
  readonly descriptionKey: string
  readonly defaultValue?: unknown
}

export interface BuiltinStepSchema {
  readonly uses:
    | 'builtin:shell'
    | 'builtin:approval'
    | 'builtin:gate'
    | 'builtin:wait-event'
    | 'builtin:workspace-patch'
  readonly titleKey: string
  readonly descriptionKey: string
  readonly testBehavior: BuiltinTestBehavior
  readonly inputs: readonly BuiltinFieldSchema[]
  readonly outputs: readonly BuiltinFieldSchema[]
}

const BUILTIN_CATALOG: Readonly<Record<BuiltinStepSchema['uses'], BuiltinStepSchema>> = {
  'builtin:shell': {
    uses: 'builtin:shell',
    titleKey: 'workflow.builtins.shell.title',
    descriptionKey: 'workflow.builtins.shell.description',
    testBehavior: 'sandbox_required',
    inputs: [
      {
        name: 'command',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.shell.inputs.command',
      },
      {
        name: 'env',
        type: 'object',
        required: false,
        descriptionKey: 'workflow.builtins.shell.inputs.env',
      },
      {
        name: 'sandboxRequired',
        type: 'boolean',
        required: false,
        descriptionKey: 'workflow.builtins.shell.inputs.sandboxRequired',
      },
      {
        name: 'throwOnError',
        type: 'boolean',
        required: false,
        descriptionKey: 'workflow.builtins.shell.inputs.throwOnError',
      },
    ],
    outputs: [
      {
        name: 'stdout',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.shell.outputs.stdout',
      },
      {
        name: 'stderr',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.shell.outputs.stderr',
      },
      {
        name: 'exitCode',
        type: 'number',
        required: true,
        descriptionKey: 'workflow.builtins.shell.outputs.exitCode',
      },
      {
        name: 'ok',
        type: 'boolean',
        required: true,
        descriptionKey: 'workflow.builtins.shell.outputs.ok',
      },
    ],
  },
  'builtin:approval': {
    uses: 'builtin:approval',
    titleKey: 'workflow.builtins.approval.title',
    descriptionKey: 'workflow.builtins.approval.description',
    testBehavior: 'synthetic_decision',
    inputs: [
      {
        name: 'title',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.approval.inputs.title',
      },
      {
        name: 'context',
        type: 'object',
        required: false,
        descriptionKey: 'workflow.builtins.approval.inputs.context',
      },
      {
        name: 'instructions',
        type: 'string',
        required: false,
        descriptionKey: 'workflow.builtins.approval.inputs.instructions',
      },
    ],
    outputs: [
      {
        name: 'approved',
        type: 'boolean',
        required: true,
        descriptionKey: 'workflow.builtins.approval.outputs.approved',
      },
      {
        name: 'action',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.approval.outputs.action',
      },
      {
        name: 'comment',
        type: 'string',
        required: false,
        descriptionKey: 'workflow.builtins.approval.outputs.comment',
      },
    ],
  },
  'builtin:gate': {
    uses: 'builtin:gate',
    titleKey: 'workflow.builtins.gate.title',
    descriptionKey: 'workflow.builtins.gate.description',
    testBehavior: 'pure',
    inputs: [
      {
        name: 'decision',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.gate.inputs.decision',
      },
      {
        name: 'routes',
        type: 'object',
        required: true,
        descriptionKey: 'workflow.builtins.gate.inputs.routes',
      },
      {
        name: 'default',
        type: 'string',
        required: false,
        defaultValue: 'fail',
        descriptionKey: 'workflow.builtins.gate.inputs.default',
      },
      {
        name: 'maxIterations',
        type: 'number',
        required: false,
        defaultValue: 3,
        descriptionKey: 'workflow.builtins.gate.inputs.maxIterations',
      },
    ],
    outputs: [
      {
        name: 'decisionValue',
        type: 'unknown',
        required: true,
        descriptionKey: 'workflow.builtins.gate.outputs.decisionValue',
      },
      {
        name: 'action',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.gate.outputs.action',
      },
      {
        name: 'restartFrom',
        type: 'string',
        required: false,
        descriptionKey: 'workflow.builtins.gate.outputs.restartFrom',
      },
      {
        name: 'skipTo',
        type: 'string',
        required: false,
        descriptionKey: 'workflow.builtins.gate.outputs.skipTo',
      },
      {
        name: 'iteration',
        type: 'number',
        required: true,
        descriptionKey: 'workflow.builtins.gate.outputs.iteration',
      },
      {
        name: 'maxIterationsReached',
        type: 'boolean',
        required: false,
        descriptionKey: 'workflow.builtins.gate.outputs.maxIterationsReached',
      },
    ],
  },
  'builtin:wait-event': {
    uses: 'builtin:wait-event',
    titleKey: 'workflow.builtins.waitEvent.title',
    descriptionKey: 'workflow.builtins.waitEvent.description',
    testBehavior: 'synthetic_decision',
    inputs: [
      {
        name: 'event',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.waitEvent.inputs.event',
      },
      {
        name: 'match',
        type: 'object',
        required: false,
        descriptionKey: 'workflow.builtins.waitEvent.inputs.match',
      },
      {
        name: 'correlationKey',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.waitEvent.inputs.correlationKey',
      },
      {
        name: 'timeoutMs',
        type: 'number',
        required: true,
        descriptionKey: 'workflow.builtins.waitEvent.inputs.timeoutMs',
      },
      {
        name: 'lookbackMs',
        type: 'number',
        required: false,
        descriptionKey: 'workflow.builtins.waitEvent.inputs.lookbackMs',
      },
      {
        name: 'onTimeout',
        type: 'string',
        required: false,
        defaultValue: 'fail',
        descriptionKey: 'workflow.builtins.waitEvent.inputs.onTimeout',
      },
    ],
    outputs: [
      {
        name: 'matched',
        type: 'boolean',
        required: true,
        descriptionKey: 'workflow.builtins.waitEvent.outputs.matched',
      },
      {
        name: 'timedOut',
        type: 'boolean',
        required: true,
        descriptionKey: 'workflow.builtins.waitEvent.outputs.timedOut',
      },
      {
        name: 'eventId',
        type: 'string',
        required: false,
        descriptionKey: 'workflow.builtins.waitEvent.outputs.eventId',
      },
      {
        name: 'eventType',
        type: 'string',
        required: false,
        descriptionKey: 'workflow.builtins.waitEvent.outputs.eventType',
      },
      {
        name: 'payload',
        type: 'object',
        required: false,
        descriptionKey: 'workflow.builtins.waitEvent.outputs.payload',
      },
      {
        name: 'matchedAt',
        type: 'string',
        required: false,
        descriptionKey: 'workflow.builtins.waitEvent.outputs.matchedAt',
      },
    ],
  },
  'builtin:workspace-patch': {
    uses: 'builtin:workspace-patch',
    titleKey: 'workflow.builtins.workspacePatch.title',
    descriptionKey: 'workflow.builtins.workspacePatch.description',
    testBehavior: 'simulated_by_default',
    inputs: [],
    outputs: [
      {
        name: 'status',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.workspacePatch.outputs.status',
      },
      {
        name: 'artifactKey',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.workspacePatch.outputs.artifactKey',
      },
      {
        name: 'baseCommit',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.workspacePatch.outputs.baseCommit',
      },
      {
        name: 'changedFiles',
        type: 'array',
        required: true,
        descriptionKey: 'workflow.builtins.workspacePatch.outputs.changedFiles',
      },
      {
        name: 'sizeBytes',
        type: 'number',
        required: true,
        descriptionKey: 'workflow.builtins.workspacePatch.outputs.sizeBytes',
      },
      {
        name: 'sha256',
        type: 'string',
        required: true,
        descriptionKey: 'workflow.builtins.workspacePatch.outputs.sha256',
      },
    ],
  },
}

export function getBuiltinSchema(uses: string): BuiltinStepSchema | undefined {
  if (Object.prototype.hasOwnProperty.call(BUILTIN_CATALOG, uses)) {
    return BUILTIN_CATALOG[uses as BuiltinStepSchema['uses']]
  }
  return undefined
}

export function listBuiltinSchemas(): readonly BuiltinStepSchema[] {
  return Object.values(BUILTIN_CATALOG)
}
