import type { EngineModel } from '@cosyee/shared';
import { fault } from '../contract.js';

/** 续接和冷启动一致：短名只在账号目录迁移时解析。 */
export function piDelegateModel(models: readonly EngineModel[], requested: string): EngineModel {
  const match = models.find(model => model.id === requested);
  if (!match || requested.indexOf('/') <= 0 || requested.endsWith('/')) {
    throw fault('MODEL_UNAVAILABLE', `模型 ${requested} 不可用，请重新选择完整模型 ID`);
  }
  return match;
}
