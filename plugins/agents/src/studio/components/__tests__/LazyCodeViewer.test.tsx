// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ConfigProvider, theme } from 'antd';
import { afterEach, describe, expect, it } from 'vitest';
import { LazyCodeDiffViewer, LazyFileViewer } from '../LazyCodeViewer';

afterEach(() => {
  cleanup();
});

describe('LazyCodeViewer (S-511.4, S-511.5)', () => {
  it('lazily loads UIFileViewer and UICodeDiffViewer from @kb-labs/sdk/studio-code', async () => {
    render(
      <ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}>
        <LazyFileViewer content="export const x: number = 1;" path="src/x.ts" />
        <LazyCodeDiffViewer
          diff={'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;\n'}
          filePath="src/x.ts"
        />
      </ConfigProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId('ui-file-viewer')).toBeInTheDocument();
        expect(screen.getByTestId('ui-diff-viewer')).toBeInTheDocument();
      },
      { timeout: 10000 },
    );
  });
});
