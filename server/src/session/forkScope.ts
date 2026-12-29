import type { MainEngineId } from '@cosyee/shared';
import { ADAPTER_DECLARATIONS } from '../engine/adapters/declarations.js';
import { mainCaps } from '../engine/types.js';

export type ForkScope = 'message' | 'whole' | false;

export function segmentCaps(engine: MainEngineId) {
  const { fork, rewind } = mainCaps(engine);
  // Agy 驱动拒绝 anchor 和非零 dropTurns；回退能力与分叉范围无关。
  const forkScope: ForkScope = fork && (ADAPTER_DECLARATIONS[engine].forkScope ?? false);
  return { rewind, forkScope };
}
