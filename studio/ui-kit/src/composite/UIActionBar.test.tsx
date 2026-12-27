import * as React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UIActionBar, type UIActionBarGroup } from './UIActionBar';

type ResizeCallback = () => void;

let resizeCallbacks: ResizeCallback[] = [];

function stubLayoutWidths(opts: {
  containerWidth: number;
  itemWidths: Record<string, number>;
  dividerWidth?: number;
  overflowWidth?: number;
}) {
  let currentContainerWidth = opts.containerWidth;

  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      if ((this as HTMLElement).getAttribute('role') === 'toolbar') {
        return currentContainerWidth;
      }
      return 0;
    },
  });

  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const measureId = this.getAttribute('data-measure-id');
    let width = 0;
    if (measureId) {
      width = opts.itemWidths[measureId] ?? 60;
    } else if (this.hasAttribute('data-measure-divider')) {
      width = opts.dividerWidth ?? 1;
    } else if (this.hasAttribute('data-measure-overflow')) {
      width = opts.overflowWidth ?? 30;
    }
    return {
      width,
      height: 30,
      top: 0,
      left: 0,
      right: width,
      bottom: 30,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });

  return {
    setContainerWidth(next: number) {
      currentContainerWidth = next;
      act(() => {
        resizeCallbacks.forEach((cb) => cb());
      });
    },
  };
}

describe('UIActionBar', () => {
  beforeEach(() => {
    resizeCallbacks = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private cb: ResizeCallback;
        constructor(cb: ResizeCallback) {
          this.cb = cb;
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {
          resizeCallbacks = resizeCallbacks.filter((entry) => entry !== this.cb);
        }
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders grouped inline items with hairline dividers between visible groups only', () => {
    const groups: UIActionBarGroup[] = [
      {
        id: 'history',
        items: [
          { id: 'undo', label: 'Undo', iconOnly: true, onClick: vi.fn() },
          { id: 'redo', label: 'Redo', iconOnly: true, onClick: vi.fn(), disabled: true },
        ],
      },
      {
        id: 'empty-hidden',
        items: [{ id: 'nope', label: 'Hidden', hidden: true, onClick: vi.fn() }],
      },
      {
        id: 'view',
        items: [{ id: 'yaml', label: 'YAML', active: true, onClick: vi.fn() }],
      },
      {
        id: 'primary',
        items: [{ id: 'save', label: 'Save', variant: 'primary', pin: true, onClick: vi.fn() }],
      },
    ];

    stubLayoutWidths({
      containerWidth: 600,
      itemWidths: { undo: 30, redo: 30, yaml: 60, save: 80 },
    });

    render(<UIActionBar groups={groups} ariaLabel="Editor toolbar" />);

    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'YAML' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hidden' })).not.toBeInTheDocument();

    // 3 visible non-empty groups => exactly 2 vertical separators
    const separators = screen.getAllByRole('separator');
    expect(separators).toHaveLength(2);
  });

  it('keeps overflowOnly items inside the overflow menu and invokes them', () => {
    const onPublish = vi.fn();
    const groups: UIActionBarGroup[] = [
      {
        id: 'authoring',
        items: [
          { id: 'add', label: 'Add step', onClick: vi.fn() },
          { id: 'publish', label: 'Publish', overflowOnly: true, testId: 'publish-item', onClick: onPublish },
        ],
      },
      {
        id: 'primary',
        items: [{ id: 'save', label: 'Save', variant: 'primary', pin: true, onClick: vi.fn() }],
      },
    ];

    stubLayoutWidths({
      containerWidth: 500,
      itemWidths: { add: 90, save: 80 },
    });

    render(<UIActionBar groups={groups} overflowTestId="more-btn" overflowLabel="More actions" />);

    expect(screen.queryByTestId('publish-item')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('more-btn'));
    expect(screen.getByTestId('publish-item')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('publish-item'));
    expect(onPublish).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('publish-item')).not.toBeInTheDocument();
  });

  it('collapses lower-priority items into overflow when container narrows and hides empty group dividers', () => {
    const onOutline = vi.fn();
    const onLayers = vi.fn();
    const groups: UIActionBarGroup[] = [
      {
        id: 'view',
        items: [
          { id: 'outline', label: 'Outline', priority: 10, active: true, onClick: onOutline },
          { id: 'layers', label: 'Layers', priority: 20, onClick: onLayers },
        ],
      },
      {
        id: 'authoring',
        items: [
          { id: 'add', label: 'Add step', priority: 40, shortcut: '⌘K', onClick: vi.fn() },
        ],
      },
      {
        id: 'primary',
        items: [
          { id: 'save', label: 'Save', variant: 'primary', pin: true, onClick: vi.fn() },
        ],
      },
    ];

    const layout = stubLayoutWidths({
      containerWidth: 500,
      itemWidths: { outline: 70, layers: 70, add: 90, save: 80 },
    });

    render(<UIActionBar groups={groups} overflowTestId="more-btn" />);

    expect(screen.getByRole('button', { name: 'Outline' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Layers' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add step' })).toBeInTheDocument();
    expect(screen.getAllByRole('separator')).toHaveLength(2);

    // Narrow enough that outline (priority 10) and layers (priority 20) collapse, wiping out the 'view' group completely
    layout.setContainerWidth(235);

    expect(screen.queryByRole('button', { name: 'Outline' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Layers' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add step' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    // Only authoring + primary remain => 1 divider
    expect(screen.getAllByRole('separator')).toHaveLength(1);

    // Open overflow menu and click collapsed Outline
    fireEvent.click(screen.getByTestId('more-btn'));
    expect(screen.getByRole('menuitem', { name: 'Outline' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Layers' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Outline' }));
    expect(onOutline).toHaveBeenCalledTimes(1);
  });

  it('supports inline popover items and expands them inside overflow when collapsed', () => {
    const groups: UIActionBarGroup[] = [
      {
        id: 'view',
        items: [
          {
            id: 'layers',
            label: 'Layers',
            priority: 10,
            testId: 'layers-btn',
            popoverContent: <div data-testid="layers-content">Layer toggles</div>,
          },
        ],
      },
      {
        id: 'primary',
        items: [
          { id: 'save', label: 'Save', variant: 'primary', pin: true, onClick: vi.fn() },
        ],
      },
    ];

    const layout = stubLayoutWidths({
      containerWidth: 320,
      itemWidths: { layers: 70, save: 80 },
    });

    render(<UIActionBar groups={groups} overflowTestId="more-btn" />);

    // Inline popover open & Escape close
    fireEvent.click(screen.getByTestId('layers-btn'));
    expect(screen.getByTestId('layers-content')).toBeInTheDocument();
    expect(screen.getByTestId('layers-btn')).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('layers-content')).not.toBeInTheDocument();

    // Collapse layers into overflow menu
    layout.setContainerWidth(120);
    fireEvent.click(screen.getByTestId('more-btn'));
    expect(screen.getByTestId('layers-btn')).toHaveAttribute('role', 'menuitem');
    fireEvent.click(screen.getByTestId('layers-btn'));
    expect(screen.getByTestId('layers-content')).toBeInTheDocument();
  });
});
