import { mainCaps, type EngineCaps } from '../engine/types.js';
import type { Segment } from './segmentSources.js';

type Anchor = { seq: number; messageId: string; turnId: string };
type Decision = { ok: true; copyReadOnlyBefore?: number } | {
  ok: false;
  reason: 'cross-segment' | 'empty-segment' | 'missing-anchor' | 'unsupported' | 'whole-only';
};

// 目标由服务端用消息和回合定位。undefined 是未指定目标，null 是指定了但找不到。
export function checkSegmentAnchor(current: Segment, action: 'rewind' | 'fork', target?: Anchor | null,
  caps: Pick<EngineCaps, 'fork' | 'rewind'> = mainCaps(current.engine)): Decision {
  if (!current.native || (current.seq > 0 && !current.firstTurn)) return { ok: false, reason: 'empty-segment' };
  if (target && target.seq !== current.seq) return { ok: false, reason: 'cross-segment' };
  if (target === null || (action === 'rewind' && !target) || (target && (!target.messageId || !target.turnId))) {
    return { ok: false, reason: 'missing-anchor' };
  }
  if (!caps[action]) return { ok: false, reason: 'unsupported' };
  if (action === 'rewind') return { ok: true };
  // 当前能力表中支持整段分叉但不能回退的驱动没有截断到指定消息的能力。
  if (target && !caps.rewind) return { ok: false, reason: 'whole-only' };
  return { ok: true, copyReadOnlyBefore: current.seq };
}
