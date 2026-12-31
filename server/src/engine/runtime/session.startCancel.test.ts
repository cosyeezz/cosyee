import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DriverEvent, EngineDriver } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { currentStartSignal } from './startAttempt.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  cleanups.push(async () => { release(); });
  return { wait, release };
}

// 挂起点不放行就检查结果；串行链卡住时直接报断言，不等启动超时。
function observe(work: Promise<unknown>) {
  let result = 'pending';
  void work.then(() => { result = 'ok'; }, () => { result = 'failed'; });
  return () => result;
}

async function until(done: () => boolean) {
  for (let i = 0; i < 256 && !done(); i++) await Promise.resolve();
  expect(done()).toBe(true);
}

const message = (messageId: string) => ({ messageId, content: [{ type: 'text' as const, text: messageId }] });

async function cold() {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const f = fixture(true, { database });
  cleanups.push(() => f.dispose());
  const { registry } = f;
  const account = { type: f.type, machine: registry.machine, accountId: 'a' };
  for (const sessionId of ['s', 'other']) registry.store.save({
    sessionId, kind: 'chat', account, cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1,
  });
  const s = await registry.session('s');
  return { f, s, account, gate: registry.gate, store: registry.store };
}

async function held() {
  const h = await cold();
  // 先等本地站点建好，有限微任务检查不包含工作目录的文件 I/O。
  // 挂起实际适配器而非工具租约包装器，使失败和取消都走生产清理路径。
  const create = vi.spyOn(h.f.adapter, 'createDriver');
  await h.f.registry.placement.driver(h.account);
  const driver: EngineDriver = await create.mock.results[0]!.value;
  const release = vi.spyOn(driver, 'release');
  const dispose = vi.spyOn(driver, 'dispose');
  const hold = barrier();
  const hooks: { entered?(): void; fail?: boolean } = {};
  const sessions: {
    id: string; signal: ReturnType<typeof currentStartSignal>; emit(event: DriverEvent): void; closes: number;
  }[] = [];
  const start = driver.start.bind(driver);
  const heldStart: EngineDriver['start'] = async (spec, emit) => {
    const signal = currentStartSignal();
    const live = await start(spec, emit);
    const item = { id: spec.sessionId, signal, emit, closes: 0 };
    sessions.push(item);
    if (spec.sessionId === 's' && sessions.find(x => x.id === 's') === item) {
      hooks.entered?.();
      await hold.wait;
      if (hooks.fail) throw new Error('未受理');
    }
    return { ...live, async close(options) { item.closes++; await live.close(options); } };
  };
  vi.spyOn(driver, 'start').mockImplementation(heldStart);
  return { ...h, hold, hooks, sessions, release, dispose };
}

it.each(['close', 'shutdown', 'remove'] as const)('%s 覆盖同轮排入串行链、尚未进入 gate 的启动', async stop => {
  const h = await held();
  const warm = observe(h.s.warm());
  const send = observe(h.s.send(message('old')));
  const stopped = observe(h.s[stop]());
  await until(() => stopped() === 'ok' && warm() === 'failed' && send() === 'failed');
  expect(h.sessions).toHaveLength(0);
  expect(h.gate.holders(h.account)).toEqual([]);
  expect(h.f.requests).toEqual([]);
});

it('独占期间取消 gate.enter，放行前等待已拒绝，放行后没有迟到占用', async () => {
  const h = await cold();
  const hold = barrier();
  const exclusive = observe(h.gate.exclusive(h.account, '测试独占', () => hold.wait));
  const enter = vi.spyOn(h.gate, 'enter');
  const create = vi.spyOn(h.f.adapter, 'createDriver');
  const warm = observe(h.s.warm());
  await until(() => enter.mock.calls.length === 1);
  const entered = observe(Promise.resolve(enter.mock.results[0]!.value));
  const closed = observe(h.s.close());
  await until(() => closed() === 'ok' && warm() === 'failed' && entered() === 'failed');
  expect(exclusive()).toBe('pending');
  hold.release();
  await until(() => exclusive() === 'ok');
  expect(h.gate.holders(h.account)).toEqual([]);
  expect(create).not.toHaveBeenCalled();
});

it.each(['close', 'shutdown', 'remove'] as const)('%s 不等 driver.start；迟到成功只关闭本次句柄一次', async stop => {
  const h = await held();
  const send = observe(h.s.send(message('old')));
  await until(() => h.sessions.length === 1);
  const old = h.sessions[0]!;
  const queued = observe(h.s.warm());
  const stopped = observe(h.s[stop]());
  await until(() => stopped() === 'ok' && send() === 'failed' && queued() === 'failed');
  expect(h.sessions).toHaveLength(1);
  expect(old.signal?.aborted).toBe(true);
  expect(h.gate.holders(h.account)).toEqual([]);
  h.hold.release();
  await until(() => old.closes === 1);
  expect(h.gate.holders(h.account)).toEqual([]);
  expect(h.f.requests).toEqual([]);
  expect(h.release).not.toHaveBeenCalled();
  expect(h.dispose).not.toHaveBeenCalled();
});

it('账号排空先撤销挂起启动并归还占用，不必等迟到句柄', async () => {
  const h = await held();
  const warm = observe(h.s.warm());
  await until(() => h.sessions.length === 1);
  const old = h.sessions[0]!;
  const drain = h.gate.exclusive(h.account, '测试排空', async () => {});
  const drained = observe(drain);
  // 站点释放还要异步删除工作目录，只在此处检查进入释放前的排空边界。
  await until(() => warm() === 'failed' && h.gate.holders(h.account).length === 0
    && (h.release.mock.calls.length > 0 || drained() === 'ok'));
  expect(old.signal?.aborted).toBe(true);
  h.hold.release();
  await drain;
  await until(() => old.closes === 1);
});

it('启动内重入并重复 close，迟到帧不影响新代及同账号另一会话', async () => {
  const h = await held();
  const other = await h.f.registry.session('other');
  await other.warm();
  const peer = h.sessions[0]!;
  let reentered = () => 'pending';
  h.hooks.entered = () => { reentered = observe(h.s.close()); };
  const warm = observe(h.s.warm());
  await until(() => h.sessions.length === 2);
  const old = h.sessions[1]!;
  const repeated = observe(h.s.close());
  await until(() => reentered() === 'ok' && repeated() === 'ok' && warm() === 'failed');
  const fresh = observe(h.s.warm());
  await until(() => fresh() === 'ok');
  const current = h.sessions[2]!;
  old.emit({ kind: 'request', data: { kind: 'question', requestId: 'old', at: 1, questions: [] } });
  h.hold.release();
  await until(() => old.closes === 1);
  old.emit({ kind: 'exit', data: { reason: 'crashed' } });
  expect(h.s.state().requests).toEqual([]);
  expect(h.gate.holders(h.account).map(x => x.sessionId).sort()).toEqual(['other', 's']);
  await other.send(message('peer'));
  await h.s.send(message('new'));
  expect(h.f.requests.map(r => r.messages[0]?.messageId)).toEqual(['peer', 'new']);
  expect(h.sessions).toHaveLength(3);
  expect([peer.closes, old.closes, current.closes]).toEqual([0, 1, 0]);
  expect(h.release).not.toHaveBeenCalled();
  expect(h.dispose).not.toHaveBeenCalled();
});

it('live 已提交后 close 等真实关闭，不再取消启动信号', async () => {
  const h = await held();
  h.hold.release();
  await h.s.warm();
  const live = h.sessions[0]!;
  const closing = h.f.holdClose('s');
  try {
    const closed = observe(h.s.close());
    await until(() => live.closes === 1);
    expect(closed()).toBe('pending');
    expect(live.signal?.aborted).toBe(false);
    closing.release();
    await until(() => closed() === 'ok');
    expect(live.closes).toBe(1);
    expect(live.signal?.aborted).toBe(false);
  } finally { closing.release(); }
});

it.each([false, true])('启动失败未受理的发送不落队、不重投（先取消：%s）', async cancel => {
  const h = await held();
  h.hooks.fail = true;
  const send = observe(h.s.send(message('old')));
  await until(() => h.sessions.length === 1);
  if (cancel) {
    const closed = observe(h.s.close());
    await until(() => closed() === 'ok' && send() === 'failed');
  }
  h.hold.release();
  await until(() => send() === 'failed');
  expect(h.store.pending('s')).toEqual([]);
  expect(h.s.state().queue).toEqual([]);
  const fresh = observe(h.s.warm());
  await until(() => fresh() === 'ok');
  h.f.script([{ kind: 'gate', id: 'new' }]);
  await h.s.send(message('new'));
  const queued = await Promise.all([h.s.send(message('q1')), h.s.send(message('q2'))]);
  expect(queued.map(result => result.state)).toEqual(['queued', 'queued']);
  expect(h.s.state().queue.map(m => m.messageId)).toEqual(['q1', 'q2']);
  expect(h.store.pending('s').map(m => m.messageId)).toEqual(['q1', 'q2']);
  expect(h.f.requests.map(r => r.messages.map(m => m.messageId))).toEqual([['new']]);
  h.f.release('new');
  await until(() => h.f.requests.length === 3 && !h.s.state().turn);
  expect(h.f.requests.map(r => r.messages.map(m => m.messageId))).toEqual([['new'], ['q1'], ['q2']]);
  expect(h.s.state().queue).toEqual([]);
  expect(h.store.pending('s')).toEqual([]);
});
