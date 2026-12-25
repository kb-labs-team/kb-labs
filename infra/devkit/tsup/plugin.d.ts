import type { Options } from 'tsup';
import type { NodePresetOverrides } from './node.js';

export type PluginPresetOverrides = NodePresetOverrides;

export declare function createPluginConfig(overrides?: PluginPresetOverrides): Options;

declare const pluginPreset: Options;
export default pluginPreset;
