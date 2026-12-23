import { expect, it, vi } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { createRejectedSends } from './rejectedSends';

const entry = (sessionId: string, id: string, text = id) => ({ sessionId, id, text, cwd: '/w' });
const rejected = (sessionId: string, id: string) => ({ t: 'send.rejected', sessionId, id }) as ServerMsg;
const flushed = (store: ReturnType<typeof createRejectedSends>, sessionId: string) => {
  const out: string[] = [];
  store.flush(sessionId, (_, text) => { out.push(text); return true; });
  return out;
};

it('同一消息编号在两个会话里互不影响', () => {
  const store = createRejectedSends();
  store.record(entry('a', '1', 'A1'));
  store.record(entry('b', '1', 'B1'));
  store.record(entry('a', '2', 'A2'));
  expect(store.handle(rejected('a', '1'))).toMatchObject({ sessionId: 'a', text: 'A1' });
  expect(flushed(store, 'b')).toEqual([]);
  expect(flushed(store, 'a')).toEqual(['A1']);
  expect(flushed(store, 'a')).toEqual([]);
  expect(store.size).toBe(2);
});

it('写回失败时保留，恢复按发送顺序进行', () => {
  const store = createRejectedSends();
  for (const id of ['1', '2']) store.record(entry('a', id));
  for (const id of ['2', '1']) store.handle(rejected('a', id));
  const restore = vi.fn(() => false);
  store.flush('a', restore);
  expect(restore).toHaveBeenCalledTimes(1);
  expect(flushed(store, 'a')).toEqual(['1', '2']);
});

it('接收、订阅补发和撤回成功后释放，其他消息不动记录', () => {
  const store = createRejectedSends();
  for (const id of ['1', '2', '3', '4']) store.record(entry('a', id));
  const user = (id: string) => ({ type: 'cosyee_user', id, text: id });
  store.handle({ t: 'event', sessionId: 'b', e: user('1') } as ServerMsg);
  store.handle({ t: 'event', sessionId: 'a', e: { type: 'result', id: '1' } } as ServerMsg);
  store.handle({ t: 'error', sessionId: 'a', message: 'x' } as ServerMsg);
  store.handle({ t: 'queue.cancelled', sessionId: 'a', id: '1', ok: false } as ServerMsg);
  expect(store.size).toBe(4);
  store.handle({ t: 'event', sessionId: 'a', e: user('1') } as ServerMsg);
  store.handle({ t: 'replay', sessionId: 'a', events: [null, user('2')], status: 'running' } as ServerMsg);
  store.handle({ t: 'queue.cancelled', sessionId: 'a', id: '3', ok: true } as ServerMsg);
  for (const id of ['1', '2', '3']) expect(store.handle(rejected('a', id))).toBeUndefined();
  expect(store.size).toBe(1);
});

it('超出上限先丢没有结果的旧记录', () => {
  const store = createRejectedSends(2);
  store.record(entry('a', '1'));
  store.handle(rejected('a', '1'));
  store.record(entry('a', '2'));
  store.record(entry('a', '3'));
  expect(store.handle(rejected('a', '2'))).toBeUndefined();
  store.handle(rejected('a', '3'));
  expect(flushed(store, 'a')).toEqual(['1', '3']);
});
