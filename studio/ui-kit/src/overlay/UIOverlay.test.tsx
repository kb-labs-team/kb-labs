import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { UIDrawer } from './UIDrawer';
import { UIModal } from './UIModal';
import { UIPopover } from './UIPopover';
import { UIPopconfirm } from './UIPopconfirm';
import { UITooltip } from './UITooltip';
import { UIDropdown, UIDropdownButton } from '../navigation/UIDropdown';
import drawerStyles from './UIDrawer.module.css';
import modalStyles from './UIModal.module.css';
import overlayStyles from './UIOverlay.module.css';
import dropdownStyles from '../navigation/UIDropdown.module.css';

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

  it('applies overlay constraint classes without clobbering caller overrides', () => {
    render(
      <UIPopover
        open
        title="Status"
        content="Healthy"
        classNames={{ root: 'caller-popover', body: 'caller-popover-body' }}
      >
        <button type="button">Popover trigger</button>
      </UIPopover>,
    );
    const popover = document.querySelector('.ant-popover') as HTMLElement;
    expect(popover).toHaveClass(overlayStyles.popover!);
    expect(popover).toHaveClass(overlayStyles.popoverScrollable!);
    expect(popover).toHaveClass('caller-popover');
    expect(document.querySelector('.ant-popover-inner')).toHaveClass('caller-popover-body');

    render(
      <UIPopconfirm
        open
        title="Disable gateway?"
        description="Requests will fail."
        classNames={{ root: 'caller-popconfirm' }}
      >
        <button type="button">Popconfirm trigger</button>
      </UIPopconfirm>,
    );
    const popconfirm = document.querySelector('.ant-popconfirm') as HTMLElement;
    expect(popconfirm).toHaveClass(overlayStyles.popconfirm!);
    expect(popconfirm).toHaveClass('caller-popconfirm');

    render(
      <UITooltip open title="Long tooltip content" overlayClassName="caller-tooltip">
        <button type="button">Tooltip trigger</button>
      </UITooltip>,
    );
    const tooltip = document.querySelector('.ant-tooltip') as HTMLElement;
    expect(tooltip).toHaveClass(overlayStyles.tooltip!);
    expect(tooltip).toHaveClass('caller-tooltip');

    const { unmount } = render(
      <UIDropdown
        open
        menu={{ items: [{ key: 'settings', label: 'Settings' }] }}
        overlayClassName="caller-dropdown"
      >
        <button type="button">Menu</button>
      </UIDropdown>,
    );
    const dropdown = document.querySelector('.ant-dropdown') as HTMLElement;
    expect(dropdown).toHaveClass(dropdownStyles.menu!);
    expect(dropdown).toHaveClass('caller-dropdown');
    unmount();

    render(
      <UIDropdownButton
        open
        menu={{ items: [{ key: 'edit', label: 'Edit' }] }}
        overlayClassName="caller-dropdown-btn"
      >
        Actions
      </UIDropdownButton>,
    );
    const dropdownBtn = document.querySelector('.ant-dropdown') as HTMLElement;
    expect(dropdownBtn).toHaveClass(dropdownStyles.menu!);
    expect(dropdownBtn).toHaveClass('caller-dropdown-btn');
  });

  // case: S-395.11
  it('constrains auto-height mobile bottom sheets and keeps footer buttons accessible', () => {
    mockMobileMedia(true);

    render(
      <UIDrawer
        open
        title="Filters"
        placement="bottom"
        height="auto"
        mobileBottomSheet
        classNames={{ wrapper: 'caller-wrapper' }}
        styles={{ wrapper: { paddingBottom: 4 } }}
        footer={
          <div>
            <button type="button">Reset</button>
            <button type="button">Done</button>
          </div>
        }
      >
        <div>Long filter list</div>
      </UIDrawer>,
    );

    const root = document.querySelector('.ant-drawer') as HTMLElement;
    const wrapper = document.querySelector('.ant-drawer-content-wrapper') as HTMLElement;
    const content = document.querySelector('.ant-drawer-content') as HTMLElement;
    const footer = document.querySelector('.ant-drawer-footer') as HTMLElement;

    expect(root).toHaveClass(drawerStyles.sheetRoot!);
    expect(wrapper).toHaveClass(drawerStyles.sheetWrapper!);
    expect(wrapper).toHaveClass('caller-wrapper');
    expect(wrapper.style.maxHeight).toContain('100dvh');
    expect(wrapper.style.maxHeight).toContain('24px');
    expect(wrapper.style.maxHeight).toContain('safe-area-inset-top');
    expect(wrapper.style.paddingBottom).toBe('4px');
    expect(content).toHaveClass(drawerStyles.sheet!);
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Reset' }));
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Done' }));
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
    const drawerTitle = document.querySelector('.ant-drawer-title') as HTMLElement;
    const drawerHeader = document.querySelector('.ant-drawer-header') as HTMLElement;
    const closeBtn = document.querySelector('.ant-drawer-close') as HTMLElement;
    expect(drawerTitle).not.toContainElement(handle);
    expect(drawerHeader).not.toContainElement(handle);
    expect(closeBtn).toBeInTheDocument();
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

  it('defaults UITooltip to arrowless and supports opting back into arrow', () => {
    const { unmount } = render(
      <UITooltip open title="Quiet tooltip">
        <button type="button">Trigger</button>
      </UITooltip>,
    );
    expect(document.querySelector('.ant-tooltip')).toBeInTheDocument();
    expect(document.querySelector('.ant-tooltip-arrow')).toBeNull();
    unmount();

    render(
      <UITooltip open arrow title="Arrow tooltip">
        <button type="button">Trigger</button>
      </UITooltip>,
    );
    expect(document.querySelector('.ant-tooltip-arrow')).toBeInTheDocument();
  });

  it('only opens UITooltip on hover when onlyWhenTruncated trigger overflows', () => {
    vi.useFakeTimers();
    try {
      const { unmount } = render(
        <UITooltip onlyWhenTruncated mouseEnterDelay={0} mouseLeaveDelay={0} title="Full text">
          <span data-testid="fit-text">Short</span>
        </UITooltip>,
      );

      const fitEl = screen.getByTestId('fit-text');
      Object.defineProperty(fitEl, 'clientWidth', { value: 120, configurable: true });
      Object.defineProperty(fitEl, 'scrollWidth', { value: 120, configurable: true });
      Object.defineProperty(fitEl, 'clientHeight', { value: 20, configurable: true });
      Object.defineProperty(fitEl, 'scrollHeight', { value: 20, configurable: true });

      fireEvent.mouseEnter(fitEl);
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(document.querySelector('.ant-tooltip')).toBeNull();
      unmount();

      render(
        <UITooltip onlyWhenTruncated mouseEnterDelay={0} mouseLeaveDelay={0} title="Very long truncated text">
          <span data-testid="overflow-text">Very long...</span>
        </UITooltip>,
      );

      const overflowEl = screen.getByTestId('overflow-text');
      Object.defineProperty(overflowEl, 'clientWidth', { value: 80, configurable: true });
      Object.defineProperty(overflowEl, 'scrollWidth', { value: 220, configurable: true });
      Object.defineProperty(overflowEl, 'clientHeight', { value: 20, configurable: true });
      Object.defineProperty(overflowEl, 'scrollHeight', { value: 20, configurable: true });

      fireEvent.mouseEnter(overflowEl);
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(document.querySelector('.ant-tooltip')).toHaveTextContent('Very long truncated text');

      fireEvent.mouseLeave(overflowEl);
      act(() => {
        vi.advanceTimersByTime(50);
      });
      const afterLeave = document.querySelector('.ant-tooltip');
      expect(afterLeave === null || afterLeave.classList.contains('ant-tooltip-hidden')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clamps UIPopover height to available viewport space and respects scrollable and maxHeight props', () => {
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 420 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 200,
      bottom: 232,
      left: 100,
      right: 220,
      width: 120,
      height: 32,
      x: 100,
      y: 200,
      toJSON: () => ({}),
    });

    try {
      const { rerender } = render(
        <UIPopover open placement="topLeft" content={<div>Long content</div>}>
          <button type="button">Anchor</button>
        </UIPopover>,
      );

      let popover = document.querySelector('.ant-popover') as HTMLElement;
      expect(popover).toHaveClass(overlayStyles.popoverScrollable!);
      expect(popover.style.getPropertyValue('--kb-popover-max-height')).toBe('184px');

      rerender(
        <UIPopover open placement="topLeft" maxHeight={240} content={<div>Long content</div>}>
          <button type="button">Anchor</button>
        </UIPopover>,
      );
      popover = document.querySelector('.ant-popover') as HTMLElement;
      expect(popover.style.getPropertyValue('--kb-popover-max-height')).toBe('min(240px, 184px)');

      rerender(
        <UIPopover open placement="topLeft" scrollable={false} content={<div>Compact</div>}>
          <button type="button">Anchor</button>
        </UIPopover>,
      );
      popover = document.querySelector('.ant-popover') as HTMLElement;
      expect(popover).not.toHaveClass(overlayStyles.popoverScrollable!);
      expect(popover.style.getPropertyValue('--kb-popover-max-height')).toBe('');
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
    }
  });
});
