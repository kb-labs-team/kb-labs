/**
 * @module @kb-labs/studio-sdk
 *
 * Studio SDK — single import for plugin page authors.
 * Re-exports hooks, UIKit components, and types from studio packages.
 *
 * @example
 * ```tsx
 * import { useData, usePermissions, useNotification, Table, Button, PageLayout } from '@kb-labs/sdk/studio';
 * ```
 */

// ─── Hooks ──────────────────────────────────────────────────────────

export {
  usePage,
  useEventBus,
  useData,
  useMutateData,
  useSSE,
  useElapsedTimer,
  useInfiniteData,
  useWebSocket,
  usePermissions,
  useNavigation,
  useNotification,
  useTheme,
  useProjectScope,
  useShellBack,
  fetchStudioPluginData,
  studioFetch,
  StudioApiError,
  useMediaQuery,
  useViewport,
  useContainerSize,
  useHostBridge,
  getStudioHostBridge,
  StudioSurfaceProvider,
  StudioSurfaceHostProvider,
  useStudioSurface,
  useStudioSurfaceHost,
  UISurfaceSlot,
  STUDIO_SYSTEM_CLIENTS,
  StudioSystemHostProvider,
  useStudioSystem,
  isValidStudioSystemTarget,
  useLocale,
  usePluginI18n,
  useFormatters,
  usePluginScope,
  PluginScopeProvider,
  StudioLocaleProvider,
  formatIcuMessage,
  resolveLocalizedText,
} from '@kb-labs/studio-hooks';

export type {
  PageContext,
  UseEventBusReturn,
  UseDataOptions,
  UseDataReturn,
  UseMutateDataReturn,
  StudioFetchInit,
  UseSSEOptions,
  UseSSEReturn,
  SSEConnectionStatus,
  UseInfiniteDataOptions,
  UseInfiniteDataReturn,
  UseWebSocketOptions,
  UseWebSocketReturn,
  WebSocketStatus,
  UsePermissionsReturn,
  UseNavigationReturn,
  UseNotificationReturn,
  UseThemeReturn,
  SemanticTokens,
  ShellBackConfig,
  NotificationType,
  UseViewportReturn,
  UseContainerSizeReturn,
  StudioHostBridge,
  StudioHostNotification,
  StudioHostPlatform,
  StudioSurfaceAttention,
  StudioSurfaceHostBridge,
  StudioSurfaceContextValue,
  StudioSurfaceSlotProps,
  StudioSurfaceHostRenderer,
  StudioSystemExternalMcpClient,
  StudioSystemTarget,
  StudioSystemOpenOptions,
  StudioSystemOpenResult,
  StudioSystemBridge,
  StudioLocaleContextValue,
  LocaleTranslateParams,
  PluginScopeContextValue,
  UsePluginI18nReturn,
  UseFormattersReturn,
  IcuFormatResult,
} from '@kb-labs/studio-hooks';

// ─── Design tokens ──────────────────────────────────────────────────

export {
  breakpoints,
  containerBreakpoints,
  MEDIA_QUERIES,
  resolveViewportTier,
  resolveContainerTier,
  colors,
  spacing,
  typography,
  radius,
  shadows,
  motionDuration,
  motionEase,
  lightTheme,
  darkTheme,
  lightSemanticColors,
  darkSemanticColors,
} from '@kb-labs/studio-ui-core';

export type {
  BreakpointKey,
  ContainerBreakpointKey,
  ViewportTier,
} from '@kb-labs/studio-ui-core';

// ─── EventBus types ─────────────────────────────────────────────────

export type { EventMeta, EventHandler } from '@kb-labs/studio-event-bus';

// ─── UIKit components ───────────────────────────────────────────────

export * from '@kb-labs/studio-ui-kit';

// ─── Localization contracts ─────────────────────────────────────────

export {
  SUPPORTED_STUDIO_LOCALES,
  normalizeStudioLocale,
} from '@kb-labs/plugin-contracts/i18n';

export type {
  SupportedStudioLocale,
  LocalePreference,
  PluginI18nManifest,
  PluginI18nManifestOverlay,
  PluginI18nDictionaryV1,
  StudioPluginI18nV2,
  LocalizedText,
} from '@kb-labs/plugin-contracts/i18n';

// ─── DevTools (for plugin developers) ───────────────────────────────

export { devToolsStore, GenericChannel } from '@kb-labs/studio-devtools';
export type { DevToolsChannel, DevToolsPlugin, MFEvent, EventBusEvent } from '@kb-labs/studio-devtools';

// ─── Manifest types ─────────────────────────────────────────────────

export {
  STUDIO_NAVIGATION_SECTIONS,
  normalizeStudioNavigationSection,
} from '@kb-labs/plugin-contracts/studio-navigation';

export type {
  StudioConfig,
  StudioNavigationConfig,
  StudioNavigationSection,
  StudioPageEntry,
  StudioMenuEntry,
  StudioPanelEntry,
} from '@kb-labs/plugin-contracts';

export type {
  StudioPanelDestination,
  StudioPanelProps,
  StudioAttention,
  StudioAttentionModule,
  StudioSurfaceProvider as StudioSurfaceProviderKind,
  StudioSurfacePlacement,
  StudioSurfaceEntry,
  StudioSurfaceDescriptor,
} from '@kb-labs/plugin-contracts';

export interface StudioPanelModule {
  default: (props: import('@kb-labs/plugin-contracts').StudioPanelProps) => unknown;
}
