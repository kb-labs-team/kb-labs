/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { UIInspectorPanel } from './UIInspectorPanel';
import { UIInspectorSection } from './UIInspectorSection';
import styles from './UIInspectorPanel.module.css';

describe('UIInspectorPanel & UIInspectorSection', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('renders sticky header, breadcrumb back button, close button, and collapsible section', () => {
    const onBack = vi.fn();
    const onClose = vi.fn();

    render(
      <UIInspectorPanel
        open
        side="right"
        defaultWidth={360}
        title="wait_scan_report"
        subtitle="builtin:wait-event"
        backLabel="security-scan"
        onBack={onBack}
        onClose={onClose}
        testId="test-inspector"
      >
        <UIInspectorSection title="Params" defaultOpen>
          <div>event field</div>
        </UIInspectorSection>
        <UIInspectorSection title="Advanced" collapsible defaultOpen={false} badge={2}>
          <div>step id field</div>
        </UIInspectorSection>
      </UIInspectorPanel>,
    );

    expect(screen.getByText('wait_scan_report')).toBeTruthy();
    expect(screen.getByText('event field')).toBeTruthy();
    expect(screen.queryByText('step id field')).toBeNull();

    fireEvent.click(screen.getByTestId('test-inspector-back-btn'));
    expect(onBack).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByTestId('test-inspector-close-btn'));
    expect(onClose).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: /Advanced/i }));
    expect(screen.getByText('step id field')).toBeTruthy();
  });

  it('applies independent desktop and mobile visibility classes', () => {
    const { rerender } = render(
      <UIInspectorPanel open={false} mobileOpen title="Summary" testId="vis-inspector">
        <div>Body</div>
      </UIInspectorPanel>,
    );

    const panel = screen.getByTestId('vis-inspector');
    const expectClass = (cls: string | undefined, expected: boolean) => {
      expect(typeof cls).toBe('string');
      expect(cls && cls.length > 0).toBe(true);
      expect(panel.classList.contains(cls ?? '')).toBe(expected);
    };

    expect(panel.getAttribute('data-open')).toBe('false');
    expect(panel.getAttribute('data-mobile-open')).toBe('true');
    expectClass(styles.closedDesktop, true);
    expectClass(styles.closedMobile, false);
    expectClass(styles.mobileOpen, true);

    rerender(
      <UIInspectorPanel open mobileOpen={false} title="Summary" testId="vis-inspector">
        <div>Body</div>
      </UIInspectorPanel>,
    );

    expect(panel.getAttribute('data-open')).toBe('true');
    expect(panel.getAttribute('data-mobile-open')).toBe('false');
    expectClass(styles.closedDesktop, false);
    expectClass(styles.closedMobile, true);
    expectClass(styles.mobileOpen, false);
  });

  it('drags to resize with clamping, persists width, and resets to default on double-click', () => {
    render(
      <UIInspectorPanel
        open
        side="right"
        defaultWidth={352}
        minWidth={300}
        maxWidth={500}
        storageKey="inspector-width-test"
        resizeHandleLabel="Resize inspector"
        resetWidthLabel="Double-click to reset"
        title="Summary"
        testId="drag-inspector"
      >
        <div>Body</div>
      </UIInspectorPanel>,
    );

    const panel = screen.getByTestId('drag-inspector');
    const handle = screen.getByTestId('drag-inspector-resize-handle');

    expect(handle.getAttribute('aria-label')).toBe('Resize inspector');
    expect(handle.getAttribute('title')).toBe('Double-click to reset');
    expect(handle.getAttribute('aria-valuenow')).toBe('352');
    expect(handle.getAttribute('aria-valuemin')).toBe('300');
    expect(handle.getAttribute('aria-valuemax')).toBe('500');

    // Drag left by 80px on right-side panel -> widens to 432px
    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 520, pointerId: 1 });
    expect(panel.style.width).toBe('432px');

    fireEvent.pointerUp(window, { clientX: 520, pointerId: 1 });
    expect(panel.style.width).toBe('432px');
    expect(window.localStorage.getItem('inspector-width-test')).toBe('432');

    // Double-click resets width back to defaultWidth and persists it
    fireEvent.doubleClick(handle);
    expect(panel.style.width).toBe('352px');
    expect(window.localStorage.getItem('inspector-width-test')).toBe('352');

    // Clamps to maxWidth and minWidth
    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 2 });
    fireEvent.pointerUp(window, { clientX: 100, pointerId: 2 });
    expect(panel.style.width).toBe('500px');

    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 3 });
    fireEvent.pointerUp(window, { clientX: 1000, pointerId: 3 });
    expect(panel.style.width).toBe('300px');
  });

  it('cleans up resize listeners on pointercancel and unmount', () => {
    const removeWindowListenerSpy = vi.spyOn(window, 'removeEventListener');

    const { unmount } = render(
      <UIInspectorPanel
        open
        side="right"
        defaultWidth={352}
        minWidth={300}
        maxWidth={500}
        title="Summary"
        testId="cancel-inspector"
      >
        <div>Body</div>
      </UIInspectorPanel>,
    );

    const panel = screen.getByTestId('cancel-inspector');
    const handle = screen.getByTestId('cancel-inspector-resize-handle');

    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 550, pointerId: 1 });
    expect(panel.style.width).toBe('402px');

    fireEvent.pointerCancel(window, { pointerId: 1 });
    expect(removeWindowListenerSpy).toHaveBeenCalledWith('pointermove', expect.any(Function));
    expect(removeWindowListenerSpy).toHaveBeenCalledWith('pointerup', expect.any(Function));
    expect(removeWindowListenerSpy).toHaveBeenCalledWith('pointercancel', expect.any(Function));

    // Subsequent pointerMove must be ignored after cancel
    fireEvent.pointerMove(window, { clientX: 400, pointerId: 1 });
    expect(panel.style.width).toBe('402px');

    // Start another drag and unmount mid-drag
    removeWindowListenerSpy.mockClear();
    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 2 });
    unmount();

    expect(removeWindowListenerSpy).toHaveBeenCalledWith('pointermove', expect.any(Function));
    expect(removeWindowListenerSpy).toHaveBeenCalledWith('pointerup', expect.any(Function));
    expect(removeWindowListenerSpy).toHaveBeenCalledWith('pointercancel', expect.any(Function));

    removeWindowListenerSpy.mockRestore();
  });

  it('ignores pointermove, pointerup, pointercancel, and lostpointercapture from unrelated pointers', () => {
    render(
      <UIInspectorPanel
        open
        side="right"
        defaultWidth={352}
        minWidth={300}
        maxWidth={500}
        storageKey="inspector-multipointer-test"
        title="Summary"
        testId="mp-inspector"
      >
        <div>Body</div>
      </UIInspectorPanel>,
    );

    const panel = screen.getByTestId('mp-inspector');
    const handle = screen.getByTestId('mp-inspector-resize-handle');

    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 1 });

    // Unrelated pointer events must be ignored and must not terminate the active drag
    fireEvent.pointerMove(window, { clientX: 450, pointerId: 2 });
    expect(panel.style.width).toBe('352px');

    fireEvent.pointerCancel(window, { pointerId: 2 });
    const unrelatedLostCapture = new Event('lostpointercapture');
    Object.defineProperty(unrelatedLostCapture, 'pointerId', { value: 2 });
    handle.dispatchEvent(unrelatedLostCapture);
    fireEvent.pointerUp(window, { clientX: 450, pointerId: 2 });
    expect(panel.style.width).toBe('352px');
    expect(window.localStorage.getItem('inspector-multipointer-test')).toBeNull();

    // Active pointer continues resizing and commits on pointerUp
    fireEvent.pointerMove(window, { clientX: 540, pointerId: 1 });
    expect(panel.style.width).toBe('412px');
    fireEvent.pointerUp(window, { clientX: 540, pointerId: 1 });
    expect(panel.style.width).toBe('412px');
    expect(window.localStorage.getItem('inspector-multipointer-test')).toBe('412');

    // Subsequent lostpointercapture for matching pointer ends drag cleanly
    fireEvent.pointerDown(handle, { clientX: 540, pointerId: 3 });
    fireEvent.pointerMove(window, { clientX: 500, pointerId: 3 });
    expect(panel.style.width).toBe('452px');
    const matchingLostCapture = new Event('lostpointercapture');
    Object.defineProperty(matchingLostCapture, 'pointerId', { value: 3 });
    handle.dispatchEvent(matchingLostCapture);
    fireEvent.pointerMove(window, { clientX: 420, pointerId: 3 });
    expect(panel.style.width).toBe('452px');
  });

  it('ignores a second pointerdown while a drag is active so the original pointer retains ownership', () => {
    render(
      <UIInspectorPanel
        open
        side="right"
        defaultWidth={352}
        minWidth={300}
        maxWidth={500}
        storageKey="inspector-second-pointerdown-test"
        title="Summary"
        testId="steal-inspector"
      >
        <div>Body</div>
      </UIInspectorPanel>,
    );

    const panel = screen.getByTestId('steal-inspector');
    const handle = screen.getByTestId('steal-inspector-resize-handle');

    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 560, pointerId: 1 });
    expect(panel.style.width).toBe('392px');

    // Second touch starts on the handle mid-drag and must not steal ownership
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 2 });
    expect(panel.style.width).toBe('392px');
    fireEvent.pointerUp(window, { clientX: 300, pointerId: 2 });
    expect(panel.style.width).toBe('392px');
    expect(window.localStorage.getItem('inspector-second-pointerdown-test')).toBeNull();

    // Original pointer still owns the drag and finishes cleanly
    fireEvent.pointerMove(window, { clientX: 520, pointerId: 1 });
    expect(panel.style.width).toBe('432px');
    fireEvent.pointerUp(window, { clientX: 520, pointerId: 1 });
    expect(panel.style.width).toBe('432px');
    expect(window.localStorage.getItem('inspector-second-pointerdown-test')).toBe('432');

    // Once released, a new drag from another pointer works normally
    fireEvent.pointerDown(handle, { clientX: 520, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 500, pointerId: 2 });
    expect(panel.style.width).toBe('452px');
    fireEvent.pointerUp(window, { clientX: 500, pointerId: 2 });
    expect(window.localStorage.getItem('inspector-second-pointerdown-test')).toBe('452');
  });

  it('supports keyboard resizing respecting panel side direction', () => {
    const { rerender } = render(
      <UIInspectorPanel
        open
        side="right"
        defaultWidth={360}
        minWidth={300}
        maxWidth={500}
        storageKey="inspector-kbd-test"
        title="Summary"
        testId="kbd-inspector"
      >
        <div>Body</div>
      </UIInspectorPanel>,
    );

    const panel = screen.getByTestId('kbd-inspector');
    const handle = screen.getByTestId('kbd-inspector-resize-handle');

    expect(handle.getAttribute('tabindex')).toBe('0');

    // Right panel: ArrowLeft widens, Shift+ArrowRight narrows by 48
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(panel.style.width).toBe('376px');
    expect(handle.getAttribute('aria-valuenow')).toBe('376');
    expect(window.localStorage.getItem('inspector-kbd-test')).toBe('376');

    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    expect(panel.style.width).toBe('328px');

    fireEvent.keyDown(handle, { key: 'Home' });
    expect(panel.style.width).toBe('300px');

    fireEvent.keyDown(handle, { key: 'End' });
    expect(panel.style.width).toBe('500px');

    // Left panel: ArrowRight widens, ArrowLeft narrows
    rerender(
      <UIInspectorPanel
        open
        side="left"
        defaultWidth={360}
        minWidth={300}
        maxWidth={500}
        title="Outline"
        testId="kbd-inspector"
      >
        <div>Body</div>
      </UIInspectorPanel>,
    );

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(panel.style.width).toBe('484px');

    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(panel.style.width).toBe('500px');
  });

  it('supports controlled width and onWidthChange callback on drag and double-click reset', () => {
    const onWidthChange = vi.fn();
    const { rerender } = render(
      <UIInspectorPanel
        open
        side="right"
        width={460}
        onWidthChange={onWidthChange}
        defaultWidth={460}
        minWidth={360}
        maxWidth={960}
        title="Inspector"
        testId="ctrl-inspector"
      >
        <div>Body</div>
      </UIInspectorPanel>,
    );

    const panel = screen.getByTestId('ctrl-inspector');
    const handle = screen.getByTestId('ctrl-inspector-resize-handle');
    expect(panel.style.width).toBe('460px');

    rerender(
      <UIInspectorPanel
        open
        side="right"
        width={860}
        onWidthChange={onWidthChange}
        defaultWidth={460}
        minWidth={360}
        maxWidth={960}
        title="Inspector"
        testId="ctrl-inspector"
      >
        <div>Body</div>
      </UIInspectorPanel>,
    );
    expect(panel.style.width).toBe('860px');

    fireEvent.pointerDown(handle, { clientX: 800, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 740, pointerId: 2 });
    expect(onWidthChange).toHaveBeenCalledWith(920);
    fireEvent.pointerUp(window, { clientX: 740, pointerId: 2 });

    fireEvent.doubleClick(handle);
    expect(onWidthChange).toHaveBeenCalledWith(460);
  });
});
