/**
 * HTTP implementation of ProjectsDataSource, over the host's
 * `/api/v1/projects` API.
 */

import type { HttpClient } from '../client/http-client';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import type { AddProjectParams, CreateProjectParams, ProjectManagementAction, ProjectsDataSource } from './projects-source';

export class HttpProjectsSource implements ProjectsDataSource {
  constructor(private readonly client: HttpClient) {}

  async pickFolder(): Promise<string | null> {
    const result = await this.client.fetch<{ path: string | null }>('/projects/pick-folder', {
      method: 'POST',
    });
    return result.path;
  }

  async listProjects(): Promise<ProjectEntry[]> {
    return this.client.fetch<ProjectEntry[]>('/projects');
  }

  async getProject(id: string): Promise<ProjectEntry> {
    return this.client.fetch<ProjectEntry>(`/projects/${encodeURIComponent(id)}`);
  }

  async createProject(params: CreateProjectParams): Promise<ProjectEntry> {
    return this.client.fetch<ProjectEntry>('/projects/create', {
      method: 'POST',
      data: params,
    });
  }

  async addProject(params: AddProjectParams): Promise<ProjectEntry> {
    return this.client.fetch<ProjectEntry>('/projects', {
      method: 'POST',
      data: params,
    });
  }

  async manageProject(id: string, action: ProjectManagementAction): Promise<ProjectEntry> {
    return this.client.fetch<ProjectEntry>(`/project-management/${encodeURIComponent(id)}/${action.type}`, {
      method: 'POST',
      ...(action.type === 'rename' ? { data: { name: action.name } } : {}),
    });
  }

  async removeProject(id: string): Promise<{ id: string }> {
    return this.client.fetch<{ id: string }>(`/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }
}
