import type { SessionConfig } from '@cosyee/shared';
import { validateConfig } from '../claude/runner.js';
import type { EngineId } from './types.js';

export const agyModels = ['gemini-4-hydrogen-low', 'gemini-4-neon-low'];

/** 按引擎校验会话配置：claude 沿用 validateConfig；其他引擎的 model 来自引擎自己的模型表，模型表不可用时只查形状 */
export function validateEngineConfig(engine: EngineId, c: SessionConfig, models?: readonly string[]): void {
  if (engine === 'claude') return validateConfig(c);
  if (!c || typeof c.model !== 'string' || !c.model.trim()) throw new Error('model 不合法');
  if (models?.length && !models.includes(c.model)) throw new Error('model 不合法');
  if (!['low', 'medium', 'high', 'xhigh'].includes(c.effort)) throw new Error('effort 不合法');
  if (c.permissionMode !== undefined && c.permissionMode !== 'auto' && c.permissionMode !== 'plan') throw new Error('permissionMode 不合法');
}
