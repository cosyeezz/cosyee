import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { seedBlockedHead } from '../testing/blockedHead.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

async function cold(ids = ['first'], pending = false, settlement = true) {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const f = fixture(true, { database });
  cleanups.push(() => f.dispose());
  const { store } = f.registry;
  const account = { type: f.type, machine: f.registry.machine, accountId: 'a' };
  store.save({ sessionId: 's', kind: 'chat', account, cwd: '/work', model: 'one',
    revision: 0, createdAt: 1, lastActiveAt: 1,
    requests: pending ? [{ kind: 'question', requestId: 'old', at: 1, questions: [] }] : [],
  });
  for (const messageId of ids) store.enqueue('s', {
    messageId, mode: 'queue', at: 1, content: [{ type: 'text', text: messageId }],
  });
  const blocked = settlement ? seedBlockedHead(store, 's') : undefined;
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
  return { f, s, account, hooks, prompts, starts, queued, blocked: blocked! };
}

it.each(['进入前', '启动中'])('结清后许可在%s失效，保留队列给下一次明确发送', async when => {
  const h = await cold();
  let valid = true;
  h.hooks.starting = () => { valid = false; };
  const work = h.s.resolveUnknown(h.blocked, 'discard', () => valid);
  if (when === '进入前') valid = false;
  await work;
  expect(h.starts).toHaveBeenCalledTimes(when === '进入前' ? 0 : 1);
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
  await h.s.sendNow('first');
  expect(h.prompts).toEqual(['a']);
  expect(h.f.lastRequest()?.messages).toMatchObject([{ messageId: 'first' }]);
  expect((await h.s.history()).entries[0]).toMatchObject({ mode: 'later', uuid: 'first' });
  h.queued([]);
});

it('队首在串行命令前已撤回，本次不能改发下一条', async () => {
  const h = await cold(['first', 'second'], false, false);
  const permit = h.f.registry.mailbox.recoveryPermit('s', () => h.s);
  const remove = h.s.unqueue('first');
  expect(await remove).toBe(true);
  expect(permit?.()).toBe(false);
  expect(h.starts).not.toHaveBeenCalled();
  expect(h.prompts).toEqual([]);
  h.queued(['second']);
  await h.s.sendNow('second');
  expect(h.f.lastRequest()?.messages).toMatchObject([{ messageId: 'second' }]);
  h.queued([]);
});

it.each(['换号', '关闭'])('已排队的%s完成后，旧许可不能交付，显式发送可以继续', async change => {
  const h = await cold(['first'], false, false);
  if (change === '关闭') await h.s.start();
  const permit = h.f.registry.mailbox.recoveryPermit('s', () => h.s);
  const work = change === '关闭' ? h.s.close() : h.s.configure({ account: { ...h.account, accountId: 'b' } });
  await work;
  expect(permit?.()).toBe(false);
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
  await h.s.sendNow('first');
  expect(h.prompts).toEqual([change === '关闭' ? 'a' : 'b']);
  h.queued([]);
});

it.each(['空队列', '冷待答'])('%s不拉起驱动', async change => {
  const h = await cold(change === '空队列' ? [] : ['first'], change === '冷待答', false);
  expect(h.f.registry.mailbox.recoveryPermit('s', () => h.s)).toBeUndefined();
  expect(h.starts).not.toHaveBeenCalled();
  expect(h.prompts).toEqual([]);
  h.queued(change === '空队列' ? [] : ['first']);
});

it.each(['开轮', '待答', '后台', '压缩'])('异步启动中驱动报告%s，交付前再次判忙', async change => {
  const h = await cold();
  h.hooks.starting = emit => {
    if (change === '开轮') emit({ kind: 'turn.start',
      data: { turnId: 'auto', startedBy: 'engine', startedAt: 1, messageIds: [] } });
    if (change === '待答') emit({ kind: 'request',
      data: { kind: 'question', requestId: 'q', at: 1, questions: [] } });
    if (change === '后台') emit({ kind: 'background', data: { tasks: [{ taskId: 'bg', state: 'running' }] } });
    if (change === '压缩') emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'running' } });
  };
  expect(await h.s.resolveUnknown(h.blocked, 'discard')).toBe(true);
  expect(h.starts).toHaveBeenCalledOnce();
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
});

it('驱动拒收不提前抽队，已接受但没开轮也不重复交付', async () => {
  const h = await cold();
  h.hooks.prompt = async () => { throw new Error('拒收'); };
  await expect(h.s.resolveUnknown(h.blocked, 'discard')).rejects.toMatchObject({ code: 'INTERNAL' });
  h.queued(['first']);
  h.hooks.prompt = async () => {};
  await Promise.all([h.s.warm(), h.s.warm()]);
  await h.s.warm();
  expect(h.prompts).toEqual(['a', 'a']);
  expect(h.s.busy).toBe(true);
  h.queued(['first']);
});

it.each(['绑定替换', '账号', '目录'])('启动时%s变化不能借用已启动的驱动', async change => {
  const h = await cold();
  h.hooks.starting = () => {
    if (change === '绑定替换') h.s.record = { ...h.s.record };
    if (change === '账号') h.s.record.account = { ...h.account, accountId: 'b' };
    if (change === '目录') h.s.record.cwd = '/other';
  };
  expect(await h.s.resolveUnknown(h.blocked, 'discard')).toBe(true);
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
});

it.each(['退出', '释放'])('启动通知里立即%s，不调用过期驱动', async change => {
  const h = await cold();
  let send!: (event: DriverEvent) => void;
  h.hooks.starting = emit => { send = emit; };
  const off = h.f.registry.watch(event => {
    if (event.kind !== 'session' || event.info.status !== 'idle') return;
    if (change === '退出') send({ kind: 'exit', data: { reason: 'closed' } });
    else h.f.registry.forget(h.s);
  });
  try { await h.s.resolveUnknown(h.blocked, 'discard'); }
  finally {
    off();
    if (change === '释放') await h.s.shutdown();
  }
  expect(h.prompts).toEqual([]);
  expect(h.f.registry.store.pending('s').map(q => q.messageId)).toEqual(['first']);
});

it.each(['过期', '有效'])('驱动同步开完自主回合，%s许可都不能被旧的自动出队补发', async status => {
  const h = await cold();
  let valid = true;
  h.hooks.starting = emit => {
    emit({ kind: 'turn.start', data: { turnId: 'auto', startedBy: 'engine', startedAt: 1, messageIds: [] } });
    valid = status === '有效';
    emit({ kind: 'turn.end', data: { outcome: 'ok' } });
  };
  await h.s.resolveUnknown(h.blocked, 'discard', () => valid);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
  await h.s.sendNow('first');
  expect(h.prompts).toEqual(['a']);
  h.queued([]);
});

it.each(['warm', 'send'])('许可过期后显式 %s 仍按普通队列顺序交付', async action => {
  const h = await cold(['first', 'second']);
  let valid = true;
  h.hooks.starting = () => { valid = false; };
  await h.s.resolveUnknown(h.blocked, 'discard', () => valid);
  h.queued(['first', 'second']);
  if (action === 'warm') await h.s.warm();
  else await h.s.send({ messageId: 'new', content: [{ type: 'text', text: '新输入' }] });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(h.f.requests.map(r => r.messages[0].messageId)).toEqual(
    action === 'warm' ? ['first', 'second'] : ['first', 'second', 'new']);
  h.queued([]);
});

it.each(['仅快照', '仅记录'])('待答暂时%s可见，也不能恢复队列', async source => {
  const h = await cold();
  const request = { kind: 'question' as const, requestId: 'old', at: 1, questions: [] };
  if (source === '仅快照') h.s.stream.publish('request', request);
  else h.s.record.requests = [request];
  await h.s.resolveUnknown(h.blocked, 'discard');
  expect(h.starts).not.toHaveBeenCalled();
  expect(h.prompts).toEqual([]);
  h.queued(['first']);
});

it('最后一次检查到 prompt 调用之间不会再次异步让出', async () => {
  const h = await cold();
  const observed: string[][] = [];
  await h.s.resolveUnknown(h.blocked, 'discard', () => {
    if (h.s.live) queueMicrotask(() => observed.push([...h.prompts]));
    return true;
  });
  expect(observed).toEqual([['a']]);
});
