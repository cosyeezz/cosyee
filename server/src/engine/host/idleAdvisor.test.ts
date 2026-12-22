import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDLE_COMPACT_DEFAULT, type EngineEvent, type EngineUsage, type ServerMsg } from '@cosyee/shared';
import { CodeBuddyUsage } from '../adapters/codebuddy/protocol.js';
import type { DriverEvent, DriverSession } from '../contract.js';
import { EngineSocketBridge } from '../consumers/bridge.js';
import { idleCheckText, type IdleTurnEnd } from '../consumers/idleCompact.js';
import { MainSessions } from '../consumers/main.js';
import { fixture } from '../runtime/fake-adapter.js';
import { IdleAdvisor, type IdleAdvisorOptions } from './idleAdvisor.js';

const id = 's';
const MIN = 60_000;
const AT = 100 * MIN;
const HOUR = 60 * MIN;
const point = { used: 50_000, lastAssistantAt: AT, ttlMs: HOUR };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const message = (messageId: string) => ({ messageId, content: [{ type: 'text' as const, text: '继续' }] });
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

type Prompt = Parameters<DriverSession['prompt']>[0];

// send 走 startFor('retry')，公开 start 只负责 normal，不能用它模拟发送前等待。
function observeStart(session: Awaited<ReturnType<typeof setup>>['session']) {
  const target = session as unknown as { startFor: (purpose: 'retry') => Promise<DriverSession | undefined> };
  return vi.spyOn(target, 'startFor');
}

async function setup(original = false) {
  const root = process.env.COSYEE_HOME!;
  const f = fixture(true, { database: join(root, randomUUID() + '.sqlite'), workRoot: root });
  const { registry, adapter } = f;
  const prompts: Prompt[] = [];
  const starts: string[] = [];
  let emit!: (event: DriverEvent) => void;
  const hooks: {
    prompt?(req: Prompt): 'pending' | void;
    event?(event: EngineEvent): EngineEvent;
    focus?: string;
    now: number;
  } = { now: AT };
  const create = adapter.createDriver;
  if (!original) vi.spyOn(adapter, 'createDriver').mockImplementation(async ctx => {
    const driver = await create(ctx);
    const start = driver.start;
    driver.start = async (spec, publish) => {
      starts.push(spec.sessionId);
      emit = publish;
      const live = await start(spec, publish);
      live.prompt = async req => {
        prompts.push(req);
        if (hooks.prompt?.(req) === 'pending') return;
        emit({ kind: 'turn.start', data: { turnId: req.turnId, startedAt: hooks.now,
          startedBy: 'message', messageIds: req.messages.map(m => m.messageId) } });
      };
      return live;
    };
    return driver;
  });

  const events: EngineEvent[] = [];
  const ends: (IdleTurnEnd | undefined)[] = [];
  const errors: unknown[] = [];
  const alarms = new Set<() => void>();
  const observe = vi.fn(), unobserve = vi.fn();
  const mains = new MainSessions(registry, () => ({
    onError: error => errors.push(error),
    onEvent(event) {
      events.push(event);
      const end = host.onEvent(hooks.event?.(event) ?? event, hooks.focus);
      if (event.kind === 'turn.end') {
        ends.push(end);
        if (!end) host.watch.schedule(event.sessionId);
      }
    },
  }));
  const options: IdleAdvisorOptions = {
    registry, mains, now: () => hooks.now,
    quiescent: vi.fn(() => true),
    store: { get: () => IDLE_COMPACT_DEFAULT, set() {} }, broadcast() {},
    scheduler: { observe, unobserve },
    setTimer(fn, ms, value) {
      const fire = () => { alarms.delete(fire); fn(value); };
      alarms.add(fire);
      return fire;
    },
    clearTimer: handle => { alarms.delete(handle as () => void); },
    onError: (_, error) => { errors.push(error); },
  };
  const host = new IdleAdvisor(options);
  cleanups.push(async () => { host.dispose(); await mains.dispose(); await registry.dispose(); });
  const open = () => mains.open({ sessionId: id, type: f.type, cwd: root, model: 'one' });
  const main = await open();
  const session = registry.peekLocal(id)!;
  const send = async (messageId: string = randomUUID(), announce = true) => {
    if (announce) host.onMessage(id, messageId);
    await mains.peek(id)!.send(message(messageId));
    await flush();
  };
  const usage = (patch: Partial<EngineUsage> = {}) => {
    const data: EngineUsage = {
      requestId: randomUUID(), turnId: registry.peekLocal(id)!.current.turn?.turnId, scope: 'main', at: hooks.now,
      input: 12_345, output: 1_655, cacheRead: 30_000, cacheWrite: 6_000, cacheWrite1h: 5_000, ...patch,
    };
    emit({ kind: 'usage', data });
    return data;
  };
  const finish = async (compacted = false) => {
    emit({ kind: 'turn.end', data: { outcome: 'ok', compacted } });
    await flush();
  };
  const reply = async (patch: Partial<EngineUsage> = {}) => {
    await send();
    const u = usage(patch);
    await finish();
    return u;
  };
  const fire = (at = AT + 50 * MIN) => {
    hooks.now = at;
    expect(alarms.size).toBe(1);
    [...alarms][0]();
  };
  return { registry, mains, main, session, f, options, host, watch: host.watch, events, ends, errors, alarms,
    starts, prompts, hooks, observe, unobserve, open, send, usage, finish, reply, fire, emit: (e: DriverEvent) => emit(e) };
}

describe('闲置证据', () => {
  it('只取末次主请求，覆盖修正不延长缓存、旧请求和子代理不覆盖主用量', async () => {
    const h = await setup();
    await h.send();
    const first = h.usage({ input: 100_000 });
    const last = h.usage();
    h.usage({ scope: 'subagent', input: 800_000 });
    h.usage({ ...first, input: 300_000 });
    h.usage({ ...last, output: 2_000, at: AT + MIN });
    h.usage({ scope: 'compaction' });
    h.usage({ estimated: true });
    expect(h.host.advisor(id)).toBeUndefined();
    await h.finish();
    const view = h.host.advisor(id)!;
    expect(view).toEqual({ ...point, used: 50_345 });
    view.used = 0;
    expect(h.host.advisor(id)?.used).toBe(50_345);
    expect(h.alarms.size).toBe(1);
  });

  it.each([
    ['估算', { estimated: true }], ['子代理', { scope: 'subagent' }], ['压缩', { scope: 'compaction' }],
    ['未知回合', { turnId: 'unknown' }], ['只有信封', { turnId: undefined }], ['无请求', { requestId: '' }],
  ] as const)('%s 的一小时字段不构成主回复', async (_, patch) => {
    const h = await setup();
    await h.reply(patch);
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.observe).not.toHaveBeenCalled();
  });

  it.each([undefined, null, 0, -1, Infinity, NaN])('新请求 cacheWrite1h=%s 不借用旧请求 TTL', async cacheWrite1h => {
    const h = await setup();
    await h.send();
    h.usage();
    h.usage({ cacheWrite1h, output: null, input: 14_000 });
    await h.finish();
    expect(h.host.advisor(id)).toEqual({ ...point, ttlMs: undefined });
    expect(h.alarms.size).toBe(0);
  });

  it('原样运行不报告 TTL 的适配器，用量和上下文都不会触发检查', async () => {
    const h = await setup(true);
    await h.send();
    expect(h.f.requests).toHaveLength(1);
    expect(h.main.state.usage).toMatchObject([{ scope: 'main', cacheWrite: null }]);
    expect(h.watch.size).toBe(0);
    expect(h.host.advisor(id)).toBeUndefined();
  });

  it('CodeBuddy 有精确缓存写入、命中和上下文占用，缺少 TTL 仍不登记', async () => {
    const h = await setup();
    const adapter = new CodeBuddyUsage(id, () => {});
    const { id: requestId, usage } = adapter.push({ _meta: {
      'codebuddy.ai/messageId': 'm',
      usage: { prompt_tokens: 48_345, completion_tokens: 1_655, cache_read_input_tokens: 30_000,
        cache_creation_input_tokens: 6_000 },
    } })!;
    await h.reply({ requestId, cacheWrite1h: undefined, ...usage });
    expect(h.host.advisor(id)).toEqual({ ...point, ttlMs: undefined });
    expect(h.watch.size).toBe(0);
  });

  it('同毫秒先收新消息，拒绝上轮、旁轮和重放，接收匹配消息开出的新轮', async () => {
    const h = await setup();
    const old = await h.reply();
    const replay = h.events.slice();
    h.host.onMessage(id, 'next');
    expect(h.host.advisor(id)).toBeUndefined();
    h.usage({ ...old, input: 900_000 });
    await flush();
    for (const event of replay) h.host.onEvent(event);
    h.watch.setIdleCompact({ enabled: true });
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.watch.size).toBe(0);
    await h.send('other', false);
    h.usage();
    await h.finish();
    expect(h.host.advisor(id)).toBeUndefined();
    await h.send('next', false);
    h.usage();
    h.usage({ ...old, input: 123 });
    await h.finish();
    expect(h.host.advisor(id)).toEqual(point);
    for (const event of replay) h.host.onEvent(event);
    expect(h.host.advisor(id)).toEqual(point);
    expect(h.alarms.size).toBe(1);
  });

  it('消息到达时驱动已开轮而观察者尚未处理，旧轮后续用量不能解锁', async () => {
    const h = await setup();
    await h.reply();
    h.emit({ kind: 'turn.start', data: { startedBy: 'engine', messageIds: [], turnId: 'auto', startedAt: AT } });
    h.host.onMessage(id, 'user');
    h.usage();
    await h.finish();
    expect(h.host.advisor(id)).toBeUndefined();
    await h.send('user', false);
    h.usage();
    await h.finish();
    expect(h.host.advisor(id)).toEqual(point);
  });

  it('新回合立即撤旧计时，无主用量的轮末和迟到修正不能补排', async () => {
    const h = await setup();
    const old = await h.reply();
    h.emit({ kind: 'turn.start', data: { startedBy: 'engine', messageIds: [], turnId: 'auto', startedAt: AT } });
    await flush();
    expect(h.watch.size).toBe(0);
    h.usage(old);
    await h.finish();
    h.usage({ turnId: 'auto' });
    await flush();
    h.watch.setIdleCompact({ enabled: true });
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.watch.size).toBe(0);
  });

  it.each(['轮内', '轮外', '仅终态'])('压缩%s归零，同毫秒旧修正不能复活，新轮可以登记', async mode => {
    const h = await setup();
    await h.send();
    const u = h.usage();
    if (mode === '轮外') await h.finish();
    if (mode !== '仅终态') {
      h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'running' } });
      h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
    }
    h.usage(u);
    if (mode !== '轮外') await h.finish(mode === '仅终态');
    await flush();
    expect(h.host.advisor(id)).toEqual({ used: 0, lastAssistantAt: 0 });
    expect(h.alarms.size).toBe(0);
    await h.reply();
    expect(h.host.advisor(id)).toEqual(point);
    expect(h.alarms.size).toBe(1);
  });
});

describe('闲置登记生命周期', () => {
  it('同一驱动重新观察只复用亲历的回复，新顾问和新消息后的快照不排期', async () => {
    const h = await setup();
    const u = await h.reply();
    const reconnect = async () => {
      await h.mains.release(id);
      expect(h.host.advisor(id)).toBeUndefined();
      await h.mains.observe(id);
      await flush();
      const event = h.events.at(-1)!;
      expect(event.kind).toBe('snapshot');
      return event;
    };
    const snapshot = await reconnect();
    expect(h.host.advisor(id)).toEqual(point);
    const cold = new IdleAdvisor(h.options);
    cold.onEvent(snapshot);
    cold.watch.schedule(id);
    expect(cold.watch.size).toBe(0);
    cold.dispose();
    h.host.onMessage(id, 'waiting');
    h.usage(u);
    await flush();
    await reconnect();
    h.watch.setIdleCompact({ enabled: true });
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.alarms.size).toBe(0);
  });

  it('快照不能用变更过的主请求接手旧证据，断开期间的压缩也不补排', async () => {
    const h = await setup();
    const old = await h.reply();
    await h.mains.release(id);
    h.usage({ ...old, cacheWrite1h: 0 });
    await h.mains.observe(id);
    await flush();
    expect(h.watch.size).toBe(0);
    await h.reply();
    await h.mains.release(id);
    await h.session.invoke('compact', 'start', { focus: '' });
    await h.mains.observe(id);
    await flush();
    expect(h.alarms.size).toBe(0);
    h.watch.setIdleCompact({ enabled: true });
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.watch.size).toBe(0);
  });

  it('桥按有效游标补发及无效游标重连，不重复登记，也不恢复已取消的检查', async () => {
    const h = await setup();
    const bridge = new EngineSocketBridge(h.mains, { defaultType: h.f.type });
    cleanups.push(async () => bridge.dispose());
    const subscribe = async (epoch: string, seq: number) => {
      const frames: ServerMsg[] = [];
      const client = { send(frame: ServerMsg) { frames.push(frame); } };
      bridge.addClient(client);
      await bridge.handle(client, { t: 'subscribe', sessionId: id, after: { epoch, seq } });
      await flush();
      bridge.removeClient(client);
      return frames;
    };
    await h.reply();
    const { epoch, seq } = h.session.stream;
    expect((await subscribe(epoch, 0)).some(f => f.t === 'event')).toBe(true);
    expect((await subscribe('old', seq)).some(f => f.t === 'status')).toBe(true);
    expect(h.host.advisor(id)).toEqual(point);
    expect(h.observe).toHaveBeenCalledTimes(1);
    h.host.onMessage(id, 'user');
    await subscribe(epoch, 0);
    await subscribe('old', seq);
    expect(h.watch.size).toBe(0);
    expect(h.prompts).toHaveLength(1);
  });

  it('同一 Session 换代后即使 epoch 与末轮未变也不复用用量或计时', async () => {
    const h = await setup();
    await h.reply();
    const [alarm] = h.alarms;
    const old = h.session.live!;
    const { epoch } = h.session.stream;
    const last = h.session.current.lastTurn;
    await h.session.close();
    await flush();
    expect(h.watch.size).toBe(0);
    expect(h.host.live(id)).toBeUndefined();
    await h.session.warm();
    await flush();
    expect(h.session.live).not.toBe(old);
    expect(h.session.stream.epoch).toBe(epoch);
    expect(h.session.current.lastTurn).toBe(last);
    h.watch.setIdleCompact({ enabled: true });
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.watch.size).toBe(0);
    await h.reply();
    h.host.forget(id, old);
    h.host.onEvent(h.events.find(e => e.kind === 'closed')!);
    alarm();
    expect(h.host.advisor(id)).toEqual(point);
    expect(h.alarms.size).toBe(1);
    expect(h.prompts).toHaveLength(2);
  });

  it('换代未观察到 closed，重连拿到带正数用量的旧快照仍不能登记', async () => {
    const h = await setup();
    await h.reply();
    const replay = h.events.slice();
    await h.mains.release(id);
    await h.session.close();
    await h.session.warm();
    await h.mains.observe(id);
    await flush();
    expect(h.mains.peek(id)!.state.usage[0].cacheWrite1h).toBe(5_000);
    for (const event of replay) h.host.onEvent(event);
    expect(h.watch.size).toBe(0);
    expect(h.host.advisor(id)).toBeUndefined();
  });

  it('删除后同 id 重建只认新会话，旧游标、旧退出和旧回调都不干扰它', async () => {
    const h = await setup();
    await h.reply();
    const old = h.session.live!;
    const [alarm] = h.alarms;
    await h.session.remove();
    await flush();
    h.host.forget(id);
    await h.mains.release(id);
    const closed = h.events.find(e => e.kind === 'closed')!;
    await h.open();
    await h.reply({ input: 12_346 });
    const session = h.registry.peekLocal(id)!;
    expect(session).not.toBe(h.session);
    expect(session.stream.epoch).not.toBe(closed.epoch);
    h.host.onEvent({ ...closed, seq: session.stream.seq });
    h.host.forget(id, old);
    alarm();
    expect(h.host.advisor(id)).toEqual({ ...point, used: 50_001 });
    expect(h.alarms.size).toBe(1);
    h.host.dispose();
    h.host.dispose();
    h.host.onEvent(closed);
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.host.live(id)).toBeUndefined();
    expect(h.alarms.size).toBe(0);
    expect(h.unobserve).toHaveBeenCalledTimes(2);
  });

  it('交付保存失败只发 exited 也释放原计时和证据', async () => {
    const h = await setup();
    await h.reply();
    h.session.record.requests = [{ kind: 'plan', requestId: 'old', at: AT, plan: '旧计划', stale: true }];
    vi.spyOn(h.registry.store, 'save').mockImplementationOnce(() => { throw new Error('写失败'); });
    await h.send('blocked', false);
    await h.session.close();
    await flush();
    expect(h.events.at(-1)).toMatchObject({ kind: 'status', data: { status: 'exited' } });
    expect(h.watch.size).toBe(0);
    expect(h.alarms.size).toBe(0);
  });
});

describe('本机串行交付', () => {
  it('按原消息只交付一次，开轮先于返回也能精确静默收尾', async () => {
    const h = await setup();
    await h.reply();
    const submit = vi.spyOn(h.main, 'send');
    const deliver = vi.spyOn(h.mains, 'deliver');
    const send = vi.spyOn(h.session, 'send');
    h.hooks.prompt = req => { h.host.onMessage(id, req.messages[0].messageId); };
    h.fire();
    await flush();
    expect(h.errors).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    const check = h.prompts[1].messages[0];
    expect(send).toHaveBeenCalledWith({ ...check, meta: { origin: 'idle-check' } }, expect.any(Function));
    expect(check).toEqual({ messageId: expect.any(String), source: 'system', content: [{ type: 'text', text: idleCheckText() }] });
    expect(h.registry.store.seen(id, check.messageId)).toBe(true);
    expect(h.registry.store.pending(id)).toEqual([]);
    h.usage();
    await h.finish();
    h.watch.setIdleCompact({ enabled: true });
    expect(h.ends).toEqual([undefined, { quiet: true, resume: false }]);
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.alarms.size).toBe(0);
    expect(h.prompts).toHaveLength(2);
    expect(h.starts).toHaveLength(1);
  });

  it('用户在检查轮中接手，保留正常收尾，不压缩或续跑', async () => {
    const h = await setup();
    await h.reply();
    h.fire();
    await flush();
    h.hooks.focus = '重点';
    h.host.onMessage(id, 'takeover');
    h.usage();
    await h.finish();
    expect(h.ends.at(-1)).toEqual({ quiet: false, resume: false });
    expect(h.watch.size).toBe(0);
    await h.send('takeover', false);
    h.usage();
    await h.finish();
    expect(h.ends.at(-1)).toBeUndefined();
    expect(h.alarms.size).toBe(1);
    expect(h.prompts).toHaveLength(3);
  });

  it('串行队列里已受理但未开轮的普通发送优先，不复制到 SQLite 队列', async () => {
    const h = await setup();
    await h.reply();
    h.hooks.prompt = () => 'pending';
    const sending = h.session.send(message('queued-first'));
    h.fire();
    await sending;
    await flush();
    expect(h.session.busy).toBe(true);
    expect(h.session.current.turn).toBeNull();
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1].messages[0].messageId).toBe('queued-first');
    expect(h.registry.store.pending(id).map(item => item.messageId)).toEqual(['queued-first']);
    expect(h.errors).toHaveLength(1);
    expect(h.watch.size).toBe(1);
    h.watch.schedule(id);
    expect(h.alarms.size).toBe(0);
  });

  it('串行前已有完整用户轮，即使同毫秒又空闲也拒绝旧检查', async () => {
    const h = await setup();
    await h.reply();
    const first = h.session.send(message('real'));
    h.hooks.prompt = () => { queueMicrotask(() => { h.usage(); h.emit({ kind: 'turn.end', data: { outcome: 'ok' } }); }); };
    h.fire();
    await first;
    await flush();
    expect(h.session.busy).toBe(false);
    expect(h.prompts).toHaveLength(2);
    expect(h.ends).toEqual([undefined, undefined]);
    expect(h.alarms.size).toBe(1);
  });

  it.each(['到期', '过期', '提前', '最后一毫秒', '刚好到点'] as const)('等待启动后%s才返回，实际交付遵守半开窗口', async mode => {
    const h = await setup();
    await h.reply();
    const start = h.session['startFor'].bind(h.session);
    const at = { 到期: HOUR, 过期: HOUR + 1, 提前: 50 * MIN - 1, 最后一毫秒: HOUR - 1, 刚好到点: 50 * MIN }[mode]!;
    const startup = observeStart(h.session).mockImplementationOnce(async purpose => {
      const live = await start(purpose);
      h.hooks.now = AT + at;
      return live;
    });
    h.fire();
    await flush();
    expect(startup).toHaveBeenCalledWith('retry');
    const ok = mode === '最后一毫秒' || mode === '刚好到点';
    expect(h.prompts).toHaveLength(ok ? 2 : 1);
    expect(h.errors).toHaveLength(ok ? 0 : 1);
    expect(h.registry.store.pending(id)).toEqual([]);
    expect(h.starts).toHaveLength(1);
    if (ok) {
      await h.finish();
      expect(h.ends.at(-1)).toEqual({ quiet: true, resume: false });
    }
  });

  it.each(['宿主忙', '抛错', '消息', '关闭', '驱动退出', '撤销登记'])('启动前同步重入%s，不进入 start 或 prompt', async mode => {
    const h = await setup();
    await h.reply();
    const start = observeStart(h.session);
    // 看门狗的 quiescent 已经通过，串行回调执行时再插入占用。
    h.fire();
    h.options.quiescent = () => {
      if (mode === '抛错') throw new Error('无法检查空闲');
      if (mode === '消息') h.host.onMessage(id, 'new');
      if (mode === '关闭') h.host.dispose();
      if (mode === '驱动退出') h.emit({ kind: 'exit', data: { reason: 'crashed' } });
      if (mode === '撤销登记') h.host.forget(id);
      return mode !== '宿主忙';
    };
    await flush();
    expect(start).not.toHaveBeenCalled();
    expect(h.starts).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
    expect(h.registry.store.pending(id)).toEqual([]);
    expect(h.alarms.size).toBe(0);
    if (mode === '抛错' || mode === '宿主忙') expect(h.errors).toHaveLength(1);
  });

  it.each(['禁用', '提高阈值', '宿主忙', '切换控制器', '新消息', '新事件', '新绑定', '关闭'])(
    '启动后 prompt 前%s，放弃发送', async mode => {
      const h = await setup();
      await h.reply();
      const start = h.session['startFor'].bind(h.session);
      const startup = observeStart(h.session).mockImplementationOnce(async purpose => {
        const live = await start(purpose);
        if (mode === '禁用') h.watch.setIdleCompact({ enabled: false });
        if (mode === '提高阈值') h.watch.setIdleCompact({ minTokens: 50_001 });
        if (mode === '宿主忙') h.options.quiescent = () => false;
        if (mode === '切换控制器') {
          await h.mains.release(id);
          await h.mains.observe(id);
          await flush();
        }
        if (mode === '新消息') h.host.onMessage(id, 'user');
        if (mode === '新事件') h.emit({ kind: 'notice', data: { level: 'warn', message: '状态变化' } });
        if (mode === '新绑定') h.session.record = { ...h.session.record };
        if (mode === '关闭') h.host.dispose();
        return live;
      });
      h.fire();
      await flush();
      await flush();
      expect(startup).toHaveBeenCalledTimes(1);
      expect(startup).toHaveBeenCalledWith('retry');
      expect(h.prompts).toHaveLength(1);
      expect(h.alarms.size).toBe(0);
      expect(h.registry.store.pending(id)).toEqual([]);
      if (mode !== '新消息' && mode !== '关闭') expect(h.errors).toHaveLength(1);
    },
  );

  it.each(['排队', '卡片', '当前请求', '遗留请求', '后台', '压缩中', '切换驱动', '非空闲状态'])(
    '实际会话有%s，即使宿主判静止也不交付', async mode => {
      const h = await setup();
      await h.send();
      h.usage();
      if (mode === '压缩中') h.emit({ kind: 'compaction', data: { phase: 'running', trigger: 'auto' } });
      await h.finish();
      const request = { kind: 'plan' as const, requestId: 'plan', at: AT, plan: '待审批' };
      if (mode === '排队') h.session.stream.publish('queue', { items: [{ ...message('q'), mode: 'queue', at: AT }] });
      if (mode === '卡片') h.emit({ kind: 'request', data: request });
      if (mode === '当前请求') h.session.stream.publish('request', request);
      if (mode === '遗留请求') h.session.record.requests = [request];
      if (mode === '后台') h.emit({ kind: 'background', data: { tasks: [{ taskId: 'task', state: 'running' }] } });
      if (mode === '切换驱动') h.session.restart = true;
      if (mode === '非空闲状态') h.session.stream.publish('status', { status: 'starting' });
      h.fire();
      await flush();
      expect(h.prompts).toHaveLength(1);
      expect(h.alarms.size).toBe(0);
      expect(h.starts).toHaveLength(1);
    },
  );

  it('驱动拒收后撤销 quiet，设置重排、迟到用量不重试，真实新回复可重新登记', async () => {
    const h = await setup();
    const old = await h.reply();
    h.hooks.prompt = () => { throw new Error('拒收'); };
    h.fire();
    await flush();
    const failed = h.prompts[1].messages[0];
    expect(h.errors).toHaveLength(1);
    expect(h.watch.size).toBe(1);
    expect(h.registry.store.pending(id)).toEqual([]);
    expect(h.registry.store.seen(id, failed.messageId)).toBe(false);
    h.usage(old);
    await flush();
    h.watch.setIdleCompact({ enabled: false });
    h.watch.setIdleCompact({ enabled: true });
    h.watch.schedule(id);
    expect(h.alarms.size).toBe(0);
    h.hooks.prompt = undefined;
    await h.send(failed.messageId, false);
    h.usage();
    await h.finish();
    expect(h.ends).toEqual([undefined, undefined]);
    expect(h.alarms.size).toBe(1);
    expect(h.prompts).toHaveLength(3);
  });
});

describe('重入和观测开销', () => {
  it('已开轮的检查重连后仍按原件静默收尾，不能被快照清掉', async () => {
    const h = await setup();
    await h.reply();
    h.fire();
    await flush();
    expect(h.main.state.turn?.messageIds).toEqual([h.prompts[1].messages[0].messageId]);
    await h.mains.release(id);
    await h.mains.observe(id);
    await flush();
    h.usage();
    await h.finish();
    expect(h.ends.at(-1)).toEqual({ quiet: true, resume: false });
    expect(h.alarms.size).toBe(0);
  });

  it('最后读钟重入禁用，启动前不能沿用旧设置', async () => {
    const h = await setup();
    await h.reply();
    const start = observeStart(h.session);
    h.fire();
    h.options.now = () => {
      h.watch.setIdleCompact({ enabled: false });
      return h.hooks.now;
    };
    await flush();
    expect(start).not.toHaveBeenCalled();
    expect(h.errors).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
  });

  it('同一 live 的拒收标记跨重新观察保留，更新阈值也不重试', async () => {
    const h = await setup();
    await h.reply();
    h.hooks.prompt = () => { throw new Error('拒收'); };
    h.fire();
    await flush();
    await h.mains.release(id);
    await h.mains.observe(id);
    await flush();
    h.watch.setIdleCompact({ minTokens: 40_000 });
    h.watch.schedule(id);
    expect(h.watch.size).toBe(1);
    expect(h.alarms.size).toBe(0);
    expect(h.errors).toHaveLength(1);
  });

  it('普通帧不查会话，顾问和设置重排只读内存，不复制整份状态或扫描用量', async () => {
    const h = await setup();
    await h.reply();
    const peek = vi.spyOn(h.registry, 'peekLocal');
    const history = vi.spyOn(h.session, 'history');
    const sql = vi.spyOn(h.registry.store as unknown as { sql(query: string): unknown }, 'sql');
    const state = vi.spyOn(h.session, 'state');
    const event = h.events.find(e => e.kind === 'message')!;
    for (let i = 0; i < 1_000; i++) h.host.onEvent(event);
    expect(peek.mock.calls.length).toBe(0);
    const usage = h.session.current.usage;
    const reads: PropertyKey[] = [];
    h.session.current.usage = new Proxy(usage, {
      get(target, prop, receiver) { reads.push(prop); return Reflect.get(target, prop, receiver); },
    });
    try {
      expect(h.host.advisor(id)).toEqual(point);
      h.watch.setIdleCompact({ enabled: true });
    } finally { h.session.current.usage = usage; }
    expect(reads).toEqual(['0', '0']);
    expect(history).not.toHaveBeenCalled();
    expect(sql).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
  });
});

describe('来源复核', () => {
  it.each(['旧 epoch', '超前序号', '旧开轮序号', '开轮信封', '用量信封', '收尾信封'])(
    '%s 不得仅凭快照里恰好有相同请求获得归属', async mode => {
      const h = await setup();
      h.session.stream.publish('notice', { level: 'warn', message: '提示' });
      const before = h.session.stream.seq;
      h.hooks.event = event => {
        if (event.kind === 'turn.start') {
          if (mode === '旧开轮序号') return { ...event, seq: before };
          if (mode === '开轮信封') return { ...event, turnId: 'different' };
        }
        if (event.kind === 'usage') {
          if (mode === '旧 epoch') return { ...event, epoch: 'previous' };
          if (mode === '超前序号') return { ...event, seq: h.session.stream.seq + 1 };
          if (mode === '用量信封') return { ...event, turnId: 'different' };
        }
        if (event.kind === 'turn.end' && mode === '收尾信封') return { ...event, turnId: 'different' };
        return event;
      };
      await h.send();
      h.usage();
      await flush();
      h.emit({ kind: 'notice', data: { level: 'warn', message: '下一帧' } });
      await h.finish();
      expect(h.main.state.usage[0].cacheWrite1h).toBe(5_000);
      expect(h.host.advisor(id)).toBeUndefined();
      expect(h.alarms.size).toBe(0);
    },
  );

  it('迟到的开轮重放不能用新序号复用旧 turnId', async () => {
    const h = await setup();
    const old = await h.reply();
    h.host.onMessage(id, 'user');
    h.session.stream.publish('turn.start', { turnId: old.turnId!, startedBy: 'message', messageIds: ['user'], startedAt: AT });
    h.usage();
    h.session.stream.publish('turn.end', { outcome: 'ok' });
    await flush();
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.watch.size).toBe(0);
  });

  it('未亲见运行中的轮且收尾已不是流尾，不能把积压事件归给当前驱动', async () => {
    const h = await setup();
    await h.session.warm();
    await flush();
    h.emit({ kind: 'turn.start', data: { turnId: 'burst', startedAt: AT, messageIds: [], startedBy: 'engine' } });
    h.usage();
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    h.emit({ kind: 'notice', data: { level: 'warn', message: '状态变化' } });
    await flush();
    expect(h.host.advisor(id)).toBeUndefined();
    expect(h.alarms.size).toBe(0);
  });

  it('已亲见运行中的轮可接受收尾后紧跟的普通帧', async () => {
    const h = await setup();
    await h.send();
    h.usage();
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    h.emit({ kind: 'notice', data: { level: 'warn', message: '状态变化' } });
    await flush();
    expect(h.host.advisor(id)).toEqual(point);
    expect(h.alarms.size).toBe(1);
  });

  it('退出已到本机会话而观察者尚未处理，实时查询立即失效', async () => {
    const h = await setup();
    await h.reply();
    h.emit({ kind: 'exit', data: { reason: 'closed' } });
    expect(h.host.advisor(id)).toBeUndefined();
    await flush();
    expect(h.alarms.size).toBe(0);
  });

  it('当前轮或末轮已变化，即使新轮事件还未分派也不暴露上次用量', async () => {
    const h = await setup();
    await h.reply();
    h.emit({ kind: 'turn.start', data: { turnId: 'new', startedAt: AT, messageIds: [], startedBy: 'engine' } });
    expect(h.host.advisor(id)).toBeUndefined();
    h.usage();
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    expect(h.host.advisor(id)).toBeUndefined();
    await flush();
    expect(h.host.advisor(id)).toEqual(point);
  });

  it('顾问不为无关、冷或非主会话建立观察者和驱动', async () => {
    const h = await setup();
    const engine = await h.registry.get(h.f.type);
    const session = await engine.open({ sessionId: 'delegate', cwd: process.env.COSYEE_HOME!, kind: 'delegate' });
    await session.warm();
    expect(session.live).toBeDefined();
    const peek = vi.spyOn(h.registry, 'localSession');
    for (const sid of [id, 'delegate', 'missing']) {
      expect(h.host.live(sid)).toBeUndefined();
      expect(h.host.advisor(sid)).toBeUndefined();
      h.watch.schedule(sid);
    }
    expect(h.mains.peek('delegate')).toBeUndefined();
    expect(peek).not.toHaveBeenCalled();
    expect(h.starts).toEqual(['delegate']);
  });
});

describe('临近交付', () => {
  it('过期的驱动或重复调用不进入串行队列，自己的检查 ID 不触发用户接手', async () => {
    const h = await setup();
    await h.reply();
    const send = vi.spyOn(h.session, 'send');
    await expect(h.host.send(id, message('wrong'), {})).rejects.toThrow('已失效');
    expect(send).not.toHaveBeenCalled();
    h.fire();
    const [check] = send.mock.calls[0];
    h.host.onMessage(id, check.messageId);
    await expect(h.host.send(id, check, h.session.live!)).rejects.toThrow('已失效');
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.prompts).toHaveLength(2);
    await h.finish();
    expect(h.ends.at(-1)).toEqual({ quiet: true, resume: false });
  });

  it('错误地交给发送函数的无 TTL 用量也不能启动', async () => {
    const h = await setup();
    await h.reply({ cacheWrite1h: 0 });
    const start = observeStart(h.session);
    h.hooks.now = AT + 50 * MIN;
    await expect(h.host.send(id, message('wrong'), h.session.live!)).rejects.toThrow('已失效');
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['用户接手', '实时退出', '驱动替换', '卸载控制器'])('读钟同步触发%s，ready 返回前还需核实原实例', async mode => {
    const h = await setup();
    await h.reply();
    const start = observeStart(h.session);
    h.fire();
    let release: Promise<void> | undefined;
    h.options.now = () => {
      if (mode === '用户接手') h.host.onMessage(id, 'user');
      if (mode === '实时退出') h.emit({ kind: 'exit', data: { reason: 'closed' } });
      if (mode === '驱动替换') h.session.live = { ...h.session.live! };
      if (mode === '卸载控制器') release = h.mains.release(id);
      return h.hooks.now;
    };
    await flush();
    await release;
    expect(start).not.toHaveBeenCalled();
    expect(h.starts).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
  });

  it('重复序号的开轮帧不能重置已见证的助手请求', async () => {
    const h = await setup();
    await h.send();
    h.usage();
    await flush();
    const start = h.events.find(e => e.kind === 'turn.start')!;
    h.host.onEvent({ ...start, seq: h.session.stream.seq });
    await h.finish();
    expect(h.host.advisor(id)).toEqual(point);
  });
});

it('多会话独立登记，按消息、退出和宿主关闭分别释放，不互相撤销', async () => {
  const h = await setup();
  const ids = Array.from({ length: 16 }, (_, i) => 'chat-' + i);
  for (const sid of ids) {
    const main = await h.mains.open({ sessionId: sid, type: h.f.type, cwd: process.env.COSYEE_HOME! });
    h.host.onMessage(sid, 'user');
    await main.send(message('user'));
    h.usage({ turnId: h.registry.peekLocal(sid)!.current.turn!.turnId });
    await h.finish();
  }
  expect(h.watch.size).toBe(16);
  expect(h.alarms.size).toBe(16);
  for (const sid of ids.slice(0, 8)) h.host.onMessage(sid, 'next');
  for (const sid of ids.slice(8, 12)) await h.registry.peekLocal(sid)!.close();
  await flush();
  expect(h.watch.size).toBe(4);
  expect(h.alarms.size).toBe(4);
  for (const sid of ids.slice(12)) expect(h.host.advisor(sid)).toEqual(point);
  h.host.dispose();
  expect(h.alarms.size).toBe(0);
  expect(h.watch.size).toBe(0);
  expect(h.observe).toHaveBeenCalledTimes(16);
  expect(h.unobserve).toHaveBeenCalledTimes(16);
});

it('拒收后同 ID 来信已不属于检查，新消息必须立即撤掉原证据', async () => {
  const h = await setup();
  await h.reply();
  h.hooks.prompt = () => { throw new Error('拒收'); };
  h.fire();
  await flush();
  expect(h.watch.size).toBe(1);
  expect(h.host.advisor(id)).toEqual(point);
  h.host.onMessage(id, h.prompts[1].messages[0].messageId);
  expect(h.host.advisor(id)).toBeUndefined();
  expect(h.watch.size).toBe(0);
});

it('收尾后用量更新不能把未知 TTL 提升为一小时，设置重排跳过无证据会话', async () => {
  const h = await setup();
  const old = await h.reply({ cacheWrite1h: null });
  h.watch.setIdleCompact({ enabled: true });
  expect(h.options.quiescent).not.toHaveBeenCalled();
  h.usage({ ...old, cacheWrite1h: 5_000 });
  await flush();
  h.watch.setIdleCompact({ enabled: true });
  expect(h.host.advisor(id)).toBeUndefined();
  expect(h.alarms.size).toBe(0);
});

it('缺失助手时间不会因当前时间恰好处于窗口获得发送权限', async () => {
  const h = await setup();
  await h.reply({ at: 0 });
  h.hooks.now = 50 * MIN;
  const start = observeStart(h.session);
  await expect(h.host.send(id, message('no-time'), h.session.live!)).rejects.toThrow('已失效');
  expect(start).not.toHaveBeenCalled();
});
