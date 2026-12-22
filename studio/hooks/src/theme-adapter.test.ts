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
