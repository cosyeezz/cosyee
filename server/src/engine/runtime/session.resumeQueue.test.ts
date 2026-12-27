import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { seedBlockedHead } from '../testing/blockedHead.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

async function cold(ids = ['first'], pending = false, choice: 'discard' | 'confirm' = 'discard') {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const f = fixture(true, { database });
  cleanups.push(() => f.dispose());
  const { store, mailbox } = f.registry;
  const account = { type: f.type, machine: f.registry.machine, accountId: 'a' };
  store.save({ sessionId: 's', kind: 'chat', account, cwd: '/work', model: 'one',
    revision: 0, createdAt: 1, lastActiveAt: 1,
    requests: pending ? [{ kind: 'question', requestId: 'old', at: 1, questions: [] }] : [],
  });
  for (const messageId of ids) store.enqueue('s', {
    messageId, mode: 'queue', at: 1, content: [{ type: 'text', text: messageId }],
  });
  const blocked = seedBlockedHead(store, 's');
  const s = await f.registry.session('s');
  const hooks: { starting?(emit: (event: DriverEvent) => void): void; prompt?(): Promise<void> } = {};
  const prompts: string[] = [];
  const create = f.adapter.createDriver;
  const starts = vi.fn();
  vi.spyOn(f.adapter, 'createDriver').mockImplementation(async ctx => {
    const driver = await create(ctx);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      starts(spec.account.accountId);
      const live = await start(spec, emit);
      hooks.starting?.(emit);
      return { ...live, async prompt(request) {
        prompts.push(spec.account.accountId);
        if (hooks.prompt) return hooks.prompt();
        await live.prompt(request);
      } };
    };
    return driver;
  });
  const queued = (expected: string[]) => {
    expect(s.state().queue.map(q => q.messageId)).toEqual(expected);
    expect(store.pending('s').map(q => q.messageId)).toEqual(expected);
  };
  expect(await mailbox.resolve('s', blocked, choice)).toEqual({ ok: true });
  await nextTurn();
  expect(starts).not.toHaveBeenCalled();
  expect(prompts).toEqual([]);
  expect(store.receipts.blocked('s')).toEqual([]);
  expect(s.busy).toBe(false);
  queued(ids);
  return { f, s, account, hooks, prompts, starts, queued, mailbox };
}

it('结清不启动驱动，保留队列给下一次明确发送', async () => {
  const h = await cold();
  await h.s.sendNow('first');
  expect(h.prompts).toEqual(['a']);
  expect(h.f.lastRequest()?.messages).toMatchObject([{ messageId: 'first' }]);
  expect((await h.s.history()).entries[0]).toMatchObject({ mode: 'later', uuid: 'first' });
  h.queued([]);
});

it('队首在串行命令前已撤回，本次不能改发下一条', async () => {
  const h = await cold(['first', 'second']);
  const permit = h.mailbox.recoveryPermit('s', () => h.s)!;
  expect(await h.s.unqueue('first')).toBe(true);
  expect(permit()).toBe(false);
  await nextTurn();
  expect(h.starts).not.toHaveBeenCalled();
  expect(h.prompts).toEqual([]);
  h.queued(['second']);
  await h.s.sendNow('second');
  expect(h.f.lastRequest()?.messages).toMatchObject([{ messageId: 'second' }]);
  h.queued([]);
});

it.each(['换号', '关闭'])('已排队的%s完成后，旧许可不能交付，显式发送可以继续', async change => {
  const h = await cold();
  if (change === '关闭') await h.s.start();
  const permit = h.mailbox.recoveryPermit('s', () => h.s)!;
  const work = change === '关闭' ? h.s.close() : h.s.configure({ account: { ...h.account, accountId: 'b' } });
  await work;
  expect(permit()).toBe(false);
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
  await h.s.sendNow('first');
  expect(h.prompts).toEqual([change === '关闭' ? 'a' : 'b']);
  h.queued([]);
});

it.each(['空队列', '冷待答'])('%s不拉起驱动', async change => {
  const h = await cold(change === '空队列' ? [] : ['first'], change === '冷待答');
  expect(h.mailbox.recoveryPermit('s', () => h.s)).toBeUndefined();
  expect(h.starts).not.toHaveBeenCalled();
  expect(h.prompts).toEqual([]);
  h.queued(change === '空队列' ? [] : ['first']);
});

async function interrupted() {
  const h = await cold(['first'], false, 'confirm');
  const turn = h.f.registry.store.inflightTurnId('s')!;
  expect(turn).toBeTruthy();
  return { ...h, resume: () => h.s.resumeInterrupted(turn, '续接', () => true) };
}

it.each(['开轮', '待答', '后台', '压缩'])('中断续跑异步启动中驱动报告%s，交付前再次判忙', async change => {
  const h = await interrupted();
  h.hooks.starting = emit => {
    if (change === '开轮') emit({ kind: 'turn.start',
      data: { turnId: 'auto', startedBy: 'engine', startedAt: 1, messageIds: [] } });
    if (change === '待答') emit({ kind: 'request',
      data: { kind: 'question', requestId: 'q', at: 1, questions: [] } });
    if (change === '后台') emit({ kind: 'background', data: { tasks: [{ taskId: 'bg', state: 'running' }] } });
    if (change === '压缩') emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'running' } });
  };
  await h.resume();
  expect(h.starts).toHaveBeenCalledOnce();
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
});

it.each(['绑定替换', '账号', '目录'])('中断续跑启动时%s变化不能借用已启动的驱动', async change => {
  const h = await interrupted();
  h.hooks.starting = () => {
    if (change === '绑定替换') h.s.record = { ...h.s.record };
    if (change === '账号') h.s.record.account = { ...h.account, accountId: 'b' };
    if (change === '目录') h.s.record.cwd = '/other';
  };
  await h.resume();
  expect(h.starts).toHaveBeenCalledOnce();
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
});

it.each(['退出', '释放'])('中断续跑启动通知里立即%s，不调用过期驱动', async change => {
  const h = await interrupted();
  let send!: (event: DriverEvent) => void;
  h.hooks.starting = emit => { send = emit; };
  const off = h.f.registry.watch(event => {
    if (event.kind !== 'session' || event.info.status !== 'idle') return;
    if (change === '退出') send({ kind: 'exit', data: { reason: 'closed' } });
    else h.f.registry.forget(h.s);
  });
  try { await h.resume(); }
  finally {
    off();
    if (change === '释放') await h.s.shutdown();
  }
  expect(h.starts).toHaveBeenCalledOnce();
  expect(h.prompts).toEqual([]);
  expect(h.f.registry.store.pending('s').map(q => q.messageId)).toEqual(['first']);
});

it('驱动拒收不提前抽队，已接受但没开轮也不重复交付', async () => {
  const h = await cold();
  h.hooks.prompt = async () => { throw new Error('拒收'); };
  await expect(h.s.sendNow('first')).rejects.toMatchObject({ code: 'INTERNAL' });
  await nextTurn();
  expect(h.prompts).toEqual(['a']);
  expect(h.f.registry.store.receipts.blocked('s')).toEqual([]);
  h.queued(['first']);
  h.hooks.prompt = async () => {};
  await Promise.all([h.s.warm(), h.s.warm()]);
  await h.s.warm();
  expect(h.prompts).toEqual(['a', 'a']);
  expect(h.s.busy).toBe(true);
  h.queued(['first']);
});

it.each(['warm', 'send'])('结清后显式 %s 仍按普通队列顺序交付', async action => {
  const h = await cold(['first', 'second']);
  if (action === 'warm') await h.s.warm();
  else await h.s.send({ messageId: 'new', content: [{ type: 'text', text: '新输入' }] });
  await vi.waitFor(() => expect(h.f.requests.map(r => r.messages[0].messageId)).toEqual(
    action === 'warm' ? ['first', 'second'] : ['first', 'second', 'new']));
  h.queued([]);
});
