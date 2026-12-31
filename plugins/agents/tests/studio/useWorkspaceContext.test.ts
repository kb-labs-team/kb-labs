// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkspaceContext } from '../../src/studio/hooks/useWorkspaceContext.js';

const mockUseData = vi.hoisted(() => vi.fn());

vi.mock('@kb-labs/sdk/studio', () => ({
  useData: mockUseData,
}));

describe('useWorkspaceContext', () => {
  beforeEach(() => {
    mockUseData.mockReset();
    mockUseData.mockReturnValue({
      data: { instructionsCount: 2 },
      isLoading: false,
      isError: false,
    });
  });

  it('disables query when projectId is null or empty', () => {
    const { rerender } = renderHook(({ projectId }) => useWorkspaceContext(projectId), {
      initialProps: { projectId: null as string | null },
    });

    expect(mockUseData).toHaveBeenCalledWith('/v1/plugins/agents/workspace-context', {
      enabled: false,
      staleTime: 20_000,
      retry: 0,
    });

    rerender({ projectId: '' });
    expect(mockUseData).toHaveBeenLastCalledWith('/v1/plugins/agents/workspace-context', {
      enabled: false,
      staleTime: 20_000,
      retry: 0,
    });
  });

  it('enables query when projectId is provided and returns useData result', () => {
    const { result } = renderHook(() => useWorkspaceContext('proj-1'));

    expect(mockUseData).toHaveBeenCalledWith('/v1/plugins/agents/workspace-context', {
      enabled: true,
      staleTime: 20_000,
      retry: 0,
    });
    expect(result.current.data).toEqual({ instructionsCount: 2 });
  });
});
