import { expect, it, vi } from 'vitest';
import { fixture } from '../runtime/fake-adapter.js';
import { scheduleNotice } from './scheduleNotice.js';

it('按持久归属通知，自动化只收到一次；拒绝委派，普通及旧会话只交给协调器', async () => {
  const f = fixture();
  try {
    const engine = await f.registry.get(f.type);
    const open = (kind: 'chat' | 'delegate' | 'automation') => engine.open({ cwd: f.cwd, kind, unattended: kind !== 'chat' });
    const task = await open('automation');
    const chat = await open('chat');
    const delegated = await open('delegate');
    const main = { run: vi.fn<import('../../session/types.js').Coordinator['run']>(async () => ({ status: 'done', accepted: { messageId: 'm', duplicate: false } })) };
    const notice = scheduleNotice(() => ({ registry: f.registry, store: f.registry.store }), main);
    expect(await notice.sendNotice(task.sessionId, '执行完成', 'run:1')).toBe(true);
    expect(await notice.sendNotice(task.sessionId, '执行完成', 'run:1')).toBe(true);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    expect(f.lastRequest()?.messages).toMatchObject([{ source: 'system', content: [{ type: 'text', text: '执行完成' }] }]);
    expect(await notice.sendNotice(delegated.sessionId, '禁止', 'run:2')).toBe(false);
    expect(main.run).not.toHaveBeenCalled();
    expect(await notice.sendNotice(chat.sessionId, '聊天', 'run:3')).toBe(true);
    expect(await notice.sendNotice('legacy', '旧会话', 'run:4')).toBe(true);
    expect(main.run.mock.calls.map(([cmd]) => cmd)).toMatchObject([
      { sessionId: chat.sessionId, message: { text: '聊天' } }, { sessionId: 'legacy', message: { text: '旧会话' } },
    ]);
    expect(f.requests).toHaveLength(1);
  } finally { await f.dispose(); }
});
