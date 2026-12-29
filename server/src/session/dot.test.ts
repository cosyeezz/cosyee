import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionIndicators } from '../state.js';
import { runningPins, setTestRunning } from './sessionFixture.js';
import type { SessionDot, StopInfo } from '@cosyee/shared';
import { expect, it, vi } from 'vitest';
import { cwd, directoryFixture, stop } from './directoryFixture.js';

it.each([
  ['idle', undefined, false, false, false, false, undefined, null, false],
  ['running', undefined, false, false, false, false, undefined, null, false],
  ['running', 'starting', false, false, false, false, undefined, 'running', true],
  ['running', 'running', false, false, true, false, undefined, 'waiting', true],
  ['waiting-user', 'running', false, true, true, true, 'retry', 'attention', true],
  ['waiting-user', undefined, false, true, false, true, 'error', 'attention', false],
  ['waiting-retry', undefined, false, false, false, true, 'retry', 'retry', false],
  ['compacting', undefined, false, false, false, false, 'retry', 'retry', false],
  ['compacting', 'running', false, false, false, false, 'retry', 'running', true],
  ['handing-off', undefined, false, false, true, true, 'error', 'error', false],
  ['handing-off', 'running', false, false, false, false, undefined, 'running', true],
  ['idle', undefined, true, false, true, false, undefined, 'waiting', true],
  ['idle', undefined, false, false, true, true, undefined, 'unread', false],
] as const)('阶段与执行事实独立：%s / %s / 后台 %s / 待答 %s / 等待 %s',
  (phase, engine, background, attention, waiting, unread, stop, dot, running) => {
    expect(sessionIndicators({ phase, engine, background, attention, waiting, unread, stop }))
      .toStrictEqual({ phase, dot, running });
  });

it('已有未读时新交接提醒键仍单独落盘', async () => {
  const { dots, store } = directoryFixture();
  dots.markUnread('turn');
  await store.idle();
  expect(dots.markHandoffUnread('turn', 'r:1')).toBe(true);
  await store.idle();
  const saved = JSON.parse(await readFile(join(store.dir, 'state.json'), 'utf8'));
  expect(saved).toMatchObject({ unread: { turn: true }, handoffNotice: { turn: 'r:1' } });
});

type Facts = {
  main?: boolean; awaited?: number; delegates?: number; persistent?: number;
  waiting?: boolean; attention?: boolean; unread?: boolean; stopped?: StopInfo['state'];
};
const cases: [Facts, SessionDot, boolean][] = [
  [{}, null, false],
  [{ unread: true }, 'unread', false],
  [{ persistent: 2 }, null, false],
  [{ waiting: true, persistent: 1, unread: true }, 'unread', false],
  [{ main: true }, 'running', true],
  [{ awaited: 1 }, 'running', true],
  [{ delegates: 2, unread: true }, 'running', true],
  [{ main: true, waiting: true }, 'waiting', true],
  [{ awaited: 1, waiting: true, stopped: 'gave_up' }, 'waiting', true],
  [{ delegates: 1, waiting: true, persistent: 3 }, 'waiting', true],
  [{ attention: true, stopped: 'waiting' }, 'attention', false],
  [{ main: true, waiting: true, attention: true, unread: true }, 'attention', true],
  [{ stopped: 'waiting', unread: true }, 'retry', false],
  [{ stopped: 'retrying' }, 'retry', false],
  [{ stopped: 'compacting' }, 'retry', false],
  [{ stopped: 'gave_up', unread: true }, 'error', false],
  [{ stopped: 'stopped', unread: true }, 'error', false],
  [{ main: true, stopped: 'stopped' }, 'running', true],
  [{ delegates: 1, stopped: 'compacting' }, 'running', true],
];

it('状态真值表：状态点和运行标志相互独立，常驻数只进摘要', async () => {
  const { dots, store, open } = directoryFixture();
  const { sessions } = open({ pins: runningPins(cwd, ...cases.map((_, i) => String(i))), persistentOf: id => cases[Number(id)]![0].persistent ?? 0 });
  vi.spyOn(sessions, 'locate').mockResolvedValue(null);
  for (const [i, [facts, dot, running]] of cases.entries()) {
    const id = String(i);
    if (facts.unread) store.state.unread[id] = true;
    if (facts.stopped) dots.setStop(id, stop(facts.stopped));
    setTestRunning(dots, id, !!facts.main);
    dots.setBackground(id, facts.awaited ?? 0);
    dots.setBackground(id, facts.delegates ?? 0, 'delegate');
    dots.setWaiting(id, !!facts.waiting);
    dots.setAttention(id, !!facts.attention);
    expect([dots.dot(id), dots.isRunning(id)], JSON.stringify(facts)).toEqual([dot, running]);
  }
  const rows = await sessions.pins();
  for (const [i, [facts, dot, running]] of cases.entries()) {
    const summary = rows[i]!;
    expect([summary.dot, summary.running, summary.persistent]).toEqual([dot, running, facts.persistent]);
  }
});

it('待答遮住运行切换，最后一个后台退出才空闲；压缩中断后查看只清未读', () => {
  const { dots } = directoryFixture();
  const id = 'turn';
  dots.setAttention(id, true);
  const change = dots.onRunningChange = vi.fn();
  dots.setBackground(id, 1);
  dots.setBackground(id, 1, 'delegate');
  dots.setBackground(id, 0);
  expect(change).toHaveBeenCalledTimes(1);
  expect(dots.isRunning(id)).toBe(true);
  dots.setBackground(id, 0, 'delegate');
  expect(change).toHaveBeenCalledTimes(2);
  expect(dots.dot(id)).toBe('attention');
  dots.setAttention(id, false);
  dots.setStop(id, stop('compacting'));
  dots.turnFinished(id, false);
  expect(dots.dot(id)).toBe('retry');
  dots.setStop(id, stop('stopped'));
  expect(dots.viewed(id)).toBe(true);
  expect(dots.dot(id)).toBe('error');
  setTestRunning(dots, id, true);
  expect(dots.dot(id)).toBe('running');
  dots.setStop(id, null);
  setTestRunning(dots, id, false);
  dots.turnFinished(id, true);
  expect(dots.dot(id)).toBeNull();
});

it('停下后再开始，不残留上一轮的等待', () => {
  const { dots } = directoryFixture();
  setTestRunning(dots, 'again', true);
  dots.setWaiting('again', true);
  expect(dots.dot('again')).toBe('waiting');
  setTestRunning(dots, 'again', false);
  setTestRunning(dots, 'again', true);
  expect(dots.dot('again')).toBe('running');
});
