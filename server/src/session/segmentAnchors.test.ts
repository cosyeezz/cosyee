import { describe, expect, it } from 'vitest';
import { checkSegmentAnchor } from './segmentAnchors.js';
import { segmentCaps } from './forkScope.js';
import type { Segment } from './segmentSources.js';

const current: Segment = { seq: 2, engine: 'codex', native: 'n', sessionId: 's', requestId: 'r', firstTurn: 't' };
const target = { messageId: 'm', turnId: 'later', seq: 2 };

it('非零段首轮允许回退但不允许分叉，零段由驱动判断', () => {
  const first = { ...target, turnId: 't' };
  expect(checkSegmentAnchor(current, 'fork', first)).toEqual({ ok: false, reason: 'first-turn' });
  expect(checkSegmentAnchor(current, 'rewind', first)).toEqual({ ok: true });
  expect(checkSegmentAnchor({ ...current, seq: 0 }, 'fork', { ...first, seq: 0 }).ok).toBe(true);
});

describe('原生操作前的段检查', () => {
  it.each(['fork', 'rewind'] as const)('%s 即使同引擎也拒绝旧段', action => {
    expect(checkSegmentAnchor(current, action, { ...target, seq: 0 })).toEqual({ ok: false, reason: 'cross-segment' });
  });
  it('当前段回退不复制，分叉保留所有旧段只读副本', () => {
    expect(checkSegmentAnchor(current, 'rewind', target)).toEqual({ ok: true });
    expect(checkSegmentAnchor(current, 'fork', target)).toEqual({ ok: true, copyReadOnlyBefore: 2 });
  });
  it('缺失目标不能降级成整段分叉，回退必须有目标', () => {
    expect(checkSegmentAnchor(current, 'fork', null)).toEqual({ ok: false, reason: 'missing-anchor' });
    expect(checkSegmentAnchor(current, 'rewind')).toEqual({ ok: false, reason: 'missing-anchor' });
    expect(checkSegmentAnchor(current, 'fork', { ...target, turnId: '' }).ok).toBe(false);
  });
  it.each(['fork', 'rewind'] as const)('活动段未打开时 %s 报没有可用回合，不回落到上一段', action => {
    const pending = { ...current, native: null, firstTurn: null };
    for (const anchor of [undefined, null, { ...target, seq: 1 }]) {
      expect(checkSegmentAnchor(pending, action, anchor)).toEqual({ ok: false, reason: 'empty-segment' });
    }
  });
  it('未打开或尚未开轮不能分叉，第零段无首轮标记不代表空段', () => {
    expect(checkSegmentAnchor({ ...current, native: null }, 'fork').ok).toBe(false);
    expect(checkSegmentAnchor({ ...current, firstTurn: null }, 'fork').ok).toBe(false);
    expect(checkSegmentAnchor({ ...current, seq: 0, firstTurn: null }, 'fork').ok).toBe(true);
  });
  it('分叉范围独立于回退能力', () => {
    for (const engine of ['claude', 'codex', 'pi'] as const) expect(segmentCaps(engine).forkScope).toBe('message');
    for (const engine of ['codebuddy', 'dsh', 'kirocli'] as const) expect(segmentCaps(engine).forkScope).toBe(false);
    expect(checkSegmentAnchor(current, 'fork', target, { forkScope: 'message', rewind: false }).ok).toBe(true);
    expect(checkSegmentAnchor(current, 'fork', target, { forkScope: 'whole', rewind: 'native' }).ok).toBe(false);
  });
  it('按声明区分 ACP、仅整段分叉和可按消息分叉', () => {
    expect(checkSegmentAnchor({ ...current, engine: 'dsh' }, 'fork').ok).toBe(false);
    const agy = { ...current, engine: 'agy' } as const;
    expect(checkSegmentAnchor(agy, 'fork').ok).toBe(true);
    expect(checkSegmentAnchor(agy, 'fork', target)).toEqual({ ok: false, reason: 'whole-only' });
    expect(checkSegmentAnchor(agy, 'rewind', target).ok).toBe(false);
    expect(checkSegmentAnchor({ ...current, engine: 'pi' }, 'fork', target).ok).toBe(true);
  });
});
