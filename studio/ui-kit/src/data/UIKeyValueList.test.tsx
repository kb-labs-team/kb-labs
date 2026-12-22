import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { UIKeyValueList } from './UIKeyValueList';

describe('UIKeyValueList', () => {
  it('renders visible items with optional copy button', () => {
    render(
      <UIKeyValueList
        items={[
          { key: 'id', label: 'Plugin ID', value: '@kb-labs/github', mono: true, copyText: '@kb-labs/github' },
          { key: 'secret', label: 'Hidden', value: 'nope', hidden: true },
        ]}
      />,
    );

    expect(screen.getByText('Plugin ID')).toBeInTheDocument();
    expect(screen.getByText('@kb-labs/github')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Plugin ID' })).toBeInTheDocument();
    expect(screen.queryByText('Hidden')).not.toBeInTheDocument();
  });
});
