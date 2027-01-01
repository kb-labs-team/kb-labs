// Loader
export { initFederation, registerFederationRemotes, syncRemoteEntry, loadPageComponent, loadPluginModule, PageLoadError, resetFederation } from './widget-loader.js';
export {
  loadPluginLocaleDictionary,
  getCachedPluginLocaleDictionary,
  clearPluginLocaleCache,
  type LocaleFetchScope,
} from './locale-loader.js';

// Components
export { PageContainer, type PageContainerProps } from './page-container.js';
export { PluginPanelContainer, type PluginPanelContainerProps } from './panel-container.js';
export { SurfaceContainer, type SurfaceContainerProps } from './surface-container.js';
export { PageErrorBoundary } from './page-error-boundary.js';
export { normalizeStudioFailure, recordStudioFailure } from './error-contract.js';
export type { StudioFailure } from './error-contract.js';
export { PluginErrorUI } from './plugin-error-ui.js';

// Types
export type {
  StudioRegistryV2,
  StudioPluginEntryV2,
  StudioPageEntry,
  StudioMenuEntry,
} from '@kb-labs/plugin-contracts';
