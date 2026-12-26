/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { KBError, type DataSources, type PlatformAdaptersSnapshot } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '../../../providers/data-sources-provider';
import { PlatformAdaptersEditor } from '../platform-adapters-editor';

function makeSnapshot(overrides: Partial<PlatformAdaptersSnapshot> = {}): PlatformAdaptersSnapshot {
  return {
    schema: 'kb.platform.adapters/1',
    bootId: 'boot-1',
    activeConfigRevision: 'rev-1',
    revision: 'rev-1',
    capabilities: { adapters: { writable: true }, restartMode: 'launcher' },
    pendingRestart: { required: false, changedPaths: [] },
    lastRestartOperation: null,
    slots: [
      {
        slot: 'llm',
        activeBinding: '@kb-labs/adapters-openai',
        stagedBinding: '@kb-labs/adapters-openai',
        activeOptions: { apiKey: '${OPENAI_API_KEY}', temperature: 0.2, timeout: 120000 },
        stagedOptions: { apiKey: '${OPENAI_API_KEY}', temperature: 0.2, timeout: 120000 },
        configSchema: {
          apiKey: { type: 'string', secret: true, env: 'OPENAI_API_KEY' },
          temperature: { type: 'number', minimum: 0, maximum: 2 },
          timeout: { type: 'number' },
        },
        secretFields: {
          apiKey: {
            envVar: 'OPENAI_API_KEY',
            ref: '${OPENAI_API_KEY}',
            isSet: true,
            doctorHint: 'OPENAI_API_KEY is configured in the host environment.',
          },
        },
        installedProviders: [
          {
            packageName: '@kb-labs/adapters-openai',
            id: 'openai-llm',
            name: 'OpenAI',
            configSchema: {
              apiKey: { type: 'string', secret: true, env: 'OPENAI_API_KEY' },
              temperature: { type: 'number', minimum: 0, maximum: 2 },
              timeout: { type: 'number' },
            },
          },
        ],
      },
      {
        slot: 'logger',
        activeBinding: '@kb-labs/adapters-pino',
        stagedBinding: '@kb-labs/adapters-pino',
        activeOptions: { level: 'info', streaming: { enabled: true } },
        stagedOptions: { level: 'info', streaming: { enabled: true } },
        configSchema: {
          level: { type: 'string', enum: ['info', 'debug'] },
          streaming: { type: 'object' },
        },
        secretFields: {},
        installedProviders: [
          {
            packageName: '@kb-labs/adapters-pino',
            id: 'pino-logger',
            name: 'Pino Logger',
            configSchema: {
              level: { type: 'string', enum: ['info', 'debug'] },
              streaming: { type: 'object' },
            },
          },
        ],
      },
    ],
    ...overrides,
  };
}

function renderEditor(platform: Partial<DataSources['platform']>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sources = { platform } as DataSources;
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <DataSourcesContext.Provider value={sources}>
          <PlatformAdaptersEditor />
        </DataSourcesContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('PlatformAdaptersEditor (ADR-0066)', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });

  // cases: S-419.1
  it('renders grouped capability list in read-only mode as clickable rows with no Restart button or Save button in drawer', async () => {
    renderEditor({
      getAdapters: vi.fn().mockResolvedValue(makeSnapshot({
        capabilities: { adapters: { writable: false, reason: 'external-management' }, restartMode: 'none' },
      })),
    });

    await waitFor(() => expect(screen.getByText('Managed externally (read-only)')).toBeDefined());
    expect(screen.getByText('AI & Models')).toBeDefined();
    expect(screen.getByText('Language Model')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Configure' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Inspect' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restart host' })).toBeNull();

    fireEvent.click(screen.getByText('Language Model'));
    await waitFor(() => expect(screen.getByLabelText('llm.timeout')).toBeDefined());
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  // cases: S-183.2, S-419.3, S-426.4
  it('opens focused drawer inspector, formats integers cleanly, shows secret status, and handles manual restart mode', async () => {
    const patchAdapter = vi.fn().mockResolvedValue({
      slot: 'llm',
      revision: 'rev-2',
      activeConfigRevision: 'rev-1',
      changed: true,
      pendingRestart: { required: true, baseRevision: 'rev-1', stagedRevision: 'rev-2', changedPaths: ['platform.adapterOptions.llm.temperature'] },
      changedPaths: ['platform.adapterOptions.llm.temperature'],
    });
    const getAdapters = vi.fn().mockResolvedValue(makeSnapshot({
      capabilities: { adapters: { writable: true }, restartMode: 'manual' },
      pendingRestart: { required: true, baseRevision: 'rev-1', stagedRevision: 'rev-2', changedPaths: ['platform.adapterOptions.llm.temperature'] },
    }));

    renderEditor({ getAdapters, patchAdapter });

    await waitFor(() => expect(screen.getByText('Language Model')).toBeDefined());
    expect(screen.getByText('Pending restart')).toBeDefined();
    expect(screen.getByText(/Automatic restart is unavailable/i)).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Restart host' })).toBeNull();

    // Open Language Model drawer
    fireEvent.click(screen.getByText('Language Model'));
    await waitFor(() => expect(screen.getByLabelText('llm.timeout')).toBeDefined());
    expect((screen.getByLabelText('llm.timeout') as HTMLInputElement).value).toBe('120000');
    expect(screen.getByText(/Set in host environment \(OPENAI_API_KEY\)/i)).toBeDefined();

    // Change temperature and save from drawer footer
    const tempInput = screen.getByLabelText('llm.temperature');
    fireEvent.change(tempInput, { target: { value: '0.7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patchAdapter).toHaveBeenCalledWith(expect.objectContaining({
      slot: 'llm',
      expectedRevision: 'rev-1',
    })));
  });

  it('renders nested object options inside collapsible Advanced JSON (never [object Object])', async () => {
    renderEditor({ getAdapters: vi.fn().mockResolvedValue(makeSnapshot()) });

    await waitFor(() => expect(screen.getByText('Logging')).toBeDefined());
    fireEvent.click(screen.getByText('Logging'));
    await waitFor(() => expect(screen.getByText(/Advanced \(JSON\)/i)).toBeDefined());
    expect(screen.queryByDisplayValue('[object Object]')).toBeNull();
  });

  // cases: S-426.1, S-426.2
  it('opens active-work confirmation modal on 409 and reconnects cleanly after bootId changes', async () => {
    const restartHost = vi.fn()
      .mockRejectedValueOnce(new KBError(
        'KB_RESTART_WORK_IN_FLIGHT',
        'Active work in progress.',
        409,
        undefined,
        undefined,
        undefined,
        { details: { items: [{ kind: 'workflow', id: 'wf-42', owningService: 'workflow' }] } },
      ))
      .mockResolvedValueOnce({ operationId: 'rst_1', status: 'prepared', priorBootId: 'boot-1' });
    const probeFreshHealth = vi.fn().mockResolvedValue({ status: 'healthy', bootId: 'boot-2', activeConfigRevision: 'rev-2' });
    const getRestartOperation = vi.fn().mockResolvedValue({
      operationId: 'rst_1',
      status: 'succeeded',
      priorBootId: 'boot-1',
      newBootId: 'boot-2',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    renderEditor({
      getAdapters: vi.fn().mockResolvedValue(makeSnapshot({
        pendingRestart: { required: true, baseRevision: 'rev-1', stagedRevision: 'rev-2', changedPaths: ['platform.adapterOptions.llm.temperature'] },
      })),
      restartHost,
      probeFreshHealth,
      getRestartOperation,
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Restart host' })).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Restart host' }));

    await waitFor(() => expect(screen.getByText('wf-42')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Interrupt and restart' }));

    await waitFor(() => expect(restartHost).toHaveBeenCalledWith({ interrupt: true }));
    await waitFor(() => expect(probeFreshHealth).toHaveBeenCalled());
    await waitFor(() => expect(getRestartOperation).toHaveBeenCalledWith('rst_1'));
  });

  // cases: S-427.2
  it('displays rollback warning banner with sanitized failure reason', async () => {
    renderEditor({
      getAdapters: vi.fn().mockResolvedValue(makeSnapshot({
        lastRestartOperation: {
          operationId: 'rst_rb',
          status: 'rolled-back',
          rolledBack: true,
          failureReason: 'target host did not pass health check',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      })),
    });

    await waitFor(() => expect(screen.getByText('Previous restart rolled back to last healthy config')).toBeDefined());
    expect(screen.getByText('target host did not pass health check')).toBeDefined();
  });

  // case: S-419.1
  it('shows a localized Marketplace link when adapter package is not installed', async () => {
    const patchAdapter = vi.fn().mockRejectedValue(
      new KBError(
        'KB_ADAPTER_NOT_INSTALLED',
        'Adapter package @kb-labs/adapters-qdrant is not installed on this platform.',
        400,
        undefined,
        'kb marketplace install @kb-labs/adapters-qdrant --scope platform',
      ),
    );
    renderEditor({
      getAdapters: vi.fn().mockResolvedValue(makeSnapshot()),
      patchAdapter,
    });
    await waitFor(() => expect(screen.getByText('Language Model')).toBeDefined());
    fireEvent.click(screen.getByText('Language Model'));
    await waitFor(() => expect(screen.getByLabelText('llm.timeout')).toBeDefined());
    fireEvent.change(screen.getByLabelText('llm.timeout'), { target: { value: '150000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByText('This adapter package is not installed on the platform yet.')).toBeDefined(),
    );
    expect(screen.getByRole('link', { name: 'Open Marketplace → Adapters' }).getAttribute('href'))
      .toBe('/marketplace?tab=discover&kind=adapter');
  });
});
