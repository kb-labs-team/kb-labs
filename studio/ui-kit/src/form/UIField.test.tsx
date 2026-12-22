// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIField } from './UIField';

describe('UIField', () => {
  it('links label to control and displays hint when no error exists', () => {
    render(
      <UIField label="Token name" htmlFor="tok" hint="Used in CI logs" required>
        <input id="tok" />
      </UIField>,
    );
    expect(screen.getByLabelText('Token name')).toBeDefined();
    expect(screen.getByText('Used in CI logs')).toBeDefined();
  });

  it('replaces hint with accessible alert error message', () => {
    render(
      <UIField label="Token name" htmlFor="tok" hint="Hidden" error="Required field">
        <input id="tok" />
      </UIField>,
    );
    expect(screen.getByRole('alert').textContent).toBe('Required field');
    expect(screen.queryByText('Hidden')).toBeNull();
  });
});
