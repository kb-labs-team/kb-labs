import type { PlatformDiagnostic } from '@kb-labs/core-platform';
import type {
  AddProjectOptions,
  AddProjectResult,
  ProjectExecutionResidency,
  ProjectId,
  ProjectRecord,
  ProjectView,
} from '@kb-labs/core-contracts';

/** Valid project records and catalogue diagnostics from a registry read. */
export interface ProjectRegistryList {
  projects: ProjectView[];
  diagnostics: PlatformDiagnostic[];
}

/** Runtime-facing project registry contract, including path resolution. */
export interface IProjectRegistry {
  readonly root: string;
  readonly filePath: string;
  add(path: string, options?: AddProjectOptions): Promise<AddProjectResult>;
  list(): Promise<ProjectRegistryList>;
  get(ref: string): Promise<ProjectView>;
  /** Exact ID lookup for execution boundaries. Unlike get(), this never resolves names or paths. */
  getById(id: ProjectId): Promise<ProjectView>;
  /** Rename an exact project ID without changing its identity or state. */
  rename(id: ProjectId, name: string): Promise<ProjectView>;
  /** Update (or clear with null) a project's execution residency policy without changing its identity or state. */
  setExecutionResidency?(id: ProjectId, residency: ProjectExecutionResidency | null): Promise<ProjectView>;
  remove(ref: string): Promise<ProjectRecord>;
  touch(ref: string): Promise<ProjectRecord>;
  stateDir(id: ProjectId): string;
  findContainingPath(cwd: string): Promise<ProjectView | undefined>;
}
