import { describe, expect, it, vi } from 'vitest';
import type { EngineSession } from '../contract.js';
import { HeldQueue } from './heldQueue.js';

type EngineMessage = Parameters<EngineSession['send']>[0];
type EngineQueueItem = Awaited<ReturnType<EngineSession['state']>>['queue'][number];

function message(messageId: string, text = messageId): EngineMessage {
  return { messageId, content: [{ type: 'text', text }] };
}

function item(id: string, extra: Partial<EngineQueueItem> = {}): EngineQueueItem {
  return { ...message(id), mode: 'queue', at: 123, ...extra };
}

function setup(initial: EngineQueueItem[] = []) {
  let queue = initial;
  const publish = vi.fn();
  const schedule = vi.fn();
  const port = {
    fail: false,
    items: () => queue,
    commit(before: readonly EngineQueueItem[], after: EngineQueueItem[], beforePublish: () => void) {
      expect(before).toBe(queue);
      if (port.fail) throw new Error('保存失败');
      beforePublish();
      queue = after;
      publish();
    },
    schedule,
    idle: () => true,
  };
  return { held: new HeldQueue(port), port, items: port.items, publish, schedule };
}

describe('HeldQueue', () => {
  it('只按当前 ID 和票据结算；取消、撤回和覆盖均使旧票失效', () => {
    const { held, items, publish, schedule } = setup();
    held.hold(message('a'), undefined, 'old');
    held.hold(message('a', 'new'), undefined, 'new');
    held.settle('a', 'old', true);
    held.settle('a', 'old', false);
    held.settle('b', 'new', true);
    expect(held.hasProvisional('a')).toBe(true);
    expect(held.hasProvisional('b')).toBe(false);
    expect(held.any()).toBe(true);
    expect(held.any('a')).toBe(false);
    held.release('send');
    held.release('restart');
    expect(held.take('a')).toStrictEqual(message('a', 'new'));
    expect(held.hasProvisional('a')).toBe(false);
    held.settle('a', 'new', true);
    held.hold(message('b'), undefined, 'b1');
    held.settle('b', 'b1', false);
    held.settle('b', 'b1', true);
    expect(held.any()).toBe(false);
    expect(items()).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('只保存消息字段快照，确认和撤回不泄漏队列字段', () => {
    const { held, items, publish } = setup();
    const input = { ...item('a', { mode: 'steer', source: 'peer', state: 'started', heldReason: 'restart' }),
      content: [{ type: 'text' as const, text: '原文', extra: true }], meta: { ref: { id: 1 } }, token: 'fake' };
    held.hold(input, undefined, 't');
    input.content[0].text = '修改';
    input.meta.ref.id = 2;
    held.settle('a', 't', true);
    held.settle('a', 't', true);
    const expected = { ...message('a', '原文'), mode: 'steer', source: 'peer', meta: { ref: { id: 1 } } };
    expect(items()).toStrictEqual([{ ...expected, at: expect.any(Number), state: 'held', heldReason: 'compact' }]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(held.take('a')).toStrictEqual(expected);
    expect(items()).toEqual([]);
    expect(() => held.hold({ messageId: 'bad', content: [] })).toThrow();
  });

  it('直接受理覆盖旧票，同号原位更新，换号替换仅删除指定 compact', () => {
    const { held, items } = setup();
    held.hold(message('a'), undefined, 't');
    held.hold(message('a', '直接'));
    held.settle('a', 't', true);
    held.hold(message('b'));
    const at = items()[0].at;
    held.hold(message('a', '更新'));
    expect(items()[0]).toMatchObject({ ...message('a', '更新'), at });
    expect(() => held.hold(message('a'), undefined, 'late')).toThrow();
    held.hold(message('c'), 'a');
    expect(items().map(q => q.messageId)).toEqual(['b', 'c']);
    expect(held.take('a')).toBeUndefined();
  });

  it('pending 按原因放行，只有 compact 可撤回', () => {
    const restart = item('restart', { state: 'pending', heldReason: 'restart' });
    const { held, items, schedule } = setup([
      item('take', { state: 'pending', heldReason: 'compact' }), restart,
      item('send', { state: 'pending', heldReason: 'compact' }),
    ]);
    expect(held.any()).toBe(true);
    expect(held.take('restart')).toBeUndefined();
    expect(held.take('take')).toStrictEqual({ ...message('take'), mode: 'queue' });
    held.release('send');
    expect(items()).toStrictEqual([restart, item('send')]);
    expect(held.any()).toBe(false);
    held.releaseRestart();
    expect(items()).toStrictEqual([item('restart'), item('send')]);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it('started、未知状态和无原因条目在两种放行路径都保持原样', () => {
    const initial = [item('a', { state: 'started', heldReason: 'compact' }),
      item('b', { state: 'started', heldReason: 'restart' }),
      item('c', { state: 'unknown' as EngineQueueItem['state'], heldReason: 'compact' }),
      item('d', { state: 'pending' }), item('e', { state: 'held' })];
    const { held, items, publish, schedule } = setup(initial);
    for (const entry of initial) expect(held.take(entry.messageId)).toBeUndefined();
    held.release('restart');
    held.release('send');
    held.releaseRestart();
    expect(held.any()).toBe(false);
    expect(items()).toBe(initial);
    expect(publish).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('同号已受理消息不能降级，旧票确认或取消都不影响新消息', () => {
    const accepted = item('a', { state: 'pending', heldReason: 'compact' });
    const { held, items, publish } = setup([accepted]);
    expect(() => held.hold(message('a', '临时'), undefined, 'late')).toThrow();
    held.settle('a', 'late', false);
    expect(items()).toStrictEqual([accepted]);
    expect(held.take('a')).toStrictEqual({ ...message('a'), mode: 'queue' });
    held.hold(message('a'), undefined, 'first');
    held.hold(message('a'), undefined, 'second');
    held.hold(message('a', '已受理'));
    for (const token of ['first', 'second', 'late']) {
      held.settle('a', token, false);
      held.settle('a', token, true);
    }
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject(message('a', '已受理'));
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('普通、restart、started 不可覆盖、替换或撤回', () => {
    const initial = [item('a'), item('b', { state: 'held', heldReason: 'restart' }),
      item('c', { state: 'started', heldReason: 'compact' })];
    const { held, items, publish } = setup(initial);
    for (const { messageId: id } of initial) {
      expect(() => held.hold(message(id))).toThrow();
      expect(() => held.hold(message(id), undefined, 't')).toThrow();
      expect(() => held.hold(message('new'), id)).toThrow();
      expect(held.take(id)).toBeUndefined();
    }
    held.release('send');
    expect(held.any()).toBe(false);
    expect(items()).toBe(initial);
    expect(publish).not.toHaveBeenCalled();
  });

  it('批量放行保序，排除手动项和未确认项，手动解 restart 不调度', () => {
    const { held, items, publish, schedule } = setup([item('first')]);
    held.hold(message('a'));
    held.hold(message('manual', '/compact'));
    held.hold(message('b'));
    held.hold(message('pending'), undefined, 't');
    const manual = items()[2];
    publish.mockClear();
    held.release('restart', 'manual');
    held.release('restart', 'manual');
    expect(items().map(q => q.heldReason)).toEqual([undefined, 'restart', 'compact', 'restart']);
    expect(publish).toHaveBeenCalledTimes(1);
    held.releaseRestart();
    held.releaseRestart();
    expect(items()[2]).toBe(manual);
    expect(items().map(q => q.messageId)).toEqual(['first', 'a', 'manual', 'b']);
    expect(items()[1]).not.toHaveProperty('state');
    expect(items()[3]).not.toHaveProperty('heldReason');
    expect(schedule).not.toHaveBeenCalled();
    held.settle('pending', 't', true);
    held.release('send', 'manual');
    held.release('send', 'manual');
    expect(held.any('manual')).toBe(false);
    expect(items()[2]).toBe(manual);
    expect(items()[4]).not.toHaveProperty('heldReason');
    expect(publish).toHaveBeenCalledTimes(4);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it.each(['撤回', '同号更新'])('替换目标%s后只作废匹配票据，不触碰新对象', change => {
    const { held, items, publish } = setup();
    held.hold(message('a'));
    held.hold(message('b'), 'a', 't');
    if (change === '撤回') held.take('a');
    else held.hold(message('a', '新内容'));
    const before = items();
    publish.mockClear();
    expect(() => held.settle('b', 't', true)).toThrow(expect.objectContaining({
      code: 'CONFLICT', message: '待替换的压缩消息已变更',
    }));
    expect(held.hasProvisional('b')).toBe(false);
    expect(held.any('a')).toBe(false);
    expect(held.take('b')).toBeUndefined();
    held.settle('b', 't', true);
    expect(items()).toBe(before);
    if (change === '同号更新') expect(items()[0]).toMatchObject(message('a', '新内容'));
    expect(publish).not.toHaveBeenCalled();
  });

  it('暂存期间同号已入普通队列，确认抛冲突并且旧票不能撤回新项', () => {
    const { held, items, publish } = setup();
    held.hold(message('a', '暂存'), undefined, 't');
    const accepted = item('a');
    items().push(accepted);
    expect(() => held.settle('a', 't', true)).toThrow(expect.objectContaining({
      code: 'CONFLICT', message: '消息已受理',
    }));
    expect(held.hasProvisional('a')).toBe(false);
    expect(held.any()).toBe(false);
    expect(held.take('a')).toBeUndefined();
    held.settle('a', 't', false);
    expect(items()).toStrictEqual([accepted]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('提交失败保留原队列和票据，不发布或调度', () => {
    const { held, items, port, publish, schedule } = setup();
    held.hold(message('a'));
    held.hold(message('b'), undefined, 't');
    const before = items();
    port.fail = true;
    expect(() => held.settle('b', 't', true)).toThrow('保存失败');
    expect(held.hasProvisional('b')).toBe(true);
    expect(() => held.hold(message('b'), 'a')).toThrow('保存失败');
    expect(() => held.take('a')).toThrow('保存失败');
    expect(() => held.release('send')).toThrow('保存失败');
    expect(items()).toBe(before);
    expect(items()[0].heldReason).toBe('compact');
    expect(publish).toHaveBeenCalledTimes(1);
    expect(schedule).not.toHaveBeenCalled();
    port.fail = false;
    held.settle('b', 't', true);
    expect(held.hasProvisional('b')).toBe(false);
    expect(items().map(q => q.messageId)).toEqual(['a', 'b']);
  });

  it('发布前清票，观察者重入撤回并同号重建时不会误删新票', () => {
    const { held, items, publish } = setup();
    held.hold(message('a'), undefined, 'old');
    publish.mockImplementationOnce(() => {
      held.settle('a', 'old', true);
      expect(held.take('a')).toStrictEqual({ ...message('a'), mode: 'queue' });
      held.hold(message('a', '新票'), undefined, 'new');
    });
    held.settle('a', 'old', true);
    expect(items()).toEqual([]);
    held.settle('a', 'old', false);
    held.settle('a', 'new', true);
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject(message('a', '新票'));
  });
});
