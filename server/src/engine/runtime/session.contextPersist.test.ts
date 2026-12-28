import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { EngineContextUsage } from '@cosyee/shared';
import { fault, type DriverEvent, type DriverSession } from '../contract.js';
import { waitForTurn } from '../consumers/turn.js';
import { fixture } from './fake-adapter.js';
import type { Session } from './session.js';
import { readRecord } from './store.js';

const OLD = 180_000;
const usage = (usedTokens: number | null): EngineContextUsage => ({ usedTokens, windowTokens: 200_000,
  percent: usedTokens === null ? null : usedTokens / 2000, estimated: false, asOf: Date.now() });
const compaction = (phase: 'running' | 'done' | 'failed', more = {}, trigger = 'manual') =>
  ({ kind: 'compaction', data: { phase, trigger, ...more } }) as DriverEvent;
const context = (used: number | null) => ({ kind: 'context', data: usage(used) }) as DriverEvent;

interface Stage {
  s: Session;
  live: DriverSession;
  emit(...events: DriverEvent[]): void;
  begin(id: string): Promise<string>;
  finish(id: string): Promise<void>;
  saved(id?: string): number | null | undefined;
}

/** 先完成两个回合并留下旧用量，执行操作后关闭，再重新打开核对；重开后不得启动引擎 */
async function restart(act: (stage: Stage) => Promise<string | void>) {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const first = fixture(true, { database });
  let id = 's';
  let before: unknown;
  try {
    const s = await (await first.registry.get(first.type)).open({ sessionId: 's', cwd: first.cwd }) as Session;
    let push!: (event: DriverEvent) => void;
    let live!: DriverSession;
    for (const accountId of ['a', 'b']) {
      const { driver } = await first.registry.placement.driver({ ...s.record.account, accountId });
      const start = driver.start;
      driver.start = async (spec, callback) => {
        push = callback;
        return live = { ...await start(spec, callback), async prompt() {} };
      };
    }
    const saved = (key = 's') => readRecord(database, key)?.lastContext?.usedTokens;
    const begin = async (messageId: string) => {
      const { turnId } = await s.send({ messageId, content: [{ type: 'text', text: messageId }] });
      push({ kind: 'turn.start', data: { turnId: turnId!, messageIds: [messageId], startedBy: 'message', startedAt: 1, anchor: turnId } });
      return turnId!;
    };
    const finish = async (turnId: string) => {
      push({ kind: 'turn.end', data: { turnId, outcome: 'ok', endedAt: 2 } as never });
      await expect.poll(() => s.state().turn).toBeNull();
    };
    for (const messageId of ['one', 'two']) {
      const turnId = await begin(messageId);
      push(context(OLD));
      await finish(turnId);
    }
    expect(saved()).toBe(OLD);
    id = await act({ s, live, begin, finish, saved, emit: (...events) => events.forEach(push) }) ?? id;
    before = (await first.registry.session(id))!.state().context?.usedTokens ?? null;
  } finally { await first.dispose(); }

  const second = fixture(true, { database });
  try {
    const { driver } = await second.registry.placement.driver({ type: second.type, machine: second.registry.machine, accountId: 'a' });
    let starts = 0;
    const start = driver.start;
    driver.start = async (...args) => { starts++; return start(...args); };
    const s = (await second.registry.session(id))!;
    const value = (await s.context())?.usedTokens ?? null;
    expect(value).toBe(before);
    expect(starts).toBe(0);
    return value;
  } finally { await second.dispose(); }
}

it.each([
  ['先报新用量再完成', [compaction('running'), context(12_000), compaction('done', { afterTokens: 12_000 })], 12_000],
  ['完成后才报新用量', [compaction('running'), compaction('done'), context(12_000)], 12_000],
  ['只有完成事件自带的估算', [compaction('running'), compaction('done', { afterTokens: 9_000 })], 9_000],
  ['没有任何新值', [compaction('running'), compaction('done')], null],
  ['把旧值当成压缩后的值上报', [compaction('running'), compaction('done', { afterTokens: OLD })], null],
  ['压缩期间重发旧值，完成时仍带旧值', [compaction('running', { beforeTokens: OLD }), context(OLD), compaction('done', { afterTokens: OLD })], null],
  ['压缩期间重发旧值，完成时没有数值', [compaction('running', { beforeTokens: OLD }), context(OLD), compaction('done', { afterTokens: null })], null],
  ['压缩期间重发旧值，完成时带新值', [compaction('running'), context(OLD), compaction('done', { afterTokens: 9_000 })], 9_000],
  ['压缩期间重发旧值，之后才报新用量', [compaction('running'), context(OLD), compaction('done'), context(12_000)], 12_000],
  ['已报新用量，完成时仍带旧值', [compaction('running'), context(12_000), compaction('done', { afterTokens: OLD })], 12_000],
  ['明确报空值', [compaction('running'), context(null), compaction('done', { afterTokens: null })], null],
  ['没有开始事件', [compaction('done', { afterTokens: 7_000 }, 'auto')], 7_000],
  ['没有开始事件，用量先到', [context(7_000), compaction('done', { afterTokens: 7_000 }, 'auto')], 7_000],
  ['压缩失败', [compaction('running'), compaction('failed')], OLD],
] as const)('空闲压缩后重启：%s', async (_name, events, expected) => {
  expect(await restart(async ({ emit, saved }) => {
    emit(...events);
    expect(saved() ?? null).toBe(expected);
  })).toBe(expected);
});

it('没有压缩或回退时，空闲报来的空值不改动已保存的用量', async () => {
  expect(await restart(async ({ emit, saved }) => {
    emit(context(null));
    expect(saved()).toBe(OLD);
    emit(context(OLD + 5));
  })).toBe(OLD + 5);
});

it.each([
  ['有新用量', [context(15_000)], 15_000],
  ['没有新用量', [], null],
  ['重发压缩前的值', [context(OLD + 1)], null],
] as const)('回合内自动压缩后重启：%s，回合结束不写回旧值', async (_name, events, expected) => {
  expect(await restart(async ({ emit, begin, finish, saved }) => {
    const turnId = await begin('three');
    emit(context(OLD + 1), compaction('running', {}, 'auto'), ...events, compaction('done', {}, 'auto'));
    // 不等回合结束，中途崩溃也不会显示旧值
    expect(saved() ?? null).toBe(expected);
    await finish(turnId);
  })).toBe(expected);
});

it('压缩完成后驱动仍缓存着旧用量时不采用，重新上报后恢复', async () => {
  expect(await restart(async ({ s, live, emit }) => {
    let cached = usage(OLD);
    live.context = async () => cached;
    await new Promise(resolve => setTimeout(resolve, 5));
    emit(compaction('running'), compaction('done', { afterTokens: OLD }));
    expect(s.state().compaction?.afterTokens).toBeNull();
    expect((await s.context())?.usedTokens).toBeNull();
    cached = usage(11_000);
    emit({ kind: 'context', data: cached });
    expect((await s.context())?.usedTokens).toBe(11_000);
  })).toBe(11_000);
});

it('借号压缩：换到其他账号压缩后再换回，重启显示压缩后的用量', async () => {
  expect(await restart(async ({ s, emit, saved }) => {
    const { account } = s.record;
    await s.configure({ account: { ...account, accountId: 'b' } });
    expect(saved()).toBe(OLD);
    await s.start();
    emit(compaction('running'), compaction('done', { afterTokens: 8_000 }));
    expect(saved()).toBe(8_000);
    await s.configure({ account });
  })).toBe(8_000);
});

it('回退唤醒在线和旧游标订阅，先发纠正快照并结束被截轮的等待', async () => {
  await restart(async ({ s }) => {
    const request = { requestId: 'kept', scope: 'main' as const, at: 1, input: 1, output: 2, cacheRead: null, cacheWrite: null };
    s.store.usage('s', s.store.turnOfMessage('s', 'one')!.turnId, request);
    s.stream.publish('usage', { ...request, requestId: 'cut' });
    const info = await s.info();
    const cursor = { epoch: info.epoch, seq: info.lastSeq };
    const ac = new AbortController();
    const online = s.events(cursor, { signal: ac.signal }).next();
    const result = waitForTurn({ session: s, info }, 'two', { state: 'queued' }, { signal: ac.signal }).catch(e => e);
    try {
      await s.invoke('rewind', 'apply', { messageId: 'two' });
      for (const event of [online, s.events(cursor).next(), s.events({ ...cursor, seq: cursor.seq - 1 }).next()]) {
        expect((await event).value).toMatchObject({ kind: 'snapshot', data: { state: {
          lastTurn: { messageIds: ['one'] }, queue: [], context: { usedTokens: null }, usage: [request],
        } } });
      }
      expect(await result).toMatchObject({ code: 'TRANSPORT_LOST', message: '无法确认这条消息的回合结果' });
    } finally { ac.abort(); }
  });
});

it('回退单独推进序号并唤醒等待，不依赖后续用量事件', async () => {
  await restart(async ({ s }) => {
    const { stream } = s;
    const seq = stream.seq;
    const ac = new AbortController();
    const events = stream.events({ epoch: stream.epoch, seq }, ac.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const next = events.next();
      stream.rewound(null, []);
      expect(stream.seq).toBe(seq + 1);
      const result = await Promise.race([
        next, new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), 400); }),
      ]);
      expect(result).not.toBe('timeout');
      expect(result).toMatchObject({ value: { kind: 'snapshot', seq: seq + 1, data: { state: { lastTurn: null } } } });
    } finally {
      clearTimeout(timer);
      ac.abort();
      await events.return(undefined);
    }
  });
});

it('回退后快照与等待只认保留的上一轮，全部截断则为空', async () => {
  await restart(async ({ s }) => {
    for (const messageId of ['two', 'one']) {
      await s.invoke('rewind', 'apply', { messageId });
      expect(s.state().lastTurn?.messageIds ?? []).toEqual(messageId === 'two' ? ['one'] : []);
      expect(s.state().lastTurn).toEqual(s.store.lastTurn('s'));
      const info = { ...await s.info(), lastSeq: 0 };
      for (const state of ['duplicate', 'queued'] as const) {
        await expect(waitForTurn({ session: s, info }, messageId, { state })).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
      }
    }
  });
});

it('冷开在未结束尾轮之前找最近已结束轮', async () => {
  await restart(async ({ s }) => {
    s.store.start('s', { turnId: 'unfinished', startedBy: 'message', startedAt: 3, messageIds: ['three'] });
    expect(s.store.lastTurn('s')?.messageIds).toEqual(['two']);
  });
});

it('回退后作废旧用量，之后的新用量照常保存', async () => {
  const rewind = async ({ s, live }: Stage) => {
    live.rewind = async () => ({ kind: 'fake', id: 'rewound' });
    await s.invoke('rewind', 'apply', { messageId: 'two' });
  };
  expect(await restart(async stage => {
    await rewind(stage);
    expect(stage.saved()).toBeUndefined();
    expect((await stage.s.context())?.usedTokens).toBeNull();
  })).toBeNull();
  expect(await restart(async stage => {
    await rewind(stage);
    stage.emit(context(60_000));
  })).toBe(60_000);
});

it('回退被引擎拒绝时保留用量，结果不明的补完后作废', async () => {
  expect(await restart(async ({ s, live }) => {
    live.rewind = async () => { throw fault('UNSUPPORTED', '拒绝'); };
    await expect(s.invoke('rewind', 'apply', { messageId: 'two' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  })).toBe(OLD);
  expect(await restart(async ({ s, live, saved }) => {
    live.rewind = async () => { throw fault('TRANSPORT_LOST', '断开'); };
    live.rewound = async () => { throw fault('CONFLICT', '读不出来'); };
    await expect(s.invoke('rewind', 'apply', { messageId: 'two' })).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(saved()).toBe(OLD);
    live.rewound = async () => true;
    expect(await s.settleRewind()).toBeTruthy();
    expect(s.state().lastTurn?.messageIds).toEqual(['one']);
    expect(saved()).toBeUndefined();
  })).toBeNull();
});

it('分支不沿用原会话的用量，原会话不变', async () => {
  expect(await restart(async ({ s, live, saved }) => {
    live.fork = async () => ({ kind: 'fake', id: 'forked' });
    const { sessionId } = await s.invoke('fork', 'create', { messageId: 'two' }) as { sessionId: string };
    expect(saved(sessionId)).toBeUndefined();
    expect(saved()).toBe(OLD);
    return sessionId;
  })).toBeNull();
});

it('完成事件丢失、事后从原生历史查到已压缩时作废旧用量', async () => {
  expect(await restart(async ({ s, saved }) => {
    const { adapter } = s.engine;
    const prior = adapter.compactedAfter;
    try {
      adapter.compactedAfter = async () => false;
      expect(await s.compactedAfter(Date.now() + 1)).toBe(false);
      expect(saved()).toBe(OLD);
      adapter.compactedAfter = async () => true;
      expect(await s.compactedAfter(Date.now() + 1)).toBe(true);
      expect(saved() ?? null).toBeNull();
    } finally { adapter.compactedAfter = prior; }
  })).toBeNull();
});
