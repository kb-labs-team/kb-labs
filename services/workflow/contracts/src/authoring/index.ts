/**
 * @module @kb-labs/workflow-contracts/authoring
 * Visual Workflow Studio authoring contracts, stable identity helpers, and static validator.
 */

export * from './types'
export * from './wire'
export * from './validator'
export * from './builtin-catalog'
export * from './status-presentation'
export { extractExpressions } from '../expressions'
export { WorkflowSpecSchema } from '../spec-schemas'
export type { IsolationProfile, JobSpec, StepSpec, WorkflowSpec } from '../types'
