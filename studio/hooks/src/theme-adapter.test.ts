import { expect, it } from 'vitest';
import { getAntDesignComponents, getAntDesignTokens } from './theme-adapter';

// case: S-352.1
it('keeps the inverse primary action separate from the blue interaction color', () => {
  const { Button } = getAntDesignComponents()!;
  expect(Button).toMatchObject({
    colorPrimary: 'var(--text-primary)',
    primaryColor: 'var(--bg-primary)',
    primaryShadow: 'none',
    defaultShadow: 'none',
  });
  expect(getAntDesignTokens()?.colorPrimary).toContain('--link');
});

// case: S-352.2
it('keeps static panels flat and formats metric values consistently', () => {
  const { Card, Statistic } = getAntDesignComponents()!;
  expect(Card).toMatchObject({ bodyPadding: 16, headerFontSize: 15 });
  expect(Statistic).toMatchObject({ contentFontSize: 20, titleFontSize: 12 });
});

// case: S-352.3
it('uses a shared compact scale across navigation, fields, and overlays', () => {
  expect(getAntDesignTokens()).toMatchObject({
    borderRadius: 6, borderRadiusLG: 8, controlHeight: 32, controlHeightLG: 36,
    fontSizeHeading3: 20, motionDurationFast: '0.14s', motionDurationMid: '0.2s', motionDurationSlow: '0.28s',
  });
  expect(getAntDesignComponents()?.Menu).toMatchObject({
    itemHeight: 32, itemSelectedBg: 'var(--bg-tertiary)', itemSelectedColor: 'var(--text-primary)',
  });
});

it('separates elevated surfaces, semantic tints, monochrome selection, and tooltip contrast', () => {
  const tokens = getAntDesignTokens()!;
  const components = getAntDesignComponents()!;
  const elevated = 'var(--bg-elevated, var(--bg-secondary, #FFFFFF))';

  expect(tokens).toMatchObject({
    colorBgElevated: elevated,
    colorSuccessBg: 'var(--status-success-bg, var(--bg-tertiary))',
    colorWarningBg: 'var(--status-warning-bg, var(--bg-tertiary))',
    colorErrorBg: 'var(--status-error-bg, var(--bg-tertiary))',
    colorInfoBg: 'var(--status-info-bg, var(--bg-tertiary))',
  });
  expect(components.Select).toMatchObject({
    colorBgElevated: elevated,
    optionSelectedBg: 'var(--bg-elevated-selected, var(--bg-tertiary))',
    optionActiveBg: 'var(--bg-elevated-hover, var(--bg-hover))',
  });
  expect(components.Dropdown).toMatchObject({
    colorBgElevated: elevated,
    controlItemBgActive: 'var(--bg-elevated-selected, var(--bg-tertiary))',
    controlItemBgActiveHover: 'var(--bg-elevated-hover, var(--bg-hover))',
    colorPrimary: 'var(--text-primary)',
    colorPrimaryHover: 'var(--text-primary)',
  });
  expect(components.Popover?.colorBgElevated).toBe(elevated);
  expect(components.DatePicker?.colorBgElevated).toBe(elevated);
  expect(components.TreeSelect?.colorBgElevated).toBe(elevated);
  expect(components.Cascader?.colorBgElevated).toBe(elevated);
  expect(components.Tooltip).toMatchObject({
    colorBgSpotlight: 'var(--tooltip-bg, #18181B)',
    colorText: 'var(--tooltip-text, #FAFAFA)',
    colorTextLightSolid: 'var(--tooltip-text, #FAFAFA)',
  });
  expect(components.Tabs).toMatchObject({
    colorPrimary: 'var(--text-primary)',
    itemActiveColor: 'var(--text-primary)',
    inkBarColor: 'var(--text-primary)',
  });
  expect(components.Segmented?.itemSelectedBg).toBe('var(--bg-elevated, var(--bg-secondary))');
});
