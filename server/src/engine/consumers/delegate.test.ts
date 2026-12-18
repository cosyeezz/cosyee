import { afterEach, expect, it, vi } from 'vitest';
import { accountLimiterKey, remoteLimiterKey, WorkspaceLimiter } from '../../delegate/limiter.js';
import { fault } from '../contract.js';
import { createMockFixture } from '../testing/mock-engine.js';
import { DelegateService, type DelegateRoute } from './delegate.js';
import { openSession } from './session.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tick(ms = 10) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor<T>(check: () => T | undefined | false, ms = 1500): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await tick(2);
  }
  throw new Error('等待超时');
}

const text = (s: string) => [{ type: 'text' as const, text: s }];

async function setup(options: ConstructorParameters<typeof DelegateService>[1] = {}) {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  const limiter = options.limiter ?? new WorkspaceLimiter(4);
  const service = new DelegateService(f.registry, { ...options, limiter });
  const route: DelegateRoute = { type: f.type, machine: f.registry.machine };
  return { f, limiter, service, route };
}

it('候选账号按默认、pin、分组/模型/可用性和额度排序', async () => {
  const { f, service, route } = await setup();
  expect((await service.candidates(route)).accounts.map((a) => a.accountId)).toEqual(['first', 'second']);
  expect((await service.candidates({ ...route, defaultAccountId: 'second' })).accounts.map((a) => a.accountId))
    .toEqual(['second', 'first']);
  expect((await service.candidates({ ...route, pinAccount: 'second' })).accounts.map((a) => a.accountId))
    .toEqual(['second', 'first']);
  await expect(service.candidates({ ...route, pinAccount: 'disabled' })).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  await expect(service.candidates({ ...route, group: 'missing' })).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  await expect(service.candidates(route, 'disabled')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  await expect(service.candidates(route, 'missing')).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });

  const f2 = createMockFixture();
  cleanups.push(() => f2.dispose());
  const limited = new DelegateService(f2.registry, {
    limiter: new WorkspaceLimiter(4),
    exhausted: (a) => a.accountId === 'first',
  });
  const choice = await limited.candidates({ type: f2.type });
  expect(choice).toMatchObject({ exhausted: false });
  expect(choice.accounts.map((a) => a.accountId)).toEqual(['second', 'first']);
  await expect(limited.candidates({ type: f2.type }, 'first')).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  const unsupported = new DelegateService(f2.registry, {
    limiter: new WorkspaceLimiter(4), supportsModel: () => false,
  });
  await expect(unsupported.candidates({ type: f2.type, model: 'small' }))
    .rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const engine = await f2.registry.get(f2.type);
  vi.spyOn(engine, 'describe').mockResolvedValueOnce({ ...(await engine.describe()), available: false, reason: '离线' });
  await expect(limited.candidates({ type: f2.type })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  await expect(limited.candidates({ type: 'unknown' })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
});

it('委派新建会话：标题/父会话/系统提示/只读资源与显式账号', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'text', text: '完成' }, { kind: 'end' }]);
  const seen: string[] = [];
  const result = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'second',
    message: { messageId: 'm1', content: text('任务') },
    title: '子任务', parent: { sessionId: 'parent-1', toolUseId: 'tool-1' },
    systemPrompt: '额外提示', readOnly: true,
    onSession: (info) => seen.push(info.account.accountId),
  });
  expect(result).toMatchObject({ outcome: 'ok', text: '完成', info: { account: { accountId: 'second' }, kind: 'delegate' } });
  expect(result.info).toMatchObject({ title: '子任务', parent: { sessionId: 'parent-1', toolUseId: 'tool-1' } });
  expect(seen).toEqual(['second']);
  expect(await f.lastRequest()).toMatchObject({ systemPrompt: '额外提示' });
  expect((await f.lastRequest())?.tools).not.toContain('Edit');
  const session = await f.registry.session(result.info.sessionId);
  expect((session as any).options).toMatchObject({ kind: 'delegate', unattended: true, ephemeral: false });

  await expect(service.run({
    routes: [route], cwd: f.cwd, accountId: 'disabled',
    message: { messageId: 'm2', content: text('x') },
  })).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
});

it('并发槽位：满位时排队并可中止，释放后名额归还', async () => {
  const { f, limiter, service, route } = await setup({ limiter: new WorkspaceLimiter(1) });
  const key = accountLimiterKey(f.type, 'first');
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'end' }]);
  const first = service.run({
    routes: [route], cwd: f.cwd, accountId: 'first', message: { messageId: 'm1', content: text('一') },
  });
  await waitFor(() => limiter.activeCount(key) === 1);
  const ac = new AbortController();
  let queued = 0;
  const second = service.run({
    routes: [route], cwd: f.cwd, accountId: 'first', signal: ac.signal,
    message: { messageId: 'm2', content: text('二') },
    onQueued: (accounts) => { queued = accounts.length; },
  });
  await waitFor(() => limiter.waitingCount(key) === 1);
  expect(queued).toBe(1);
  ac.abort('cancelled');
  await expect(second).rejects.toBe('cancelled');
  expect(limiter.activeCount(key)).toBe(1);
  expect(limiter.waitingCount(key)).toBe(0);
  f.release('g');
  expect((await first).outcome).toBe('ok');
  expect(limiter.activeCount(key)).toBe(0);
});

it('额度用尽自动换号、名额转移并带 retryOf 续跑', async () => {
  const { f, limiter, service, route } = await setup({ limiter: new WorkspaceLimiter(2) });
  const noteQuota = vi.fn();
  const scoped = new DelegateService(f.registry, { limiter, noteQuota });
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED' }]);
  f.script([{ kind: 'text', text: '恢复成功' }, { kind: 'end' }]);
  const onSession: string[] = [];
  const result = await scoped.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm1', content: text('任务') },
    onSession: (info) => onSession.push(info.account.accountId),
  });
  expect(result).toMatchObject({ outcome: 'ok', text: '恢复成功', info: { account: { accountId: 'second' } } });
  expect(onSession).toEqual(['first', 'second']);
  expect(noteQuota).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'first' }), 'small',
    expect.objectContaining({ code: 'QUOTA_EXCEEDED' }));
  expect(noteQuota).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'second' }), 'small', undefined);
  const history = await (await f.registry.session(result.info.sessionId)).history();
  expect(history.entries.some((e: any) => e.meta?.retryOf === 'm1')).toBe(true);
  expect((await f.lastRequest())?.messages.at(-1)?.content[0]).toMatchObject({
    type: 'text', text: expect.stringContaining('额度用尽'),
  });
  expect(limiter.activeCount(accountLimiterKey(f.type, 'first'))).toBe(0);
  expect(limiter.activeCount(accountLimiterKey(f.type, 'second'))).toBe(0);
  // 该账号后续候选会进入 limited 桶
  const next = await scoped.candidates(route);
  expect(next.accounts.map((a) => a.accountId)).toEqual(['second', 'first']);
});

it('显式账号与续接会话不换号，临时错误重试并记录 onRetry', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED' }]);
  const locked = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'first', message: { messageId: 'm1', content: text('锁定') },
  });
  expect(locked).toMatchObject({ outcome: 'error', info: { account: { accountId: 'first' } } });

  f.script([{ kind: 'fail', code: 'RATE_LIMITED', retryAt: Date.now() + 30 }]);
  f.script([{ kind: 'text', text: '重试成功' }, { kind: 'end' }]);
  const waits: number[] = [];
  const retried = await service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm2', content: text('限流') },
    onRetry: (_account, _error, wait) => waits.push(wait),
  });
  expect(retried).toMatchObject({ outcome: 'ok', text: '重试成功' });
  expect(waits).toHaveLength(1);
  expect(waits[0]).toBeGreaterThanOrEqual(0);
  expect(waits[0]).toBeLessThan(200);

  // 续接会话保持原账号，即使本轮额度失败也不换号
  const f2 = createMockFixture();
  cleanups.push(() => f2.dispose());
  const svc2 = new DelegateService(f2.registry, { limiter: new WorkspaceLimiter(4) });
  f2.script([{ kind: 'text', text: '首轮' }, { kind: 'end' }]);
  const first = await svc2.run({
    routes: [{ type: f2.type }], cwd: f2.cwd, message: { messageId: 'a1', content: text('先') },
  });
  f2.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED' }]);
  const resumed = await svc2.run({
    routes: [{ type: f2.type }], cwd: f2.cwd, sessionId: first.info.sessionId,
    message: { messageId: 'a2', content: text('续') },
  });
  expect(resumed.outcome).toBe('error');
  expect(resumed.info.account.accountId).toBe('first');
  await expect(svc2.run({
    routes: [{ type: f2.type }], cwd: f2.cwd + '/other', sessionId: first.info.sessionId,
    message: { messageId: 'a3', content: text('错目录') },
  })).rejects.toMatchObject({ code: 'CONFLICT' });

  // 续接普通聊天会话报 CONFLICT
  const chat = await openSession(f2.registry, { type: f2.type, cwd: f2.cwd, sessionId: 'chat-1' }, 'chat');
  cleanups.push(() => chat.session.close().catch(() => {}));
  await expect(svc2.run({
    routes: [{ type: f2.type }], cwd: f2.cwd, sessionId: chat.info.sessionId,
    message: { messageId: 'a4', content: text('chat') },
  })).rejects.toMatchObject({ code: 'CONFLICT' });
});

it('启动阶段失败可跨路线；显式账号不跨路线回落', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'text', text: '路线二' }, { kind: 'end' }]);
  const result = await service.run({
    routes: [{ ...route, model: 'missing' }, { ...route, model: 'small' }],
    cwd: f.cwd, message: { messageId: 'm1', content: text('任务') },
  });
  expect(result).toMatchObject({ outcome: 'ok', text: '路线二' });
  expect((await f.lastRequest())?.model).toBe('small');

  await expect(service.run({
    routes: [{ ...route, model: 'missing' }, { ...route, model: 'small' }],
    cwd: f.cwd, accountId: 'first',
    message: { messageId: 'm2', content: text('显式') },
  })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
});

it('路线失败集合与运行中不确定错误不重做', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'fail', code: 'TRANSPORT_LOST' }]);
  const lost = await service.run({
    routes: [route], cwd: f.cwd, message: { messageId: 'm1', content: text('丢失') },
  });
  expect(lost).toMatchObject({ outcome: 'error', error: { code: 'TRANSPORT_LOST' } });
  expect(lost.info.account.accountId).toBe('first');

  // 所有路线都在启动前失败时保留最后一个错误
  await expect(service.run({
    routes: [{ ...route, model: 'bad-a' }, { ...route, model: 'bad-b' }],
    cwd: f.cwd, message: { messageId: 'm2', content: text('启动') },
  })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
});

it('额度通配记录跨模型生效，成功只清指定模型记录', async () => {
  const { f, service, route } = await setup();
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: now + 60_000 }]);
    f.script([{ kind: 'text', text: '换号成功' }, { kind: 'end' }]);
    const failed = await service.run({
      routes: [{ ...route, model: 'small' }], cwd: f.cwd,
      message: { messageId: 'm1', content: text('一') },
    });
    expect(failed).toMatchObject({ outcome: 'ok', info: { account: { accountId: 'second' } } });

    // 显式查询其它模型也要看到账号级通配记录
    const crossModel = await service.candidates({ ...route, model: 'large' });
    expect(crossModel.accounts.map((a) => a.accountId)).toEqual(['second', 'first']);
    await expect(service.candidates({ ...route, model: 'large' }, 'first'))
      .rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

    // pin 指向额度耗尽的账号：直接拒绝，不能选它执行
    f.script([{ kind: 'text', text: '不应执行' }, { kind: 'end' }]);
    await expect(service.run({
      routes: [{ ...route, model: 'large', pinAccount: 'first' }], cwd: f.cwd,
      message: { messageId: 'm2', content: text('二') },
    })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect((await service.candidates(route)).accounts.map((a) => a.accountId)).toEqual(['second', 'first']);

    // retryAt 过期后 pin 指定该账号跑另一模型成功：只清该模型记录，不删账号级通配兜底
    now += 60_001;
    f.script([{ kind: 'text', text: '模型成功' }, { kind: 'end' }]);
    const pinned = await service.run({
      routes: [{ ...route, model: 'large', pinAccount: 'first' }], cwd: f.cwd,
      message: { messageId: 'm3', content: text('三') },
    });
    expect(pinned).toMatchObject({ outcome: 'ok', info: { account: { accountId: 'first' } } });
    // 时间拨回原 retryAt 之前：账号级通配记录仍须生效
    now -= 60_001;
    expect((await service.candidates(route)).accounts.map((a) => a.accountId)).toEqual(['second', 'first']);
    expect((await service.candidates({ ...route, model: 'large' })).accounts.map((a) => a.accountId))
      .toEqual(['second', 'first']);
    await expect(service.candidates({ ...route, model: 'large' }, 'first'))
      .rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  } finally {
    clock.mockRestore();
  }
});

it('limited 账号不占用空闲槽位，自动选号排队等待就绪账号', async () => {
  const { f, limiter, service, route } = await setup({ limiter: new WorkspaceLimiter(1) });
  const firstKey = accountLimiterKey(f.type, 'first');
  const secondKey = accountLimiterKey(f.type, 'second');
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const failed = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'first',
    message: { messageId: 'm1', content: text('耗尽') },
  });
  expect(failed).toMatchObject({ outcome: 'error', info: { account: { accountId: 'first' } } });
  expect(limiter.activeCount(firstKey)).toBe(0);

  f.script([{ kind: 'gate', id: 'g' }, { kind: 'end' }]);
  const busy = service.run({
    routes: [route], cwd: f.cwd, accountId: 'second',
    message: { messageId: 'm2', content: text('占满') },
  });
  await waitFor(() => limiter.activeCount(secondKey) === 1);

  f.script([{ kind: 'text', text: '第三个成功' }, { kind: 'end' }]);
  const seen: string[] = [];
  let queued: string[] | undefined;
  const third = service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm3', content: text('第三') },
    onSession: (info) => seen.push(info.account.accountId),
    onQueued: (accounts) => { queued = accounts.map((a) => a.accountId); },
  });
  await waitFor(() => limiter.waitingCount(secondKey) === 1);
  await tick(30);
  expect(limiter.activeCount(firstKey)).toBe(0);
  expect(limiter.waitingCount(firstKey)).toBe(0);
  expect(seen).toEqual([]);
  expect(queued).toEqual(['second']);
  f.release('g');
  expect(await busy).toMatchObject({ outcome: 'ok' });
  expect(await third).toMatchObject({ outcome: 'ok', info: { account: { accountId: 'second' } } });
  expect(seen).toEqual(['second']);
  expect(limiter.activeCount(firstKey)).toBe(0);
});

it('显式账号或 pinAccount 指向 limited 账号时报 QUOTA_EXCEEDED 且不执行', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const failed = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'first',
    message: { messageId: 'm1', content: text('耗尽') },
  });
  expect(failed).toMatchObject({ outcome: 'error', info: { account: { accountId: 'first' } } });
  f.script([{ kind: 'text', text: '不应执行' }, { kind: 'end' }]);
  const seen: string[] = [];
  const base = {
    cwd: f.cwd,
    message: { messageId: 'm2', content: text('不应执行') },
    onSession: (info: { account: { accountId: string } }) => seen.push(info.account.accountId),
  };
  await expect(service.run({ ...base, routes: [route], accountId: 'first' }))
    .rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  await expect(service.run({ ...base, routes: [{ ...route, pinAccount: 'first' }] }))
    .rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  await expect(service.candidates({ ...route, pinAccount: 'first' }))
    .rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  expect(seen).toEqual([]);
  expect(await f.lastRequest()).toMatchObject({
    messages: [{ content: [{ type: 'text', text: '耗尽' }] }],
  });
});

it('运行中目标账号已变 limited 时不换号并返回最后执行账号的 QUOTA_EXCEEDED 结果', async () => {
  const { f, service, route } = await setup();
  const seenA: string[] = [];
  f.script([
    { kind: 'gate', id: 'g-a' },
    { kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 },
  ]);
  const a = service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm-a', content: text('先跑') },
    onSession: (info) => seenA.push(info.account.accountId),
  });
  await waitFor(() => seenA.includes('first'));
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const b = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'second',
    message: { messageId: 'm-b', content: text('占额') },
  });
  expect(b).toMatchObject({ outcome: 'error', info: { account: { accountId: 'second' } } });
  f.release('g-a');
  const result = await a;
  expect(result).toMatchObject({
    outcome: 'error', error: { code: 'QUOTA_EXCEEDED' }, info: { account: { accountId: 'first' } },
  });
  expect(seenA).toEqual(['first']);
});

it('启动失败换号复查当前额度，不换到已变 limited 的账号', async () => {
  const { f, service, route } = await setup();
  const engine = await f.registry.get(f.type);
  const originalOpen = engine.open.bind(engine);
  let releaseOpen!: () => void;
  const openGate = new Promise<void>((resolve) => { releaseOpen = resolve; });
  let blocked = false;
  vi.spyOn(engine, 'open').mockImplementation(async (options) => {
    const accountId = (options as { account?: { accountId?: string } }).account?.accountId;
    if (!blocked && accountId === 'first') {
      blocked = true;
      await openGate;
      throw fault('ACCOUNT_UNAVAILABLE', '启动失败');
    }
    return originalOpen(options);
  });
  const seen: string[] = [];
  const a = service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm-a', content: text('启动') },
    onSession: (info) => seen.push(info.account.accountId),
  });
  await waitFor(() => blocked);
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const b = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'second',
    message: { messageId: 'm-b', content: text('占额') },
  });
  expect(b).toMatchObject({ outcome: 'error', info: { account: { accountId: 'second' } } });
  const assertion = expect(a).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  releaseOpen();
  await assertion;
  expect(seen).toEqual([]);
});

it('换号等待目标槽位期间目标变为 limited 时返回最后执行账号的 QUOTA_EXCEEDED 结果', async () => {
  const { f, limiter, service, route } = await setup({ limiter: new WorkspaceLimiter(1) });
  const secondKey = accountLimiterKey(f.type, 'second');
  const seenA: string[] = [];
  const seenB: string[] = [];
  f.script([
    { kind: 'gate', id: 'g-b' },
    { kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 },
  ]);
  const b = service.run({
    routes: [route], cwd: f.cwd, accountId: 'second',
    message: { messageId: 'm-b', content: text('占槽') },
    onSession: (info) => seenB.push(info.account.accountId),
  });
  await waitFor(() => seenB.includes('second') && limiter.activeCount(secondKey) === 1);
  f.script([
    { kind: 'gate', id: 'g-a' },
    { kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 },
  ]);
  const a = service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm-a', content: text('先跑') },
    onSession: (info) => seenA.push(info.account.accountId),
  });
  await waitFor(() => seenA.includes('first'));
  f.release('g-a');
  await waitFor(() => limiter.waitingCount(secondKey) === 1);
  f.release('g-b');
  const result = await a;
  expect(result).toMatchObject({
    outcome: 'error', error: { code: 'QUOTA_EXCEEDED' }, info: { account: { accountId: 'first' } },
  });
  expect(await b).toMatchObject({ outcome: 'error', info: { account: { accountId: 'second' } } });
  expect(seenA).toEqual(['first']);
  expect(seenB).toEqual(['second']);
  expect(limiter.activeCount(secondKey)).toBe(0);
  expect(limiter.waitingCount(secondKey)).toBe(0);
});

it('启动失败遇同路线 limited 账号仍跨路线回退默认路线', async () => {
  const { f, service, route } = await setup({ exhausted: (a) => a.accountId === 'second' });
  const engine = await f.registry.get(f.type);
  const originalOpen = engine.open.bind(engine);
  let openCalls = 0;
  vi.spyOn(engine, 'open').mockImplementation(async (options) => {
    openCalls++;
    if (openCalls === 1) throw fault('ACCOUNT_UNAVAILABLE', '启动失败');
    return originalOpen(options);
  });
  f.script([{ kind: 'text', text: '默认路线成功' }, { kind: 'end' }]);
  const seen: { account: string; model: string }[] = [];
  const result = await service.run({
    routes: [{ ...route, model: 'small' }],
    defaults: [{ ...route, model: 'large' }],
    cwd: f.cwd,
    message: { messageId: 'm1', content: text('任务') },
    onSession: (info) => seen.push({ account: info.account.accountId, model: info.model }),
  });
  expect(result).toMatchObject({
    outcome: 'ok', text: '默认路线成功',
    info: { account: { accountId: 'first' }, model: 'large' },
  });
  expect(openCalls).toBe(2);
  expect(seen).toEqual([{ account: 'first', model: 'large' }]);
  expect((await f.lastRequest())?.model).toBe('large');
});

it('启动失败换号跳过 limited 与已尝试账号，继续同路线下一个 ready', async () => {
  const { f, service, route } = await setup({ exhausted: (a) => a.accountId === 'second' });
  const engine = await f.registry.get(f.type);
  const third = { machine: f.registry.machine, type: f.type, accountId: 'third' };
  const baseAccounts = await engine.accounts();
  vi.spyOn(engine, 'accounts').mockResolvedValue([
    ...baseAccounts,
    { ref: third, label: 'third', isDefault: false, state: 'ready' },
  ]);
  const mockEngine = engine as unknown as { resolve(ref?: { accountId?: string }): unknown };
  const baseResolve = mockEngine.resolve.bind(mockEngine);
  vi.spyOn(mockEngine, 'resolve').mockImplementation((ref) =>
    ref?.accountId === 'third' ? { ...third } : baseResolve(ref));
  const originalOpen = engine.open.bind(engine);
  const openAccounts: string[] = [];
  vi.spyOn(engine, 'open').mockImplementation(async (options) => {
    const accountId = (options as { account?: { accountId?: string } }).account?.accountId ?? '';
    openAccounts.push(accountId);
    if (accountId === 'first') throw fault('ACCOUNT_UNAVAILABLE', '启动失败');
    return originalOpen(options);
  });
  f.script([{ kind: 'text', text: '同路线换号成功' }, { kind: 'end' }]);
  const seen: string[] = [];
  const result = await service.run({
    routes: [{ ...route, model: 'small' }],
    defaults: [{ ...route, model: 'large' }],
    cwd: f.cwd,
    message: { messageId: 'm1', content: text('任务') },
    onSession: (info) => seen.push(info.account.accountId),
  });
  expect(result).toMatchObject({
    outcome: 'ok', text: '同路线换号成功',
    info: { account: { accountId: 'third' }, model: 'small' },
  });
  expect(openAccounts).toEqual(['first', 'third']);
  expect(seen).toEqual(['third']);
  expect((await f.lastRequest())?.model).toBe('small');
});

it('已执行回合失败且另一账号初始 limited 时返回最后执行账号结果', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const mark = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'second',
    message: { messageId: 'm0', content: text('占额') },
  });
  expect(mark).toMatchObject({ outcome: 'error', info: { account: { accountId: 'second' } } });
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const seen: string[] = [];
  const result = await service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm1', content: text('单就绪') },
    onSession: (info) => seen.push(info.account.accountId),
  });
  expect(result).toMatchObject({
    outcome: 'error', error: { code: 'QUOTA_EXCEEDED' }, info: { account: { accountId: 'first' } },
  });
  expect(seen).toEqual(['first']);
});

it('两个账号依次额度失败后返回最后执行账号的 QUOTA_EXCEEDED 结果', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const seen: string[] = [];
  const result = await service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm1', content: text('双就绪') },
    onSession: (info) => seen.push(info.account.accountId),
  });
  expect(result).toMatchObject({
    outcome: 'error', error: { code: 'QUOTA_EXCEEDED' }, info: { account: { accountId: 'second' } },
  });
  expect(seen).toEqual(['first', 'second']);
});

it('已执行回合登录失效且另一账号初始 limited 时保留 AUTH_REQUIRED 结果', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const mark = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'second',
    message: { messageId: 'm0', content: text('占额') },
  });
  expect(mark).toMatchObject({ outcome: 'error', info: { account: { accountId: 'second' } } });
  f.script([{ kind: 'fail', code: 'AUTH_REQUIRED' }]);
  const seen: string[] = [];
  const result = await service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm1', content: text('单就绪登录失效') },
    onSession: (info) => seen.push(info.account.accountId),
  });
  expect(result).toMatchObject({
    outcome: 'error', error: { code: 'AUTH_REQUIRED' }, info: { account: { accountId: 'first' } },
  });
  expect(seen).toEqual(['first']);
});

it('两个账号依次登录失效后保留最后执行账号的 AUTH_REQUIRED 结果', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'fail', code: 'AUTH_REQUIRED' }]);
  f.script([{ kind: 'fail', code: 'AUTH_REQUIRED' }]);
  const seen: string[] = [];
  const result = await service.run({
    routes: [route], cwd: f.cwd,
    message: { messageId: 'm1', content: text('双就绪登录失效') },
    onSession: (info) => seen.push(info.account.accountId),
  });
  expect(result).toMatchObject({
    outcome: 'error', error: { code: 'AUTH_REQUIRED' }, info: { account: { accountId: 'second' } },
  });
  expect(seen).toEqual(['first', 'second']);
});

it('pinAccount 指向 limited 账号时不回退默认路线并报 QUOTA_EXCEEDED', async () => {
  const { f, service, route } = await setup();
  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 60_000 }]);
  const failed = await service.run({
    routes: [route], cwd: f.cwd, accountId: 'first',
    message: { messageId: 'm1', content: text('耗尽') },
  });
  expect(failed).toMatchObject({ outcome: 'error', info: { account: { accountId: 'first' } } });
  f.script([{ kind: 'text', text: '不应执行' }, { kind: 'end' }]);
  const seen: string[] = [];
  await expect(service.run({
    routes: [{ ...route, pinAccount: 'first' }],
    defaults: [route],
    cwd: f.cwd,
    message: { messageId: 'm2', content: text('不应执行') },
    onSession: (info) => seen.push(info.account.accountId),
  })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  expect(seen).toEqual([]);
  expect(await f.lastRequest()).toMatchObject({
    messages: [{ content: [{ type: 'text', text: '耗尽' }] }],
  });
});

it('updateLimit 按本地账号或远端机器 key 更新上限并放行排队者', async () => {
  const { f, limiter, route } = await setup({ limiter: new WorkspaceLimiter(1) });
  const local = { machine: f.registry.machine, type: f.type, accountId: 'first' };
  const remote = { machine: 'other', type: f.type, accountId: 'x' };
  let limit = 1;
  const maxRuns = vi.fn(() => limit);
  const scoped = new DelegateService(f.registry, { limiter, maxRuns });
  const update = vi.spyOn(limiter, 'updateLimit');
  scoped.updateLimit(local);
  expect(update).toHaveBeenCalledWith(accountLimiterKey(f.type, 'first'), 1);
  scoped.updateLimit(remote);
  expect(update).toHaveBeenCalledWith(remoteLimiterKey('other'), 1);
  expect(maxRuns).toHaveBeenCalledWith(local);
  expect(maxRuns).toHaveBeenCalledWith(remote);

  const key = accountLimiterKey(f.type, 'first');
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'end' }]);
  const first = scoped.run({
    routes: [route], cwd: f.cwd, accountId: 'first',
    message: { messageId: 'm1', content: text('一') },
  });
  await waitFor(() => limiter.activeCount(key) === 1);
  f.script([{ kind: 'text', text: '二' }, { kind: 'end' }]);
  const second = scoped.run({
    routes: [route], cwd: f.cwd, accountId: 'first',
    message: { messageId: 'm2', content: text('二') },
  });
  await waitFor(() => limiter.waitingCount(key) === 1);
  limit = 2;
  scoped.updateLimit(local);
  await waitFor(() => limiter.activeCount(key) === 2 && limiter.waitingCount(key) === 0);
  f.release('g');
  expect((await first).outcome).toBe('ok');
  expect((await second).outcome).toBe('ok');
});
