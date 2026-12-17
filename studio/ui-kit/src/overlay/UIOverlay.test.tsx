import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { UIDrawer } from './UIDrawer';
import { UIModal } from './UIModal';
import drawerStyles from './UIDrawer.module.css';
import modalStyles from './UIModal.module.css';

describe('shared overlay surfaces', () => {
  it('applies the UI kit drawer surface styling hook', () => {
    render(<UIDrawer open title="Details" data-testid="drawer">Drawer body</UIDrawer>);

    expect(document.querySelector('.ant-drawer-content')).toHaveClass(drawerStyles.drawer!);
  });

  it('applies the UI kit modal surface styling hook', () => {
    render(<UIModal open title="Confirm" footer={null}>Modal body</UIModal>);

    expect(document.querySelector('.ant-modal')).toHaveClass(modalStyles.modal!);
  });
});
