/**
 * HTTP implementation of ProjectPluginsDataSource, over the host's
 * `/api/v1/plugins` and `/api/v1/plugins/settings` APIs.
 */

import type { HttpClient } from '../client/http-client';
import type {
  PatchPluginSettingsInput,
  PluginSettingsDocument,
  PluginSettingsScope,
  ProjectPluginEntry,
  ProjectPluginsDataSource,
} from './project-plugins-source';

type PluginSettingsWirePayload = Partial<PluginSettingsDocument> & {
  ownLayer?: Record<string, unknown>;
  effective?: Record<string, unknown>;
  expectedRevision?: string;
  fileRevision?: string;
};

/**
 * Normalizes Host `/api/v1/plugins/settings` wire format
 * (`ownLayer`, `effective`, `expectedRevision`/`fileRevision`) into the
 * Studio `PluginSettingsDocument` shape (`values`, `effectiveValues`, `revision`).
 */
export function normalizePluginSettingsDocument(raw: PluginSettingsWirePayload): PluginSettingsDocument {
  return {
    ...(raw as PluginSettingsDocument),
    values: raw.values ?? raw.ownLayer ?? {},
    effectiveValues: raw.effectiveValues ?? raw.effective ?? {},
    revision: raw.revision ?? raw.expectedRevision ?? raw.fileRevision ?? '',
  };
}

export class HttpProjectPluginsSource implements ProjectPluginsDataSource {
  constructor(private readonly client: HttpClient) {}

  async listPlugins(projectId: string): Promise<ProjectPluginEntry[]> {
    return this.client.fetch<ProjectPluginEntry[]>('/plugins', {
      params: { projectId },
    });
  }

  async installPlugin(projectId: string, spec: string): Promise<unknown> {
    return this.client.fetchUx('/plugins/install', { method: 'POST', data: { projectId, spec } });
  }

  async updatePlugin(projectId: string, packageId: string): Promise<unknown> {
    return this.client.fetchUx('/plugins/update', { method: 'POST', data: { projectId, packageId } });
  }

  async uninstallPlugin(projectId: string, packageId: string): Promise<{ id: string; removed: boolean }> {
    return this.client.fetch('/plugins/uninstall', { method: 'POST', data: { projectId, packageId } });
  }

  async enablePlugin(projectId: string, packageId: string): Promise<{ id: string; enabled: boolean }> {
    return this.client.fetch('/plugins/enable', {
      method: 'POST',
      data: { projectId, packageId },
    });
  }

  async disablePlugin(projectId: string, packageId: string): Promise<{ id: string; enabled: boolean }> {
    return this.client.fetch('/plugins/disable', {
      method: 'POST',
      data: { projectId, packageId },
    });
  }

  async getPluginSettings(
    projectId: string,
    pluginId: string,
    scope: PluginSettingsScope,
  ): Promise<PluginSettingsDocument> {
    const raw = await this.client.fetch<PluginSettingsWirePayload>('/plugins/settings', {
      params: { projectId, pluginId, scope },
    });
    return normalizePluginSettingsDocument(raw);
  }

  async patchPluginSettings(input: PatchPluginSettingsInput): Promise<PluginSettingsDocument> {
    const raw = await this.client.fetch<PluginSettingsWirePayload>('/plugins/settings', {
      method: 'PATCH',
      data: input,
    });
    return normalizePluginSettingsDocument(raw);
  }
}
