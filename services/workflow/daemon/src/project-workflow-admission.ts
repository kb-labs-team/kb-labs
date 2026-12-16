import { isProjectRegistryError, ProjectRegistrationDisabledError, type ProjectRegistry } from '@kb-labs/core-project-registry'
import type { WorkflowEngineOptions } from '@kb-labs/workflow-engine'

export function isRetryableWorkflowAdmissionError(error: unknown): boolean {
  return isProjectRegistryError(error) && (
    error instanceof ProjectRegistrationDisabledError
    || error.code === 'KB_PROJECT_REGISTRY_LOCKED'
    || error.code === 'KB_PROJECT_RUNTIME_IDENTITY_MISMATCH'
  )
}

export async function createProjectWorkflowAdmission(
  registry: ProjectRegistry,
  projectId: string,
  projectRoot: string,
  expectedRegistrationId?: string,
): Promise<NonNullable<WorkflowEngineOptions['projectAdmission']>> {
  const registration = await registry.openRegistration(projectId, projectRoot, expectedRegistrationId)
  return {
    registrationId: registration.registrationId,
    admit: (operation) => registry.withActiveRegistration(registration, operation),
    isUnavailable: (error) => isProjectRegistryError(error) && error.code === 'KB_PROJECT_UNKNOWN'
      && !(error instanceof ProjectRegistrationDisabledError),
    isTransientlyUnavailable: isRetryableWorkflowAdmissionError,
  }
}
