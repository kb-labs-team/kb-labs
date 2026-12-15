/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UIChoiceGroup } from './UIChoiceGroup';

afterEach(cleanup);

describe('UIChoiceGroup', () => {
  // case: S-362.9
  it('labels each choice and supports pointer and keyboard selection', async () => {
    const change = vi.fn();
    const user = userEvent.setup();
    render(<UIChoiceGroup label="Theme" value="dark" onChange={change} options={[
      { value: 'dark', label: 'Dark', preview: <span>Dark preview</span> },
      { value: 'light', label: 'Light', preview: <span>Light preview</span> },
    ]} />);
    const dark = screen.getByRole('radio', { name: 'Dark' });
    expect(dark).toBeChecked();
    dark.focus();
    await user.keyboard('{ArrowRight}');
    expect(change).toHaveBeenCalledWith('light');
    await user.click(screen.getByText('Light'));
    expect(change).toHaveBeenCalledWith('light');
  });
});
