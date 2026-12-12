import { expect, it } from 'vitest';
import type { BrowserCard } from '@cosyee/shared';
import { groupBrowserCards } from './browserCards';

it('优先匹配原轮用户消息，其次按开始时间归到最后一个符合条件的显示轮', () => {
  const groups = [
    { turn: { id: 'a' }, parts: [{ userId: 'u', startedAt: 10 }, { userId: 'steer', startedAt: 15 }] },
    { turn: { id: 'b' }, parts: [{ userId: 'v', startedAt: 20 }] },
  ];
  const card = (at: number, turnUserId?: string): BrowserCard => ({
    id: String(at), at, turnUserId, updatedAt: at, sessionId: 's', state: 'ai',
    profile: 'default', targetId: 't', title: '', url: '',
  });
  const first = card(30, 'u');
  const steer = card(31, 'steer');
  const fallback = card(19, 'unknown');
  const boundary = card(20);
  const result = groupBrowserCards([card(9), first, steer, fallback, boundary], groups);
  expect([...result]).toEqual([['a', [first, steer, fallback]], ['b', [boundary]]]);
});
