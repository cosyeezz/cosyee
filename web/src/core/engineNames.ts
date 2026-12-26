import { ENGINE_LABELS, type MainEngineId } from '@cosyee/shared';

/** 主代理类型的完整名称 */
export const ENGINE_NAME: Record<MainEngineId, string> = { ...ENGINE_LABELS, agy: 'Agy' };
