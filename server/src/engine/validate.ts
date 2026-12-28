import { defaultMainEffort, mainModelPolicy, isMainEffort, isSafeEffortValue, type Effort, type ModelEffortMeta, type SessionConfig } from '@cosyee/shared';
import { validateConfig } from '../claude/runnerTypes.js';
import type { EngineId } from './types.js';

export const agyModels = ['gemini-4-hydrogen-low'];

const KNOWN_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** 校验 / 对齐所需的模型元数据；兼容旧的 string[] 模型表 */
export interface EngineConfigModel extends ModelEffortMeta {
  id: string;
  name?: string;
  efforts?: readonly string[];
}

export type EngineConfigModels = readonly (string | EngineConfigModel)[];

/** 在模型表中查找模型元数据；string 条目只表示有序 id（无档位信息） */
export function findEngineConfigModel(models: EngineConfigModels | undefined, id: string): EngineConfigModel | undefined {
  if (!models) return undefined;
  for (const m of models) {
    if (typeof m === 'string') {
      if (m === id) return { id: m };
    } else if (m.id === id) {
      return m;
    }
  }
  return undefined;
}

/** Pi 模型声明的可选档位（按声明顺序，去掉 unsupportedEfforts）；null = 未声明（未知） */
export function supportedModelEfforts(meta: EngineConfigModel | undefined): string[] | null {
  if (!meta || !Array.isArray(meta.efforts)) return null;
  const unsupported = new Set(meta.unsupportedEfforts ?? []);
  return meta.efforts.filter((e) => isSafeEffortValue(e) && !unsupported.has(e));
}

/**
 * 某个 Pi 档位是否被模型支持。
 * - 未声明 efforts：只查语法与明确禁用项。
 * - 已声明但无可用档位：none 是无档占位，即使列在禁用项里也只接受它。
 */
export function isPiModelEffortAllowed(meta: EngineConfigModel | undefined, effort: string): boolean {
  if (!isSafeEffortValue(effort)) return false;
  const supported = supportedModelEfforts(meta);
  if (supported === null) return !meta?.unsupportedEfforts?.includes(effort);
  return supported.length ? supported.includes(effort) : effort === 'none';
}

function nearestSupportedEffort(efforts: readonly string[], want: string): string {
  if (efforts.includes(want)) return want;
  const idx = KNOWN_EFFORT_ORDER.indexOf(want as (typeof KNOWN_EFFORT_ORDER)[number]);
  if (idx >= 0) {
    for (let i = idx - 1; i >= 0; i--) {
      if (efforts.includes(KNOWN_EFFORT_ORDER[i]!)) return KNOWN_EFFORT_ORDER[i]!;
    }
    for (let i = idx + 1; i < KNOWN_EFFORT_ORDER.length; i++) {
      if (efforts.includes(KNOWN_EFFORT_ORDER[i]!)) return KNOWN_EFFORT_ORDER[i]!;
    }
  }
  return efforts[0]!;
}

/** 把期望强度拟合到 Pi 模型声明的档位；不修改模型给的声明顺序 */
export function pickPiEffort(meta: EngineConfigModel | undefined, want?: string): Effort {
  const asEffort = (value: string): Effort => value as Effort;
  if (!meta) return asEffort(isSafeEffortValue(want) ? want! : 'medium');
  const unsupported = new Set(meta.unsupportedEfforts ?? []);
  const allowed = (e: unknown): e is string => isSafeEffortValue(e) && !unsupported.has(e);
  const supported = supportedModelEfforts(meta);
  if (supported !== null) {
    if (!supported.length) return 'none';
    if (want && allowed(want) && supported.includes(want)) return asEffort(want);
    if (meta.defaultEffort && allowed(meta.defaultEffort) && supported.includes(meta.defaultEffort)) return asEffort(meta.defaultEffort);
    return asEffort(nearestSupportedEffort(supported, want && allowed(want) ? want : 'medium'));
  }
  if (want && allowed(want)) return asEffort(want);
  if (meta.defaultEffort && allowed(meta.defaultEffort)) return asEffort(meta.defaultEffort);
  if (allowed('medium')) return asEffort('medium');
  return asEffort('none');
}

export const effortAllowedForEngine = isMainEffort;

export function validateModelChange(engine: EngineId, model: string, models?: EngineConfigModels) {
  if (mainModelPolicy(engine).mode === 'account') return validateConfig({ model, effort: defaultMainEffort(engine) });
  if (typeof model !== 'string' || !model.trim() || (models?.length && !findEngineConfigModel(models, model))) throw new Error('model 不合法');
}

export function validateEffortChange(engine: EngineId, model: string, effort: string, models?: EngineConfigModels) {
  if (!isMainEffort(engine, effort)) throw new Error('effort 不合法');
  const meta = findEngineConfigModel(models, model);
  const { mode } = mainModelPolicy(engine);
  if (mode === 'dynamic' && !isPiModelEffortAllowed(meta, effort)) throw new Error('effort 不合法');
  if (mode === 'declared' && effort !== 'default' && meta?.efforts && !meta.efforts.includes(effort)) throw new Error('effort 不合法');
}

/** 按引擎校验会话配置：claude 沿用 validateConfig；Codex 固定真实档位 + default；Pi 动态档位并做语法安全限制；Agy 固定四档；CodeBuddy、DSH 按模型返回的档位；Kiro 没有档位 */
export function validateEngineConfig(engine: EngineId, c: SessionConfig, models?: EngineConfigModels): void {
  const { mode } = mainModelPolicy(engine);
  if (mode === 'account') return validateConfig(c);
  if (!c || typeof c.model !== 'string' || !c.model.trim()) throw new Error('model 不合法');
  // Pi 原协议先报档位语法错误，再核对模型目录。
  if (mode === 'dynamic' && !isSafeEffortValue(c.effort)) throw new Error('effort 不合法');
  validateModelChange(engine, c.model, models);
  validateEffortChange(engine, c.model, c.effort, models);
  if (c.permissionMode !== undefined && c.permissionMode !== 'auto' && c.permissionMode !== 'plan') throw new Error('permissionMode 不合法');
}
