import { EFFORTS, isMainEffort, isSafeEffortValue, type Effort, type ModelEffortMeta, type SessionConfig } from '@cosyee/shared';
import { validateConfig } from '../claude/runnerTypes.js';
import type { EngineId } from './types.js';

export const agyModels = ['gemini-4-hydrogen-low'];

/** 非 Pi 引擎保持原有固定四档（Claude 由 validateConfig 校验五档） */
const ENGINE_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
const OTHER_ENGINE_EFFORTS: readonly string[] = ENGINE_EFFORTS;
const KNOWN_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** 校验 / 对齐所需的模型元数据；兼容旧的 string[] 模型表 */
export interface EngineConfigModel extends ModelEffortMeta {
  id: string;
  name?: string;
  efforts?: readonly string[];
}

export type EngineConfigModels = readonly (string | EngineConfigModel)[];

function modelId(m: string | EngineConfigModel): string {
  return typeof m === 'string' ? m : m.id;
}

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
 * - 未声明 efforts：只查语法安全（模型表不可用 / 旧模型没有档位元数据时不假造四档）
 * - efforts 为空：模型不支持可选强度，只接受 off 对应的 none（不把四档当默认）
 * - efforts 非空：必须命中声明顺序中的某个值，且不在 unsupportedEfforts
 */
export function isPiModelEffortAllowed(meta: EngineConfigModel | undefined, effort: string): boolean {
  if (!isSafeEffortValue(effort)) return false;
  if (!meta) return true;
  if (meta.unsupportedEfforts?.includes(effort)) return false;
  if (!Array.isArray(meta.efforts)) return true;
  if (meta.efforts.length === 0) return effort === 'none';
  return meta.efforts.includes(effort);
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
  if (Array.isArray(meta.efforts) && meta.efforts.length === 0) return asEffort('none');
  if (supported && supported.length > 0) {
    if (want && allowed(want) && supported.includes(want)) return asEffort(want);
    if (meta.defaultEffort && allowed(meta.defaultEffort) && supported.includes(meta.defaultEffort)) return asEffort(meta.defaultEffort);
    return asEffort(nearestSupportedEffort(supported, want && allowed(want) ? want : 'medium'));
  }
  if (want && allowed(want)) return asEffort(want);
  if (meta.defaultEffort && allowed(meta.defaultEffort)) return asEffort(meta.defaultEffort);
  if (allowed('medium')) return asEffort('medium');
  return asEffort('none');
}

/** 各引擎主会话允许的思考强度：Claude、Agy 用各自的白名单，其余按共享协议 */
export function effortAllowedForEngine(engine: EngineId, effort: unknown): effort is Effort {
  if (typeof effort !== 'string') return false;
  if (engine === 'claude') return EFFORTS.some((e) => e.id === effort);
  if (engine === 'agy') return OTHER_ENGINE_EFFORTS.includes(effort);
  return isMainEffort(engine, effort);
}

/** 按引擎校验会话配置：claude 沿用 validateConfig；Codex 固定真实档位 + default；Pi 动态档位并做语法安全限制；Agy 固定四档；CodeBuddy、DSH 按模型返回的档位；Kiro 没有档位 */
export function validateEngineConfig(engine: EngineId, c: SessionConfig, models?: EngineConfigModels): void {
  if (engine === 'claude') return validateConfig(c);
  if (!c || typeof c.model !== 'string' || !c.model.trim()) throw new Error('model 不合法');
  if (engine === 'pi') {
    if (!isSafeEffortValue(c.effort)) throw new Error('effort 不合法');
    if (models?.length) {
      const meta = findEngineConfigModel(models, c.model);
      if (!meta) throw new Error('model 不合法');
      if (!isPiModelEffortAllowed(meta, c.effort)) throw new Error('effort 不合法');
    }
  } else {
    if (models?.length && !models.some((m) => modelId(m) === c.model)) throw new Error('model 不合法');
    if (!effortAllowedForEngine(engine, c.effort)) throw new Error('effort 不合法');
    if ((engine === 'codebuddy' || engine === 'dsh') && c.effort !== 'default') {
      const efforts = findEngineConfigModel(models, c.model)?.efforts;
      if (efforts && !efforts.includes(c.effort)) throw new Error('effort 不合法');
    }
  }
  if (c.permissionMode !== undefined && c.permissionMode !== 'auto' && c.permissionMode !== 'plan') throw new Error('permissionMode 不合法');
}
