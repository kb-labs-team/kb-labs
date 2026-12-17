/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { KBNotificationBell } from './kb-notification-bell';

afterEach(cleanup);

describe('KBNotificationBell', () => {
  it.each([
    [0, 'mouse'], [1, 'mouse'], [0, 'keyboard'], [1, 'keyboard'],
  ] as const)('opens with %s unread using %s', async (unreadCount, input) => {
    const user = userEvent.setup();
    render(<KBNotificationBell notifications={[]} unreadCount={unreadCount}
      onMarkAsRead={vi.fn()} onMarkAllAsRead={vi.fn()} onClearAll={vi.fn()} onClearNotification={vi.fn()} />);
    const button = screen.getByRole('button', { name: `Notifications, ${unreadCount} unread logs` });
    expect(button.querySelector('svg')).not.toBeNull();
    if (input === 'mouse') {
      await user.click(button);
    } else {
      await user.tab();
      expect(document.activeElement).toBe(button);
      await user.keyboard('{Enter}');
    }
    expect(await screen.findByText('No critical logs')).toBeDefined();
  });
});
