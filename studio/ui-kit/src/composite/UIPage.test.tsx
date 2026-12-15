import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIPage } from './UIPage';

describe('UIPage', () => {
  it('uses the 24 px desktop inset with a compact breakpoint token', () => {
    render(<UIPage>Workspace</UIPage>);
    expect(screen.getByRole('main')).toHaveStyle({ padding: 'var(--ui-page-padding, 24px)' });
  });

  it('keeps document surfaces flat', () => {
    render(<UIPage variant="document">Document</UIPage>);
    expect(screen.getByRole('main')).toHaveStyle({ boxShadow: 'none' });
  });
});
