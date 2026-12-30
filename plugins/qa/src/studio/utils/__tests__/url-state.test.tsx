import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';

const { navigateMock } = vi.hoisted(() => ({
  navigateMock: vi.fn(),
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkStudio>();
  return {
    ...actual,
    useNavigation: () => ({
      currentPath: '/p/qa',
      navigate: navigateMock,
    }),
  };
});

import { useQAUrlState, type QAUrlPatch, type QAUrlState } from '../url-state.js';

describe('useQAUrlState query synchronization', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    navigateMock.mockReset();
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  // case: S-477.5
  it('parses deep-link query params and strips default tab/slice values on updateUrl', () => {
    let capturedState: QAUrlState | null = null;
    let capturedUpdate: ((patch: QAUrlPatch) => void) | null = null;

    (globalThis as { window?: unknown }).window = {
      location: {
        search: '?tab=cases&scope=all&slice=unmapped&module=marketplace&q=doctor&case=S-187',
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    function Probe() {
      const { state, updateUrl } = useQAUrlState();
      capturedState = state;
      capturedUpdate = updateUrl;
      return <span>{state.tab}</span>;
    }

    renderToStaticMarkup(<Probe />);

    expect(capturedState).toEqual({
      view: 'workspace',
      tab: 'cases',
      scope: 'all',
      slice: 'unmapped',
      module: 'marketplace',
      status: '',
      q: 'doctor',
      caseId: 'S-187',
      runId: '',
      proposalId: '',
    });

    capturedUpdate!({
      tab: 'overview',
      slice: 'all',
      case: null,
      q: '',
      view: 'settings',
    });

    expect(navigateMock).toHaveBeenCalledWith(
      '/p/qa?scope=all&module=marketplace&view=settings',
    );
  });
});
