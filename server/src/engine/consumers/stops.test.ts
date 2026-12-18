import { afterEach, expect, it, vi } from 'vitest';
import type { QuotaCompactSnapshot, StopInfo } from '@cosyee/shared';
import { Store } from '../runtime/store.js';
import { cloneStop, importLegacyStops, StopStore } from './stops.js';

const stop: StopInfo = { kind: 'rate_limit', reason: '额度', attempts: 2, state: 'retrying', at: 1 };
const target = { account: 'b', model: 'two' };
const snapshot: QuotaCompactSnapshot = {
  phase: 'switching-back', originalAccount: 'a', target,
  originalBinding: { kind: 'engine', binding: { engine: 'codex', accountId: 'a', nativeId: 'orig' } },
  originalConfig: { engine: 'codex', model: 'one', effort: 'high', ultracode: true, permissionMode: 'plan' },
};

const stores: Store[] = [];
function database() {
  const db = new Store(':memory:');
  stores.push(db);
  return db;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of stores.splice(0)) db.close();
});

it('白名单逐层保留有效的额度压缩字段，隔离原对象', () => {
  const info = { ...stop, onReset: 'compact', onResetCompact: target, quotaCompact: snapshot, error: '恢复失败',
    cwd: '/work', account: 'a', suggest: { account: 'b', remainPct: 80 } };
  const copy = cloneStop({ ...info, extra: true, suggest: { ...info.suggest, extra: 1 },
    onResetCompact: { ...target, extra: 1 }, quotaCompact: { ...snapshot, extra: 1,
      originalConfig: { ...snapshot.originalConfig, extra: 1 } } });
  expect(copy).toEqual(info);
  expect(copy?.quotaCompact?.originalBinding).not.toBe(snapshot.originalBinding);
  expect(copy?.quotaCompact?.target).not.toBe(target);
  expect(copy?.onResetCompact).not.toBe(target);
});

it('丢弃非法字段和无效快照，非额度类不能夹带 compact', () => {
  expect(cloneStop({ ...stop, error: ' ', resetsAt: -1, retryAt: Infinity, cwd: 1, account: '',
    suggest: { account: 'b', remainPct: NaN }, onReset: 'other', onResetCompact: target,
    quotaCompact: { ...snapshot, originalAccount: 'b' } })).toEqual(stop);
  expect(cloneStop({ ...stop, kind: 'fatal', onReset: 'compact', onResetCompact: target,
    quotaCompact: snapshot })).toEqual({ ...stop, kind: 'fatal' });
  expect(cloneStop({ ...stop, onReset: 'compact', onResetCompact: { account: '', model: 'm' },
    quotaCompact: { ...snapshot, phase: 'bad' } })).toEqual({ ...stop, onReset: 'compact' });
});

it('清洗旧 stops 映射，丢弃非法 id、分类、状态和原因，不改原输入', () => {
  const valid = { ...stop, attempts: -3, at: null, extra: 1, onReset: 'switch' };
  const records = { good: valid, '../bad': stop, bad: { ...stop, kind: 'other' }, missing: {},
    invalid: { ...stop, state: '?' }, wrong: { ...stop, reason: 2 }, empty: null };
  expect(importLegacyStops(records)).toEqual({ good: { ...stop, attempts: 0, at: 0, onReset: 'switch' } });
  expect(valid.attempts).toBe(-3);
  expect(importLegacyStops([stop])).toEqual({});
  expect(importLegacyStops(null)).toEqual({});
});

it('加载时只改写普通 retrying，保留过期排期、取重置缓冲与原排期较晚者、无排期兜底 60 秒', () => {
  const db = database();
  const first = new StopStore(db);
  first.set('none', stop);
  first.set('past', { ...stop, retryAt: 3 });
  first.set('reset', { ...stop, resetsAt: 20 });
  first.set('early', { ...stop, retryAt: 9, resetsAt: 20 });
  first.set('late', { ...stop, retryAt: 90_000, resetsAt: 20 });
  first.set('compact', { ...stop, quotaCompact: snapshot });
  const loaded = new StopStore(db, { now: () => 1_000 });
  expect(loaded.get('none')).toEqual({ ...stop, state: 'waiting', retryAt: 61_000 });
  expect(loaded.get('past')?.retryAt).toBe(3);
  expect(loaded.get('reset')?.retryAt).toBe(80_000);
  expect(loaded.get('early')).toMatchObject({ retryAt: 80_000, resetsAt: 20 });
  expect(loaded.get('late')?.retryAt).toBe(90_000);
  expect(loaded.get('compact')).toEqual({ ...stop, quotaCompact: snapshot });
  expect(db.readStop('none')).toEqual(loaded.get('none'));
});

it('只在保存成功后通知，失败抛给调用方，监听器互不影响且可解除', () => {
  const db = database();
  const stops = new StopStore(db);
  const changed = vi.fn();
  stops.onChange((_, value) => { if (value) value.reason = '改'; throw new Error('listener'); });
  const off = stops.onChange(changed);
  stops.set('s', stop);
  expect(changed).toHaveBeenCalledWith('s', stop);
  vi.spyOn(db, 'writeStop').mockImplementationOnce(() => { throw new Error('disk full'); });
  expect(() => stops.set('s', { ...stop, reason: '新' })).toThrow('disk full');
  expect(stops.list()).toEqual([{ sessionId: 's', info: stop }]);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(stops.clear('s')).toBe(true);
  expect(stops.clear('s')).toBe(false);
  expect(changed).toHaveBeenLastCalledWith('s', null);
  off();
  stops.set('s', stop);
  expect(changed).toHaveBeenCalledTimes(2);
});
