import { theme as antdTheme, type ThemeConfig } from 'antd';

/**
 * Concrete monochrome Ant Design theme matching KB Labs Studio's design system.
 * Concrete hex/rgba values ensure Ant Design never falls back to default blue (#1677ff)
 * when computing derived hover/active/contrast tokens inside docs previews.
 */
export function createDocsStudioTheme(isDark: boolean): ThemeConfig {
  const bgPrimary = isDark ? '#09090B' : '#FAFAFA';
  const bgSecondary = isDark ? '#0F1014' : '#FFFFFF';
  const bgTertiary = isDark ? '#15161C' : '#F2F3F5';
  const bgHover = isDark ? '#1C1E26' : '#ECEEF0';
  const textPrimary = isDark ? '#ECEEF4' : '#09090B';
  const textSecondary = isDark ? '#949BA8' : '#52525B';
  const textTertiary = isDark ? '#68707E' : '#71717A';
  const primaryText = isDark ? '#09090B' : '#FAFAFA';
  const primaryHover = isDark ? '#FFFFFF' : '#27272A';
  const primaryActive = isDark ? '#D4D4D8' : '#18181B';
  const borderPrimary = isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(9, 9, 11, 0.09)';
  const borderSecondary = isDark ? 'rgba(255, 255, 255, 0.17)' : 'rgba(9, 9, 11, 0.18)';
  const success = isDark ? '#22C55E' : '#16A34A';
  const warning = isDark ? '#EAB308' : '#F59E0B';
  const error = isDark ? '#EF4444' : '#DC2626';
  const info = isDark ? '#949BA8' : '#52525B';
  const focusOutline = isDark ? 'rgba(236, 238, 244, 0.16)' : 'rgba(9, 9, 11, 0.12)';

  return {
    algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      colorPrimary: textPrimary,
      colorPrimaryHover: primaryHover,
      colorPrimaryActive: primaryActive,
      colorPrimaryBg: bgTertiary,
      colorPrimaryBgHover: bgHover,
      colorPrimaryBorder: borderSecondary,
      colorPrimaryBorderHover: textSecondary,
      colorPrimaryText: textPrimary,
      colorPrimaryTextHover: primaryHover,
      colorPrimaryTextActive: primaryActive,
      colorLink: textPrimary,
      colorLinkHover: textSecondary,
      colorLinkActive: primaryActive,
      colorSuccess: success,
      colorWarning: warning,
      colorError: error,
      colorInfo: info,
      colorBgBase: bgPrimary,
      colorBgContainer: bgSecondary,
      colorBgElevated: bgSecondary,
      colorBgLayout: bgPrimary,
      colorBgSpotlight: isDark ? '#ECEEF4' : '#18181B',
      colorBgMask: 'rgba(9, 9, 11, 0.56)',
      colorText: textPrimary,
      colorTextBase: textPrimary,
      colorTextSecondary: textSecondary,
      colorTextTertiary: textTertiary,
      colorTextQuaternary: textTertiary,
      colorTextHeading: textPrimary,
      colorTextLabel: textSecondary,
      colorTextDescription: textSecondary,
      colorTextPlaceholder: textTertiary,
      colorTextLightSolid: primaryText,
      colorBorder: borderPrimary,
      colorBorderSecondary: borderSecondary,
      colorSplit: borderPrimary,
      colorFill: bgTertiary,
      colorFillSecondary: bgTertiary,
      colorFillTertiary: bgPrimary,
      colorFillQuaternary: bgPrimary,
      controlOutline: focusOutline,
      controlOutlineWidth: 2,
      controlItemBgHover: bgHover,
      controlItemBgActive: bgTertiary,
      controlItemBgActiveHover: bgHover,
      borderRadius: 6,
      borderRadiusLG: 8,
      borderRadiusSM: 4,
      borderRadiusXS: 2,
      controlHeight: 32,
      controlHeightSM: 28,
      controlHeightLG: 36,
      fontSize: 13,
      fontFamily: "var(--font-body), 'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
      boxShadow: isDark ? '0 4px 16px rgba(0, 0, 0, 0.5)' : '0 4px 16px rgba(0, 0, 0, 0.06)',
      boxShadowSecondary: isDark ? '0 8px 24px rgba(0, 0, 0, 0.6)' : '0 8px 24px rgba(0, 0, 0, 0.08)',
    },
    components: {
      Button: {
        colorPrimary: textPrimary,
        colorPrimaryHover: primaryHover,
        colorPrimaryActive: primaryActive,
        primaryColor: primaryText,
        solidTextColor: primaryText,
        primaryShadow: 'none',
        defaultBg: 'transparent',
        defaultColor: textPrimary,
        defaultBorderColor: borderSecondary,
        defaultHoverBg: bgHover,
        defaultHoverColor: textPrimary,
        defaultHoverBorderColor: borderSecondary,
        defaultActiveBg: bgHover,
        defaultActiveColor: textPrimary,
        defaultActiveBorderColor: textSecondary,
        defaultShadow: 'none',
        dangerShadow: 'none',
        dangerColor: '#FFFFFF',
        fontWeight: 500,
        contentFontSize: 13,
        contentFontSizeLG: 14,
        paddingInline: 12,
      },
      Input: {
        colorBgContainer: bgSecondary,
        colorBorder: borderPrimary,
        hoverBorderColor: borderSecondary,
        activeBorderColor: textSecondary,
        activeShadow: `0 0 0 2px ${focusOutline}`,
      },
      Select: {
        colorBgContainer: bgSecondary,
        colorBgElevated: bgSecondary,
        colorBorder: borderPrimary,
        colorPrimary: textPrimary,
        optionSelectedBg: bgTertiary,
        optionSelectedColor: textPrimary,
        optionActiveBg: bgHover,
        optionSelectedFontWeight: 500,
      },
      Tabs: {
        colorPrimary: textPrimary,
        itemSelectedColor: textPrimary,
        itemHoverColor: textPrimary,
        itemActiveColor: textPrimary,
        inkBarColor: textPrimary,
        titleFontSize: 13,
      },
      Segmented: {
        trackBg: bgTertiary,
        itemSelectedBg: bgSecondary,
        itemSelectedColor: textPrimary,
        itemHoverBg: bgHover,
        colorTextLabel: textSecondary,
      },
      Switch: {
        colorPrimary: textPrimary,
        colorPrimaryHover: primaryHover,
        handleBg: primaryText,
      },
      Checkbox: {
        colorPrimary: textPrimary,
        colorPrimaryHover: primaryHover,
        colorBorder: borderSecondary,
      },
      Radio: {
        colorPrimary: textPrimary,
        buttonSolidCheckedBg: textPrimary,
        buttonSolidCheckedColor: primaryText,
        buttonSolidCheckedHoverBg: primaryHover,
      },
      Card: {
        colorBgContainer: bgSecondary,
        colorBorderSecondary: borderPrimary,
        headerBg: bgSecondary,
        actionsBg: bgTertiary,
        boxShadowTertiary: 'none',
      },
      Modal: {
        contentBg: bgSecondary,
        headerBg: bgSecondary,
        footerBg: bgSecondary,
        borderRadiusLG: 12,
      },
      Drawer: {
        colorBgElevated: bgSecondary,
      },
      Alert: {
        colorInfo: textSecondary,
        colorInfoBg: bgTertiary,
        colorInfoBorder: borderSecondary,
        colorBgContainer: bgSecondary,
      },
      Table: {
        headerBg: bgTertiary,
        headerColor: textSecondary,
        colorBgContainer: bgSecondary,
        rowHoverBg: bgHover,
        rowSelectedBg: bgTertiary,
        borderColor: borderPrimary,
      },
      Tag: {
        defaultBg: bgTertiary,
        defaultColor: textPrimary,
        colorBorder: borderSecondary,
        borderRadiusSM: 5,
      },
      Tooltip: {
        colorBgSpotlight: isDark ? '#ECEEF4' : '#18181B',
        colorTextLightSolid: isDark ? '#09090B' : '#FAFAFA',
      },
    },
  };
}
