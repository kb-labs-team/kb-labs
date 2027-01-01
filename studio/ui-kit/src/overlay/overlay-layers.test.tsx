/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { UI_OVERLAY_Z_INDEX } from './overlay-layers';
import { UIDrawer } from './UIDrawer';
import { UIModal } from './UIModal';
import { UIConfirmModal } from './UIConfirmModal';

describe('UI overlay z-index hierarchy', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('defines a strictly ascending overlay z-index scale', () => {
    expect(UI_OVERLAY_Z_INDEX.drawer).toBeLessThan(UI_OVERLAY_Z_INDEX.modal);
    expect(UI_OVERLAY_Z_INDEX.modal).toBeLessThan(UI_OVERLAY_Z_INDEX.confirmModal);
    expect(UI_OVERLAY_Z_INDEX.confirmModal).toBeLessThan(UI_OVERLAY_Z_INDEX.popover);
    expect(UI_OVERLAY_Z_INDEX.popover).toBeLessThan(UI_OVERLAY_Z_INDEX.toast);
    expect(UI_OVERLAY_Z_INDEX.toast).toBeLessThan(UI_OVERLAY_Z_INDEX.top);
  });

  it('layers UIModal and UIConfirmModal above UIDrawer and supports custom zIndex overrides', () => {
    render(
      <>
        <UIDrawer open title="Edit policy">
          <span>Drawer content</span>
        </UIDrawer>
        <UIModal open title="Details modal" testId="std-modal">
          <span>Modal content</span>
        </UIModal>
        <UIConfirmModal
          open
          title="Delete policy?"
          description="Confirm removal"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
        <UIModal open title="Top modal" zIndex={710} testId="custom-modal">
          <span>Custom zIndex content</span>
        </UIModal>
      </>,
    );

    const drawerEl = document.body.querySelector('.ant-drawer') as HTMLElement | null;
    expect(drawerEl).not.toBeNull();
    const drawerZ = Number(drawerEl!.style.zIndex);
    expect(drawerZ).toBe(UI_OVERLAY_Z_INDEX.drawer);

    const modalWraps = Array.from(document.body.querySelectorAll('.ant-modal-wrap')) as HTMLElement[];
    const wrapZs = modalWraps.map((el) => Number(el.style.zIndex));
    expect(wrapZs).toContain(UI_OVERLAY_Z_INDEX.modal);
    expect(wrapZs).toContain(UI_OVERLAY_Z_INDEX.confirmModal);
    expect(wrapZs).toContain(710);
    expect(drawerZ).toBeLessThan(UI_OVERLAY_Z_INDEX.modal);
    expect(UI_OVERLAY_Z_INDEX.modal).toBeLessThan(UI_OVERLAY_Z_INDEX.confirmModal);
  });
});
