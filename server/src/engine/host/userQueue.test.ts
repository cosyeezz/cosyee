import { randomUUID } from 'node:crypto';
import type { ServerMsg } from '@cosyee/shared';
import { expect, it } from 'vitest';
import { CONFIG, crashFixture, SID as sessionId, until, untilTurn } from './crashFixture.js';

it('Manager 只展示和操作用户插话，同文的委派通知仍由完整信箱投递', async () => {
  const f = crashFixture();
  try {
    const h = f.boot();
    const box = h.dual.local.mailbox;
    const first = h.send('首轮 HOLD', randomUUID(), true);
    await untilTurn(h, 'running', first, '首轮未开始');
    const text = '<delegate-notification>完成</delegate-notification>';
    const user = h.send(text), notice = randomUUID();
    await box.accept({ sessionId, messageId: notice, text, config: CONFIG, mode: 'later', source: 'system', external: true });
    const pending = () => box.queue(sessionId).map(item => item.id);
    expect(pending()).toEqual([user, notice]);

    const messages: ServerMsg[] = [];
    const client = { send(message: ServerMsg) { messages.push(message); } };
    h.manager.addClient(client);
    const snapshots = () => messages.flatMap(m => m.t === 'queue' && m.sessionId === sessionId ? [m.items.map(q => q.id)] : []);
    const checkQueue = async (...ids: string[]) => {
      await until(() => snapshots().length, '未收到队列快照');
      for (const items of snapshots()) expect.soft(items).toEqual(ids);
      messages.length = 0;
    };
    await h.manager.handle(client, { t: 'subscribe', sessionId });
    await checkQueue(user);
    const urgent = h.send('用户加急');
    await checkQueue(user, urgent);

    const cancel = async (id: string) => {
      await h.manager.handle(client, { t: 'queue.cancel', sessionId, id });
      await until(() => messages.some(m => m.t === 'queue.cancelled' && m.id === id));
      return messages.filter(m => m.t === 'queue.cancelled');
    };
    expect(await cancel(notice)).toEqual([{ t: 'queue.cancelled', sessionId, id: notice, ok: false }]);
    expect(pending()).toEqual([user, notice, urgent]);
    messages.length = 0;
    await h.manager.handle(client, { t: 'queue.sendNow', sessionId, id: notice });
    await until(() => messages.some(m => m.t === 'error'), '旧客户端加急内部项应被拒绝');
    await checkQueue(user, urgent);
    expect(pending()).toEqual([user, notice, urgent]);
    expect(f.interrupts()).toBe(0);

    expect(await cancel(user)).toEqual([{ t: 'queue.cancelled', sessionId, id: user, ok: true, text }]);
    await checkQueue(urgent);
    await h.manager.handle(client, { t: 'queue.sendNow', sessionId, id: urgent });
    await untilTurn(h, 'idle', notice, '用户加急后委派通知未正常投递');
    expect(f.interrupts()).toBe(1);
    expect(f.received()).toEqual(['首轮 HOLD', '用户加急', text]);
  } finally { await f.dispose(); }
}, 60_000);

it('重启前用户消息和委派通知混排，重启后只展示用户消息，原队列按序自动投递一次', async () => {
  const f = crashFixture();
  try {
    const h = f.boot();
    const first = h.send('首轮', randomUUID(), true);
    await untilTurn(h, 'idle', first, '首轮未结束');
    const box = h.dual.local.mailbox;
    h.manager.coordinator.setHoldForRestart(true);
    const user = randomUUID(), notice = randomUUID();
    const input = { sessionId, config: CONFIG, mode: 'next' as const };
    // 让假 CLI 保持首轮打开，收到 next 通知时回报插话已消费，再结束本轮。
    const userText = '重启前的插话 HOLD';
    await box.accept({ ...input, messageId: user, text: userText });
    await box.accept({ ...input, messageId: notice, text: '委派完成通知', source: 'system', external: true });
    expect(box.holdReasons(sessionId)).toContain('restart');
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    f.clear();

    const restored = f.boot(copy, { manualMailbox: true });
    const lane = restored.dual.local.mailbox;
    await restored.manager.coordinator.recovery.openMailbox();
    expect(lane.queue(sessionId).map(q => q.id)).toEqual([user, notice]);
    expect(lane.queue(sessionId, 'user').map(q => q.id)).toEqual([user]);
    await restored.mainMailbox.start();
    await untilTurn(restored, 'idle', user, '重启后未完成用户消息与通知的投递');
    expect(f.received()).toEqual([userText, '委派完成通知']);
    expect([user, notice].map(id => lane.messageState(sessionId, id))).toEqual(['confirmed', 'confirmed']);
    expect(lane.queue(sessionId)).toEqual([]);
  } finally { await f.dispose(); }
}, 60_000);
