/**
 * Project registry data source (stage 6, first slice: "add project -> see
 * it"). Backed by the host's `/api/v1/projects` API, which runs the same
 * operations as `kb project *` (ADR-0044).
 */

import type { ProjectEntry } from '@kb-labs/core-contracts';

export interface AddProjectParams {
  /** Absolute (or host-cwd-relative) folder path. */
  path: string;
  /** Alias; defaults to the folder name. */
  name?: string;
}

export interface CreateProjectParams {
  /** Existing parent folder visible to the Host process. */
  parentPath: string;
  /** Name of the new child directory; must be one path segment. */
  folderName: string;
  /** Unique project alias; defaults to the new folder name. */
  name?: string;
}

export type ProjectManagementAction =
  | { type: 'rename'; name: string }
  | { type: 'start' | 'restart' };

export interface ProjectsDataSource {
  /** Opens a folder chooser on Host; null means that the user cancelled. */
  pickFolder(): Promise<string | null>;
  listProjects(): Promise<ProjectEntry[]>;
  getProject(id: string): Promise<ProjectEntry>;
  createProject(params: CreateProjectParams): Promise<ProjectEntry>;
  addProject(params: AddProjectParams): Promise<ProjectEntry>;
  manageProject(id: string, action: ProjectManagementAction): Promise<ProjectEntry>;
  removeProject(id: string): Promise<{ id: string }>;
}
