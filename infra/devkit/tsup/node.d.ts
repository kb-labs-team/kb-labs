import type { Options } from 'tsup';

export type NodePresetOverrides = Omit<Options, 'external' | 'ignoreWatch'> & {
  external?: NonNullable<Options['external']>;
  ignoreWatch?: string | string[];
};

export declare function resolveEntryFromExports(cwd?: string): string[];
export declare function mergeExternals<T>(baseExternals?: readonly T[], extraExternals?: readonly T[]): T[];
export declare function composeOnSuccess(
  baseHook: () => Promise<void> | void,
  extraHook?: Options['onSuccess'],
): Options['onSuccess'];
export declare function createNodeConfig(overrides?: NodePresetOverrides): Options;

declare const nodePreset: Options;
export default nodePreset;
