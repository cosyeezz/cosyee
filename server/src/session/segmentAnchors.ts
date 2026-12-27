import { segmentCaps } from './forkScope.js';
import type { Segment } from './segmentSources.js';

type Anchor = { seq: number; messageId: string; turnId: string };
type Decision = { ok: true; copyReadOnlyBefore?: number } | {
  ok: false;
  reason: 'cross-segment' | 'empty-segment' | 'missing-anchor' | 'unsupported' | 'whole-only' | 'first-turn';
};

// 目标由服务端用消息和回合定位。undefined 是未指定目标，null 是指定了但找不到。
export function checkSegmentAnchor(current: Segment, action: 'rewind' | 'fork', target?: Anchor | null,
  caps = segmentCaps(current.engine)): Decision {
  if (!current.native || (current.seq > 0 && !current.firstTurn)) return { ok: false, reason: 'empty-segment' };
  if (target && target.seq !== current.seq) return { ok: false, reason: 'cross-segment' };
  if (target === null || (action === 'rewind' && !target) || (target && (!target.messageId || !target.turnId))) {
    return { ok: false, reason: 'missing-anchor' };
  }
  if (action === 'fork' && current.seq > 0 && target?.turnId === current.firstTurn) return { ok: false, reason: 'first-turn' };
  if (!(action === 'rewind' ? caps.rewind : caps.forkScope)) return { ok: false, reason: 'unsupported' };
  if (action === 'rewind') return { ok: true };
  if (target && caps.forkScope === 'whole') return { ok: false, reason: 'whole-only' };
  return { ok: true, copyReadOnlyBefore: current.seq };
}
