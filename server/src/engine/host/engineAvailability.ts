import type { ResetActionsOptions } from '../consumers/resetActions.js';

/** 由注册方同步发布完整的本机目录。已知但暂缺驱动的类型也必须在目录内。 */
export type EngineDirectory =
  | { readonly loaded: false }
  | { readonly loaded: true; readonly engines: ReadonlyMap<string, 'registered' | 'unavailable'> };

/** 其余的时钟、停止库、忙态、关停和串行投递由 MainRuntime 统一提供。 */
export interface MainRetryActions extends Pick<ResetActionsOptions,
  'binding' | 'accounts' | 'validateCompact' | 'defaultConfig' | 'handoffPref' | 'validateChoice'
  | 'handoffSession' | 'switchSessionAccount' | 'compact'> {
  directory(): EngineDirectory | null;
}

export function engineStatus(directory: EngineDirectory | null, type: string): ReturnType<ResetActionsOptions['engineStatus']> {
  if (!directory?.loaded) return 'unavailable';
  return directory.engines.get(type) ?? 'unknown';
}
