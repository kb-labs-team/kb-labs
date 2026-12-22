// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UITimestamp } from './UITimestamp';

describe('UITimestamp', () => {
  it('renders fallback for missing or invalid values', () => {
    const { rerender } = render(<UITimestamp value={null} />);
    expect(screen.getByText('—')).toBeDefined();
    rerender(<UITimestamp value="not-a-date" fallback="Never" />);
    expect(screen.getByText('Never')).toBeDefined();
  });

  it('renders semantic <time> with tabular numerals and dateTime ISO', () => {
    const { container } = render(<UITimestamp value="2026-12-22T09:26:00.000Z" mode="compact" timeZone="UTC" />);
    const time = container.querySelector('time');
    expect(time).not.toBeNull();
    expect(time?.getAttribute('dateTime')).toBe('2026-12-22T09:26:00.000Z');
    expect(time?.style.fontVariantNumeric).toBe('tabular-nums');
  });
});
