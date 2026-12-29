import { expect, it } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { createRejectedSends } from './rejectedSends';

const entry = (sessionId: string, id: string, text = id) => ({ sessionId, id, text, cwd: '/w' });
const rejected = (sessionId: string, id: string) => ({ t: 'send.rejected', sessionId, id }) as ServerMsg;

it('同一消息编号在两个会话里互不影响，重复拒发只消费一次', () => {
  const store = createRejectedSends();
  store.record(entry('a', '1', 'A1'));
  store.record(entry('b', '1', 'B1'));
  expect(store.handle(rejected('a', '1'))).toMatchObject({ sessionId: 'a', text: 'A1' });
  expect(store.handle(rejected('a', '1'))).toBeUndefined();
  expect(store.handle(rejected('b', '1'))?.text).toBe('B1');
  expect(store.size).toBe(0);
});

it('接收、订阅补发、完成回执和撤回成功后释放，其他消息不动记录', () => {
  const store = createRejectedSends();
  for (const id of ['1', '2', '3', '4', '5']) store.record(entry('a', id));
  const user = (id: string) => ({ type: 'cosyee_user', id, text: id });
  store.handle({ t: 'event', sessionId: 'b', e: user('1') } as ServerMsg);
  store.handle({ t: 'event', sessionId: 'a', e: { type: 'result', id: '1' } } as ServerMsg);
  store.handle({ t: 'error', sessionId: 'a', message: 'x' } as ServerMsg);
  store.handle({ t: 'queue.cancelled', sessionId: 'a', id: '1', ok: false } as ServerMsg);
  expect(store.size).toBe(5);
  store.handle({ t: 'event', sessionId: 'a', e: user('1') } as ServerMsg);
  store.handle({ t: 'replay', sessionId: 'a', events: [null, user('2')], status: 'running' } as ServerMsg);
  store.handle({ t: 'queue.cancelled', sessionId: 'a', id: '3', ok: true } as ServerMsg);
  store.handle({ t: 'send.settled', sessionId: 'a', id: '4' });
  for (const id of ['1', '2', '3', '4']) expect(store.handle(rejected('a', id))).toBeUndefined();
  expect(store.size).toBe(1);
});

it('待确认无容量淘汰，断线只保留连接层尚未发出的消息', () => {
  const store = createRejectedSends();
  for (let i = 0; i < 501; i++) store.record(entry('a', String(i)));
  expect(store.handle(rejected('a', '0'))?.text).toBe('0');
  store.disconnect(new Set(['500']));
  expect(store.size).toBe(1);
  expect(store.handle(rejected('a', '500'))?.text).toBe('500');
});
