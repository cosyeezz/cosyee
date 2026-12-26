// Pi 委派共用的账号类型与模型列表解析。
import { parsePiModelList, type ParsePiModelOptions, type PiCapabilityMap, type PiThinkingLevel } from '../../engine/adapters/pi/levels.js';

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface PiAccountRef {
  id: string;
  generation?: number;
  /** PI_CODING_AGENT_DIR */
  dir: string;
  /** auth.json 里的提供方 id；运行时只用这个提供方的模型 */
  provider: string;
  label?: string;
}

/** 账号模块要实现的接口 */
export interface PiAccountSource {
  /** 当前账号；一个账号都没有为 null */
  active(): PiAccountRef | null;
  accountFor(id: string): PiAccountRef | null;
  /** 账号是否已登录（看凭据文件与最近的认证失败，不起进程不联网）；账号不存在为 null */
  loggedIn(id: string): boolean | null;
  /** 运行报认证失败：标记账号需要重新登录 */
  noteAuthError?(id: string, message: string): void;
  /** 运行成功（拿到过模型回复）：清除认证失败标记 */
  noteAuthOk?(id: string): void;
  /** 持有到进程真实关闭。模型查询只占用目录，不计入执行任务数。 */
  track?(id: string, generation?: number, purpose?: 'run' | 'models'): () => void;
  captureAccount?(id: string): () => boolean;
}

export interface PiModelInfo {
  id: string;
  name: string;
  provider: string;
  levels: PiThinkingLevel[];
  contextWindow: number | null;
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
  unsupportedEfforts?: string[];
}

/** get_available_models 的 data → 该提供方的模型 */
export function parsePiModels(
  data: unknown,
  provider: string,
  capabilitiesOrOptions?: PiCapabilityMap | ParsePiModelOptions,
  current?: { model: string; levels: readonly string[] } | null,
): PiModelInfo[] {
  const opts: ParsePiModelOptions = isObj(capabilitiesOrOptions)
    && ('capabilities' in capabilitiesOrOptions || 'current' in capabilitiesOrOptions)
    ? capabilitiesOrOptions as ParsePiModelOptions
    : { capabilities: capabilitiesOrOptions as PiCapabilityMap | undefined, current };
  return parsePiModelList(data, provider, opts);
}
