import { describe, expect, it, vi, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { UIDrawer } from './UIDrawer';
import { UIModal } from './UIModal';
import drawerStyles from './UIDrawer.module.css';
import modalStyles from './UIModal.module.css';

const originalMatchMedia = window.matchMedia;

function mockMobileMedia(matches: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes('767px') ? matches : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as typeof window.matchMedia;
}

describe('shared overlay surfaces', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it('applies the UI kit drawer surface styling hook', () => {
    render(<UIDrawer open title="Details" data-testid="drawer">Drawer body</UIDrawer>);

    expect(document.querySelector('.ant-drawer-content')).toHaveClass(drawerStyles.drawer!);
  });

  it('applies the UI kit modal surface styling hook', () => {
    render(<UIModal open title="Confirm" footer={null}>Modal body</UIModal>);

    expect(document.querySelector('.ant-modal')).toHaveClass(modalStyles.modal!);
  });

  it('renders an interactive grab handle with half/full detents and drag-to-dismiss on mobile bottom sheets', () => {
    mockMobileMedia(true);
    const onClose = vi.fn();

    render(
      <UIDrawer
        open
        title="Apps"
        placement="bottom"
        mobileBottomSheet
        snapPoints={[0.6, 0.92]}
        onClose={onClose}
      >
        <div>Sheet body</div>
      </UIDrawer>,
    );

    const handle = screen.getByTestId('ui-drawer-handle');
    expect(handle).toHaveAttribute('data-sheet-detent', 'half');

    fireEvent.click(handle);
    expect(handle).toHaveAttribute('data-sheet-detent', 'full');

    fireEvent.click(handle);
    expect(handle).toHaveAttribute('data-sheet-detent', 'half');

    // Simulate downward pull past dismiss threshold (jsdom lacks native PointerEvent constructor)
    const makePointerEvent = (type: string, clientX: number, clientY: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
      Object.assign(ev, { pointerId: 1, button: 0, pointerType: 'touch', clientX, clientY });
      return ev;
    };
    handle.dispatchEvent(makePointerEvent('pointerdown', 180, 200));
    window.dispatchEvent(makePointerEvent('pointermove', 180, 360));
    window.dispatchEvent(makePointerEvent('pointerup', 180, 360));

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
