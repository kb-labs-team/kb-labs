import { ConfigProvider, theme } from 'antd';
import { render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { UIForm, UIFormItem } from './UIForm';
import { UIFormBuilder } from './UIFormBuilder';
import { UIInput } from './UIInput';

function ControlHeightReadout() {
  const { token } = theme.useToken();
  return <output aria-label="form control height">{token.controlHeight}</output>;
}

describe('form control density', () => {
  beforeAll(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  it('uses 36px fields while preserving 32px controls outside the form', () => {
    render(
      <ConfigProvider theme={{ token: { controlHeight: 32 } }}>
        <>
          <ControlHeightReadout />
          <UIForm>
            <UIFormItem name="name"><UIInput /></UIFormItem>
            <ControlHeightReadout />
          </UIForm>
        </>
      </ConfigProvider>,
    );

    expect(screen.getAllByLabelText('form control height').map((node) => node.textContent)).toEqual(['32', '36']);
  });

  it('applies the same field density to UIFormBuilder controls', () => {
    render(
      <ConfigProvider theme={{ token: { controlHeight: 32 } }}>
        <UIFormBuilder
          definition={{
            sections: [{ fields: [{ name: 'probe', label: 'Probe', type: 'custom', render: () => <ControlHeightReadout /> }] }],
          }}
          onSubmit={() => undefined}
        />
      </ConfigProvider>,
    );

    expect(screen.getByLabelText('form control height')).toHaveTextContent('36');
  });
});
