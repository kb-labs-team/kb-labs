import { platformContext } from '@kb-labs/plugin-contracts';

/** Access the Activity adapter for this execution. Reading the hook has no side effects. */
export function useActivity() {
  return platformContext.getStore()?.activity;
}
