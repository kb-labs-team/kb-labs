// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageCleanupDrawer } from '../StorageCleanupDrawer.js';
import { createRealLocaleTranslator } from './quota-i18n-test-helper.js';

const testState = vi.hoisted(() => ({
  locale: 'en-US',
  dataByUrl: new Map<string, { data?: unknown; isLoading?: boolean; isError?: boolean; error?: unknown }>(),
  refetchSpy: vi.fn<(url: string) => Promise<void>>(),
  mutateSpy: vi.fn<(method: string, url: string, input: unknown) => Promise<unknown>>(),
  confirmOptions: null as null | { onOk?: () => Promise<void> | void; title?: React.ReactNode; content?: React.ReactNode },
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  return {
    ...actual,
    usePluginI18n: () => ({
      locale: testState.locale,
      t: createRealLocaleTranslator(testState.locale),
    }),
    useData: (url: string, options?: { enabled?: boolean }) => {
      if (!url || options?.enabled === false) {
        return {
          data: undefined,
          isLoading: false,
          isError: false,
          error: null,
          isFetching: false,
          refetch: async () => ({ data: undefined }),
        };
      }
      const entry = testState.dataByUrl.get(url);
      return {
        data: entry?.data,
        isLoading: entry?.isLoading ?? false,
        isError: entry?.isError ?? false,
        error: entry?.error ?? null,
        isFetching: false,
        refetch: async () => {
          await testState.refetchSpy(url);
          return { data: entry?.data };
        },
      };
    },
    useMutateData: (url: string, method = 'POST') => ({
      isLoading: false,
      isError: false,
      error: null,
      data: undefined,
      mutate: (input: unknown) => {
        void testState.mutateSpy(method, url, input);
      },
      mutateAsync: (input: unknown) => testState.mutateSpy(method, url, input),
    }),
    UIModalConfirm: (options: { onOk?: () => Promise<void> | void; title?: React.ReactNode; content?: React.ReactNode }) => {
      testState.confirmOptions = options;
      return { destroy: vi.fn(), update: vi.fn() };
    },
  };
});

beforeEach(() => {
  testState.locale = 'en-US';
  testState.dataByUrl.clear();
  testState.refetchSpy.mockReset().mockResolvedValue(undefined);
  testState.mutateSpy.mockReset().mockResolvedValue({ ok: true });
  testState.confirmOptions = null;
});

afterEach(() => {
  cleanup();
});

describe('StorageCleanupDrawer', () => {
  const url = '/api/v1/projects/proj-1/quotas/storage-breakdown';

  it('allows selection, confirmation, and deletion when canDeletePrefixes is true', async () => {
    testState.dataByUrl.set(url, {
      data: {
        projectId: 'proj-1',
        totalBytes: '15728640',
        canDeletePrefixes: true,
        providerConfigured: true,
        prefixes: [
          { prefix: 'artifacts/old-runs/', objectCount: 12, bytes: '10485760' },
          { prefix: 'cache/tmp/', objectCount: 1, bytes: '5242880' },
        ],
      },
    });
    testState.mutateSpy.mockResolvedValue({
      projectId: 'proj-1',
      deletedPrefixes: ['artifacts/old-runs/'],
      reclaimedBytes: '10485760',
      providerConfigured: true,
    });
    const onCleaned = vi.fn();

    render(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} onCleaned={onCleaned} />);

    expect(screen.getByText('artifacts/old-runs/')).toBeInTheDocument();
    expect(screen.getByText('10 MB')).toBeInTheDocument();
    expect(screen.getByText('12 objects')).toBeInTheDocument();
    expect(screen.getByText('1 object')).toBeInTheDocument();
    const deleteBtn = screen.getByRole('button', { name: 'Delete selected' });
    expect(deleteBtn).toBeDisabled();

    const checkbox = screen.getAllByRole('checkbox')[0]!;
    fireEvent.click(checkbox);
    expect(deleteBtn).not.toBeDisabled();
    expect(screen.getByText('1 selected · 10 MB')).toBeInTheDocument();

    fireEvent.click(deleteBtn);
    expect(testState.confirmOptions?.title).toBe('Delete 1 selected storage prefix?');
    await testState.confirmOptions!.onOk!();

    await waitFor(() => {
      expect(testState.mutateSpy).toHaveBeenCalledWith(
        'DELETE',
        '/api/v1/projects/proj-1/quotas/storage-prefixes',
        { prefixes: ['artifacts/old-runs/'] },
      );
      expect(testState.refetchSpy).toHaveBeenCalledWith(url);
      expect(onCleaned).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Deleted 1 prefix · reclaimed 10 MB')).toBeInTheDocument();
    });
  });

  it('renders read-only guidance with zero delete buttons for viewer (canDeletePrefixes: false)', () => {
    testState.dataByUrl.set(url, {
      data: {
        projectId: 'proj-1',
        totalBytes: '10485760',
        canDeletePrefixes: false,
        providerConfigured: true,
        prefixes: [{ prefix: 'artifacts/old-runs/', objectCount: 12, bytes: '10485760' }],
      },
    });

    render(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} />);

    expect(screen.getByText('Read-only view')).toBeInTheDocument();
    expect(screen.getByText(/projects:write/)).toBeInTheDocument();
    expect(screen.getByText('artifacts/old-runs/')).toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Delete/i })).toBeNull();
  });

  it('renders honest forbidden explanation on GET 403', () => {
    testState.dataByUrl.set(url, {
      isError: true,
      error: Object.assign(new Error('Forbidden'), { status: 403 }),
    });

    render(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} />);

    expect(screen.getByText('Access denied')).toBeInTheDocument();
    expect(screen.getByText(/projects:read or quotas:read/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete/i })).toBeNull();
  });

  it('renders empty state and Russian copy from ru.json including byte units and plurals', async () => {
    testState.locale = 'ru-RU';
    testState.dataByUrl.set(url, {
      data: {
        projectId: 'proj-1',
        totalBytes: '0',
        canDeletePrefixes: true,
        providerConfigured: true,
        prefixes: [],
      },
    });

    const { rerender } = render(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} />);
    expect(screen.getByText('Очистка хранилища проекта')).toBeInTheDocument();
    expect(screen.getByText('Нет префиксов хранилища для отображения.')).toBeInTheDocument();

    testState.dataByUrl.set(url, {
      data: {
        projectId: 'proj-1',
        totalBytes: '10485760',
        canDeletePrefixes: true,
        providerConfigured: true,
        prefixes: [{ prefix: 'artifacts/ru/', objectCount: 3, bytes: '10485760' }],
      },
    });
    testState.mutateSpy.mockResolvedValue({
      projectId: 'proj-1',
      deletedPrefixes: ['artifacts/ru/'],
      reclaimedBytes: '10485760',
      providerConfigured: true,
    });

    rerender(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} />);
    expect(screen.getByText('Всего занято')).toBeInTheDocument();
    expect(screen.getByText('3 объекта')).toBeInTheDocument();
    expect(screen.getByText('Выберите префиксы для удаления')).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    expect(screen.getByText('Выбрано: 1 · 10 МБ')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Удалить выбранные' }));
    expect(testState.confirmOptions?.title).toBe('Удалить выбранные префиксы (1)?');
    await testState.confirmOptions!.onOk!();

    await waitFor(() => {
      expect(screen.getByText('Удалено префиксов: 1 · освобождено 10 МБ')).toBeInTheDocument();
    });
  });

  it('renders load error with retry action and no-project guidance', () => {
    const { rerender } = render(<StorageCleanupDrawer open projectId={null} onClose={vi.fn()} />);
    expect(screen.getByText('Select a project to inspect storage usage.')).toBeInTheDocument();

    testState.dataByUrl.set(url, {
      isError: true,
      error: new Error('timeout'),
    });
    rerender(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} />);
    expect(screen.getByText('Failed to load storage breakdown')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(testState.refetchSpy).toHaveBeenCalledWith(url);
  });
});
