// Page & plugin context
export { PageContextProvider, usePageContext, type PageContext } from './page-context.js';
export { ProjectScopeProvider, useProjectScope } from './project-scope-context.js';
export {
  PluginScopeProvider,
  usePluginScope,
  type PluginScopeContextValue,
} from './plugin-scope-context.js';
export {
  StudioLocaleProvider,
  useLocale,
  type StudioLocaleContextValue,
  type LocaleTranslateParams,
} from './locale-context.js';
export { formatIcuMessage, type IcuFormatResult } from './icu-format.js';
export {
  usePluginI18n,
  resolveLocalizedText,
  type UsePluginI18nReturn,
} from './use-plugin-i18n.js';
export { useFormatters, type UseFormattersReturn } from './use-formatters.js';
export {
  ShellBackProvider,
  useShellBack,
  useActiveShellBack,
  type ShellBackConfig,
} from './shell-back-context.js';

// Hooks
export { usePage } from './use-page.js';
export { useEventBus, type UseEventBusReturn } from './use-event-bus.js';
export {
  useData,
  useMutateData,
  fetchStudioPluginData,
  studioFetch,
  setStudioFetchAdapter,
  StudioApiError,
  type StudioFetchAdapter,
  type UseDataOptions,
  type UseDataReturn,
  type UseMutateDataReturn,
  type MutateDataOptions,
  type StudioFetchInit,
} from './use-data.js';
export { useSSE, type UseSSEOptions, type UseSSEReturn, type SSEConnectionStatus } from './use-sse.js';
export { useElapsedTimer } from './use-elapsed-timer.js';
export { useInfiniteData, type UseInfiniteDataOptions, type UseInfiniteDataReturn } from './use-infinite-data.js';
export { useWebSocket, type UseWebSocketOptions, type UseWebSocketReturn, type WebSocketStatus } from './use-websocket.js';
export { usePermissions, type UsePermissionsReturn } from './use-permissions.js';
export { useNavigation, type UseNavigationReturn } from './use-navigation.js';
export { useNotification, type UseNotificationReturn, type NotificationType } from './use-notification.js';
export { useTheme, type UseThemeReturn, type SemanticTokens } from './use-theme.js';
export { useMediaQuery } from './use-media-query.js';
export { useViewport, type UseViewportReturn } from './use-viewport.js';
export { useContainerSize, type UseContainerSizeReturn } from './use-container-size.js';
export {
  getStudioHostBridge,
  useHostBridge,
  type NativeAppUpdateStatus,
  type StudioHostBridge,
  type StudioHostNotification,
  type StudioHostPlatform,
} from './use-host-bridge.js';
export {
  StudioSurfaceProvider,
  StudioSurfaceHostProvider,
  useStudioSurface,
  useStudioSurfaceHost,
  UISurfaceSlot,
  type StudioSurfaceAttention,
  type StudioSurfaceHostBridge,
  type StudioSurfaceContextValue,
  type StudioSurfaceSlotProps,
  type StudioSurfaceHostRenderer,
} from './surface-context.js';
export {
  STUDIO_SYSTEM_CLIENTS,
  StudioSystemHostProvider,
  useStudioSystem,
  isValidStudioSystemTarget,
  type StudioSystemExternalMcpClient,
  type StudioSystemTarget,
  type StudioSystemOpenOptions,
  type StudioSystemOpenResult,
  type StudioSystemBridge,
} from './system-context.js';
export {
  useNativeAppUpdate,
  type UseNativeAppUpdateResult,
} from './use-native-app-update.js';

// Ant Design theme adapter — for wrapping plugin pages with studio theme
export { createStudioTheme, getAntDesignTokens, getAntDesignComponents, getThemeAlgorithm } from './theme-adapter.js';
