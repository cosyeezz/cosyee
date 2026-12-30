import type { EngineModel } from '@cosyee/shared';
import { fault } from '../contract.js';

/** 只在目标账号的正式目录中解析；带斜杠的请求始终是完整 ID。 */
export function piDelegateModel(models: readonly EngineModel[], requested: string): EngineModel {
  const full = requested.includes('/');
  let match: EngineModel | undefined;
  for (const model of models) {
    const slash = model.id.indexOf('/');
    if (slash <= 0 || slash === model.id.length - 1) continue;
    if ((full ? model.id : model.id.slice(slash + 1)) !== requested) continue;
    if (match && match.id !== model.id) throw fault('MODEL_UNAVAILABLE', 'Pi 模型名不唯一，请指定完整模型 ID');
    match = model;
  }
  if (!match) throw fault('MODEL_UNAVAILABLE', '所选模型不可用');
  return match;
}
