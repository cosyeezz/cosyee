import { CODEX_EFFORTS, EFFORTS, type Effort, type SessionConfig } from '@cosyee/shared';
import { validateConfig } from '../claude/runner.js';
import type { EngineId } from './types.js';

export const agyModels = ['gemini-4-hydrogen-low'];

const OTHER_ENGINE_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh'];
const CODEX_MAIN_EFFORTS: readonly string[] = [...CODEX_EFFORTS, 'default'];

/** 各引擎主会话允许的思考强度：Codex 支持真实档位 + default 占位；其他引擎维持原白名单 */
export function effortAllowedForEngine(engine: EngineId, effort: unknown): effort is Effort {
  if (typeof effort !== 'string') return false;
  if (engine === 'claude') return EFFORTS.some((e) => e.id === effort);
  if (engine === 'codex') return CODEX_MAIN_EFFORTS.includes(effort);
  return OTHER_ENGINE_EFFORTS.includes(effort);
}

/** 按引擎校验会话配置：claude 沿用 validateConfig；其他引擎的 model 来自引擎自己的模型表，模型表不可用时只查形状 */
export function validateEngineConfig(engine: EngineId, c: SessionConfig, models?: readonly string[]): void {
  if (engine === 'claude') return validateConfig(c);
  if (!c || typeof c.model !== 'string' || !c.model.trim()) throw new Error('model 不合法');
  if (models?.length && !models.includes(c.model)) throw new Error('model 不合法');
  if (!effortAllowedForEngine(engine, c.effort)) throw new Error('effort 不合法');
  if (c.permissionMode !== undefined && c.permissionMode !== 'auto' && c.permissionMode !== 'plan') throw new Error('permissionMode 不合法');
}
