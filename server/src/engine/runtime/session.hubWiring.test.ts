import { expect, it, onTestFinished, vi } from 'vitest';
import { HubChannelRegistry } from '../../hub/channelRegistry.js';
import type { MainCallBindingDeps } from '../../hub/mainCallBinding.js';
import type { CapabilityToolSpec } from '../contract.js';
import { createAppTools, runnerTools, type AssignmentInput, type AppHubTools } from '../host/appTools.js';
import { mainCalls, type BoundStart, type MainCalls } from '../shared/mainCalls.js';
import { fixture } from './fake-adapter.js';

const sessionId = 'synthetic', accountId = 'a', name = 'hub_expand';
const spec: CapabilityToolSpec = { name, category: 'task', description: '测试', inputSchema: { type: 'object', properties: {} } };
const reply = { content: [{ type: 'text' as const, text: 'ok' }] };
const discovery = { accountConfig: false, skills: false, externalMcp: false };

async function setup(revision = 1, assignment?: Awaited<ReturnType<typeof assignmentFixture>>) {
  const sessionId = assignment?.owner ?? 'synthetic', name = assignment ? 'AgentResult' : 'hub_expand';
  const f = fixture(true, { database: ':memory:', skills: [], mcp: [] }, 'claude');
  const cwd = assignment?.cwd ?? f.cwd;
  const engine = await f.registry.get(f.type);
  const s = f.registry.add(engine, { sessionId, cwd, kind: 'chat', model: 'one',
    account: { machine: engine.machine, type: f.type, accountId } });
  const registry = assignment?.registry ?? new HubChannelRegistry();
  const retired = new AbortController();
  const generations: number[] = [];
  const drivers: Array<{ calls?: MainCalls }> = [];
  const starts: Array<Parameters<NonNullable<BoundStart[typeof mainCalls]>>[0]> = [];
  let bind!: NonNullable<BoundStart[typeof mainCalls]>;
  let alter: 'multi' | 'engine' | undefined;
  let delayed: (() => void) | undefined;
  let deferStart = false;
  const flags = { rejectCommit: false, throwClose: false, revision, failStart: false };
  const execute = vi.fn((_args: unknown, _signal: AbortSignal, _input?: AssignmentInput) => reply);
  const authorize = vi.fn();
  const detach = assignment ? () => {} : registry.attachChannel(source => ({
    definitions: () => flags.rejectCommit && s.live ? [] : [spec],
    authorize(ref) {
      authorize(ref);
      const entry = source.registration(ref);
      if (!entry || source.current()?.turnId !== ref.turnId) return;
      return { authorizedMain: true, operationId: entry.operationId, execute };
    },
  }));
  const execution = runnerTools({ kind: 'owner', registry, retired: retired.signal,
    begin(session, generation, signal) {
      expect(session).toBe(s);
      expect(signal.aborted).toBe(false);
      generations.push(generation);
      const original: MainCallBindingDeps['original'] = { kind: 'owner', generation: Symbol(), taskId: 1, revision,
        role: assignment ? 'architect' : 'analyst', accountId, sessionId, authorizedMain: true, workspaceId: 'test' };
      return { original, current: () => ({ ...original, revision: flags.revision }),
        letterById: id => ({ id, taskId: 1, revision: 1, sessionId, state: 'accepted', text: 'test', to: original.role }) };
    },
  }, () => true);
  const hub = execution.hub!;
  const tools = createAppTools();
  const unregister = tools.register({ engine: 'claude', accountId, hub, onNativeId: vi.fn(),
    init: { sessionId, delegateJobs: assignment?.jobs, cwd, isNew: true, account: { id: accountId, dir: f.cwd },
      config: { model: 'test', effort: 'medium', permissionMode: 'auto' },
      hooks: { onEvent: vi.fn(), onStatus: vi.fn(), onSettings: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn() } },
  }, execution);
  onTestFinished(async () => {
    flags.throwClose = false;
    f.release('hold');
    f.release('second');
    try { await f.dispose(); } finally { unregister(); detach(); }
  });
  s.bindHub({}, execution.owner!, () => true);
  const ref = () => ({ sessionId, accountId, name, toolUseId: 'use', turnId: s.current.turn?.turnId ?? 'before' });
  f.registry.resources.resolve = async request => {
    expect(request.spec.policy.discovery).toEqual(discovery);
    if (assignment) expect(hub.definitions(sessionId).map(t => t.name)).toContain(name);
    else expect(hub.definitions(sessionId)).toEqual([spec]);
    expect(hub.authorize(ref())).toBeUndefined();
    // 用真实宿主注册表解析时，资源请求与 SessionSpec 必须指向同一个引擎。
    expect(request.spec.account.type).toBe('claude');
    return tools.resources.resolve(request);
  };
  const { driver } = await f.registry.placement.driver(s.record.account);
  const start = driver.start;
  const close = vi.fn();
  driver.start = async (launch, emit) => {
    expect(launch.spec.policy.discovery).toEqual(discovery);
    if (assignment) expect(launch.resources.cosyeeTools.map(t => t.name)).toContain(name);
    else expect(launch.resources.cosyeeTools.map(t => t.name)).toEqual([name]);
    expect(launch.resources.skills).toEqual([]);
    expect(launch.resources.mcp).toEqual([]);
    expect(hub.authorize(ref())).toBeUndefined();
    const source: { calls?: MainCalls } = {};
    drivers.push(source);
    const capture = bind = (launch as BoundStart)[mainCalls]!;
    if (flags.failStart) throw Error('start');
    const live = await start(launch, event => {
      if (event.kind !== 'turn.start') return emit(event);
      if (alter === 'multi') event.data.messageIds = [...event.data.messageIds, 'extra'];
      if (alter === 'engine') event.data.startedBy = 'engine';
      const publish = () => {
        starts.push(event.data);
        emit(event);
        source.calls = capture(event.data);
      };
      if (deferStart) delayed = publish;
      else publish();
    });
    return { ...live, async close(options) {
      close();
      if (flags.throwClose) throw Error('close');
      await live.close(options);
    } };
  };
  async function send(messageId: string, mode?: typeof alter) {
    alter = mode;
    f.script([{ kind: 'gate', id: messageId === 'B' ? 'second' : 'hold' }]);
    await s.send({ messageId, content: [{ type: 'text', text: 'test' }] });
    if (!mode) expect(s.current.turn?.messageIds).toEqual([messageId]);
  }
  const block = { type: 'tool_use', id: 'use', name: 'mcp__cosyee__' + name };
  function observe(calls: MainCalls, parent: string | null = null) {
    calls.observe({ type: 'stream_event', ...(parent !== 'missing' && { parent_tool_use_id: parent }),
      event: { type: 'content_block_start', content_block: block } });
  }
  async function call<T>(invoke: () => Promise<T>, driver = drivers.at(-1)!, parent: string | null = null) {
    if (driver.calls) observe(driver.calls, parent);
    return run(invoke, driver.calls);
  }
  async function run<T>(invoke: () => Promise<T>, calls = drivers.at(-1)!.calls) {
    return calls?.run({ server_name: 'cosyee', tool_use_id: 'use', message: { id: 1, method: 'tools/call', params: { name } } },
      new AbortController().signal, invoke);
  }
  const dispatch = () => tools.callTool({ ...ref(), args: assignment ? { result_id: assignment.result } : {}, subagent: false });
  return { defer: () => { deferStart = true; }, publish: () => delayed!(), f, s, hub, flags, generations, drivers, retired, execute, authorize, send, ref, call, dispatch, close, starts, observe, run, block, bind: (i: number) => bind(starts[i]) };
}

it('解析前关闭发现，提交前不授权；只有开轮后的真实主调用可经 SDK 工具分发', async () => {
  const h = await setup();
  await h.s.start();
  expect(h.authorize).not.toHaveBeenCalled();
  expect(await h.call(h.dispatch)).toBeUndefined();
  await h.send('first');
  expect(await h.call(h.dispatch)).toEqual(reply);
  h.f.release('hold');
  await vi.waitFor(() => expect(h.s.current.turn).toBeFalsy());
  expect(await h.call(h.dispatch)).toBeUndefined();
  expect(h.execute).toHaveBeenCalledOnce();
});

it.each(['rejectCommit', 'failStart'] as const)('%s 不残留 live、清单或调用，允许同一 Session 再启动', async key => {
  const h = await setup();
  h.flags[key] = true;
  await expect(h.s.start()).rejects.toBeDefined();
  expect(h.s.live).toBeUndefined();
  expect(h.hub.definitions(sessionId)).toEqual([]);
  expect(h.close).toHaveBeenCalledTimes(key === 'rejectCommit' ? 1 : 0);
  h.flags[key] = false;
  await h.s.start();
  expect(h.generations[1]).toBeGreaterThan(h.generations[0]);
});

it('同 Session 再启动只接受新代，旧 driver 和旧 grant 均不能复用稳定 facade', async () => {
  const h = await setup();
  await h.send('first');
  const grant = await h.call(async () => h.hub.authorize(h.ref()));
  expect(grant).toBeDefined();
  await h.s.stop();
  await h.send('second');
  expect(h.generations[1]).toBeGreaterThan(h.generations[0]);
  expect(await h.call(h.dispatch, h.drivers[0])).toBeUndefined();
  expect(await grant!.execute({}, new AbortController().signal)).toMatchObject({ isError: true });
  expect(await h.call(h.dispatch)).toEqual(reply);
  expect(h.execute).toHaveBeenCalledOnce();
});

it('业务提交 N+1 后旧实例不可再执行，也不能通过再次读取 N 复活', async () => {
  const h = await setup();
  await h.send('first');
  h.execute.mockImplementationOnce(() => { h.flags.revision++; return reply; });
  expect(await h.call(h.dispatch)).toEqual(reply);
  h.flags.revision = 1;
  expect(await h.call(h.dispatch)).toBeUndefined();
  expect(h.hub.definitions(sessionId)).toEqual([]);
  expect(h.execute).toHaveBeenCalledOnce();
});

it.each(['throw', 'delay', 'retire'] as const)('%s 在关闭完成前同步撤销在途 grant', async mode => {
  const h = await setup();
  await h.send('first');
  await h.call(async () => {
    const grant: ReturnType<AppHubTools['authorize']> = h.hub.authorize(h.ref());
    expect(grant).toBeDefined();
    h.flags.throwClose = mode === 'throw';
    const held = mode === 'delay' ? h.f.holdClose(sessionId) : undefined;
    if (mode === 'retire') h.retired.abort();
    const stop = mode === 'retire' ? undefined : h.s.stop();
    try {
      expect(h.hub.definitions(sessionId)).toEqual([]);
      expect(await grant!.execute({}, new AbortController().signal)).toMatchObject({ isError: true });
    } finally {
      held?.release();
      if (mode === 'throw') await expect(stop).rejects.toThrow('close');
      else await stop;
    }
  });
  expect(h.execute).not.toHaveBeenCalled();
});

it('缺少、拒绝、已失效的身份不能登记普通工具', () => {
  expect(() => runnerTools(undefined, () => true)).toThrow();
  expect(() => runnerTools({ kind: 'denied' }, () => true)).toThrow();
  expect(() => runnerTools({ kind: 'ordinary', current: () => false }, () => true)).toThrow();
});

it.each(['child-id', 'missing'])('parent_tool_use_id 为 %s 不构成主调用', async parent => {
  const h = await setup();
  await h.send('first');
  expect(h.drivers[0].calls).toBeDefined();
  const invoke = vi.fn(h.dispatch);
  expect(await h.call(invoke, h.drivers[0], parent)).toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
});

it.each(['multi', 'engine'] as const)('%s 开轮不签发调用入口', async mode => {
  const h = await setup();
  await h.send('first', mode);
  expect(h.starts).toHaveLength(1);
  expect(h.bind(0)).toBeUndefined();
  expect(h.drivers[0].calls).toBeUndefined();
});

it('中断同步撤权，不等驱动回执或 turn.end', async () => {
  const h = await setup();
  await h.send('first');
  const calls = h.drivers[0].calls!;
  h.observe(calls);
  const invoke = vi.fn(h.dispatch);
  const interrupt = vi.spyOn(h.s.live!, 'interrupt').mockResolvedValue(undefined);
  const grant = await h.run(async () => h.hub.authorize(h.ref()));
  expect(grant).toBeDefined();
  const accepted = h.s.interrupt();
  expect(await grant!.execute({}, new AbortController().signal)).toMatchObject({ isError: true });
  expect(await h.run(invoke)).toBeUndefined();
  expect(await accepted).toBe(true);
  expect(interrupt).toHaveBeenCalledOnce();
  expect(h.s.current.turn).toBeTruthy();
  expect(await h.call(invoke)).toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
  interrupt.mockRestore();
});

it('同一 driver 第二轮不接受旧原件、迟到流块或完整消息', async () => {
  const h = await setup();
  await h.send('A');
  const a = h.drivers[0].calls!;
  h.f.release('hold');
  await vi.waitFor(() => expect(h.s.current.turn).toBeFalsy());
  await h.send('B');
  expect(h.drivers).toHaveLength(1);
  expect(h.bind(0)).toBeUndefined();
  expect(h.drivers[0].calls).not.toBe(a);
  h.observe(a);
  a.observe({ type: 'assistant', parent_tool_use_id: null, message: { content: [h.block] } });
  const invoke = vi.fn(h.dispatch);
  expect(await h.run(invoke, a)).toBeUndefined();
  expect(await h.run(invoke)).toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
  expect(await h.call(h.dispatch)).toEqual(reply);
});

it('新版本实例可处理上个版本已受理的原信', async () => {
  const h = await setup(2);
  await h.send('accepted-at-1');
  expect(await h.call(h.dispatch)).toEqual(reply);
  expect(h.execute).toHaveBeenCalledOnce();
});

it('未开轮时中断：迟到回执仍可结算交付，但不给调用入口', async () => {
  const h = await setup();
  h.defer();
  h.f.script([{ kind: 'gate', id: 'hold' }]);
  await h.s.send({ messageId: 'late', content: [{ type: 'text', text: 'late' }] });
  expect(h.starts).toHaveLength(0);
  const { store } = h.s;
  const reserved = store.receipts.blocked(sessionId);
  expect(reserved).toMatchObject([{ item: { messageId: 'late' } }]);
  expect(store.receipts.stateOf(sessionId, 'late')).toEqual({ state: 'reserved' });
  const stop = h.s.interrupt();
  h.publish();
  expect(h.starts).toHaveLength(1);
  expect(h.drivers[0].calls).toBeUndefined();
  expect(h.bind(0)).toBeUndefined();
  expect(await stop).toBe(true);
  expect(h.starts[0].turnId).toBe(reserved[0].attempt);
  expect(store.receipts.stateOf(sessionId, 'late')).toEqual({ state: 'confirmed' });
  expect(store.receipts.settledBy(sessionId, 'late', reserved[0].attempt)).toBe(true);
  expect(store.seen(sessionId, 'late')).toBe(true);
  expect(store.receipts.blocked(sessionId)).toEqual([]);
  expect(store.pending(sessionId)).toEqual([]);
  await h.s.registry.mailbox.wakeHead(sessionId);
  expect(await h.s.send({ messageId: 'late', content: [{ type: 'text', text: 'late' }] })).toEqual({ state: 'duplicate' });
  expect(h.f.requests).toHaveLength(1);
});

it.each(['prepareDelivery', 'enginePort'] as const)('%s 紧急投递在 interrupt 等待期间已同步撤权', async route => {
  const h = await setup();
  await h.send('first');
  const calls = h.drivers[0].calls!;
  h.observe(calls);
  const invoke = vi.fn(h.dispatch);
  const live = h.s.live!;
  const interrupt = live.interrupt.bind(live);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const spy = vi.spyOn(live, 'interrupt').mockImplementation(async () => { await held; await interrupt(); });
  const item: Parameters<typeof h.s.prepareDelivery>[0] = { messageId: 'urgent', at: 1, mode: 'queue',
    content: [{ type: 'text', text: 'urgent' }] };
  const pending = route === 'prepareDelivery' ? h.s.prepareDelivery(item, true) : h.s['enginePort']().prepare(item, true);
  try {
    await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce());
    expect(h.s.current.turn).toBeTruthy();
    expect(await h.run(invoke, calls)).toBeUndefined();
    expect(h.bind(0)).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  } finally { release(); await pending; spy.mockRestore(); }
});


async function assignmentFixture() {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { HubStore } = await import('../../hub/store.js');
  const { assembleRuntimeHub } = await import('../../hub/assembly.js');
  const { DelegateJobs } = await import('../../delegate/jobs.js');
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-assignment-flow-'));
  const databasePath = join(dir, 'hub.sqlite');
  const store = new HubStore(databasePath);
  const task = store.create({ id: 'create', fingerprint: 'create', actor: { role: 'user' }, at: 1 }, 'test', '修复');
  const owner = task.owners.architect;
  store.commit({ id: 'build', fingerprint: 'build', actor: { role: 'user' }, at: 2 }, 1, { type: 'fixture' },
    { task: { ...task, phase: 'build', revision: 2, requirement: 1, baseline: { goal: '修复', criteria: ['验证'],
      scope: ['模块'], rationale: '不改接口', simpleFix: true, singleModule: true, unchangedContract: true } }, notices: [] });
  store.close();
  const registry = new HubChannelRegistry();
  const conversationId = 'dlg_' + 'a'.repeat(24), result = 'res_' + 'a'.repeat(32);
  const readResult = vi.fn(async () => '受控正文');
  const jobs = new DelegateJobs({ controlled: true, sessionId: owner, results: { readResult }, persist: {
    load: () => ({ jobs: [{ conversationId, taskId: 'task_' + 'a'.repeat(32), toolUseId: 'seed', description: '测试', agent: 'research',
      state: 'done', background: true, startedAt: 1, endedAt: 2 }], pendingNotifications: [] }), save: async () => {},
  } });
  const { normalizeDir } = await import('../../paths.js');
  // Windows 的 TEMP 可以是 F:/...；登记、运行会话和工具上下文必须共用同一个规范目录。
  const workspace = { id: 'test', path: normalizeDir(join(dir, 'root')), identity: Symbol() };
  const tree = { identity: Symbol(), path: normalizeDir(join(dir, 'tree')), workspaceId: 'test', workspace: workspace.identity, taskId: 1 };
  const binding = { taskId: 1, ownerId: owner, revision: 2, tree: tree.identity };
  const proof = { ...binding, runner: 'owner' as const, sessionId: owner };
  const scope = Symbol(), resource = { handle: Symbol(), effect: 'read' as const }, resources = new Set([resource]);
  let kind: 'delegate' | 'resume' = 'delegate';
  const entry = assembleRuntimeHub({ databasePath, attachChannel: bind => registry.attachChannel(bind), report: vi.fn(),
    gate: { authorize: () => undefined }, runs: { current: () => undefined, consume: async () => undefined },
    proposals: { target: () => undefined, consume: async () => undefined },
    front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
    authority: { grants: () => [workspace], registered: () => tree, isolatedFrom: () => true,
      inspect: path => path === tree.path ? tree : path === workspace.path ? workspace : undefined },
    assignments: { permits: () => true, inspect: () => 'unknown', submit: async () => {},
      invocation: () => ({ enforced: true, key: Symbol(), resources: new Map([['r', resource]]) }),
      execution: { original: () => ({ ...proof, scope, request: { kind, childId: conversationId } }),
        current: () => ({ ...proof, allowed: true, readOnly: false }),
        grant: () => ({ ...binding, kind: 'isolated', workspaceId: 'test', resources }),
        child: () => ({ ...binding, scope, childId: conversationId, readOnly: true, resources }),
        resource: () => resource, perform: vi.fn() } },
  }, { assignmentJobs: id => id === owner ? jobs : undefined,
    local: { list: () => ({ current: workspace.path, list: [{ name: 'test', path: workspace.path }] }) },
    owners: () => ({ async ensureOwner() {}, async inspectLetter() { return 'unknown'; }, async deliverLetter() { return 'unknown'; } }),
  });
  onTestFinished(async () => { await entry.close(); jobs.forget(); rmSync(dir, { recursive: true, force: true }); });
  return { registry, owner, jobs, result, readResult, cwd: tree.path, seed() {
    expect(jobs.assignment!.check({ step: 'bind', conversationId, cwd: tree.path, readOnly: true }, 'seed')).toBe(true);
    kind = 'resume';
    jobs.assignment!.result(conversationId, result);
  } };
}

it('真实主回合经 hubAttempt、租约、装配和角色通道将原任务表送至委派结果读取点', async () => {
  const assignment = await assignmentFixture();
  const h = await setup(2, assignment);
  await h.s.start();
  assignment.seed();
  await h.send('first');
  const calls = vi.spyOn(assignment.jobs, 'callTool');
  const response = await h.call(h.dispatch);
  expect(calls).toHaveBeenCalledOnce();
  expect(response).toMatchObject({ content: [{ type: 'text' }] });
  expect(JSON.parse((response!.content[0] as { text: string }).text)).toEqual({
    result_id: assignment.result, body: '受控正文', offset: null, eof: true,
  });
  expect(assignment.readResult).toHaveBeenCalledWith(assignment.result);
  h.retired.abort();
  expect(await h.call(h.dispatch)).toBeUndefined();
  expect(assignment.readResult).toHaveBeenCalledOnce();
});

it('回合、运行租约和注册表三层包装原样传递委派输入', async () => {
  const h = await setup();
  await h.send('assignment');
  const signal = new AbortController().signal;
  const input: AssignmentInput = { jobs: {} as AssignmentInput['jobs'], ctx: {} as AssignmentInput['ctx'] };
  const args = { instruction: 'test' };
  const result = await h.call(async () => h.hub.authorize(h.ref())?.execute(args, signal, input));
  expect(result).toEqual(reply);
  expect(h.execute).toHaveBeenCalledOnce();
  const [actualArgs, actualSignal, actualInput] = h.execute.mock.calls[0];
  expect(actualArgs).toBe(args);
  expect(actualSignal).toBe(signal);
  expect(actualInput).toBe(input);
});

it('非持久 sendNow 在驱动中断挂起时已同步结束当前授权', async () => {
  const f = fixture(true, { database: ':memory:', skills: [], mcp: [] });
  const engine = await f.registry.get(f.type);
  const s = f.registry.add(engine, { sessionId, cwd: f.cwd, kind: 'chat', model: 'one', ephemeral: true,
    account: { machine: engine.machine, type: f.type, accountId } });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    f.script([{ kind: 'gate', id: 'busy' }]);
    await s.send({ messageId: 'first', content: [{ type: 'text', text: 'first' }] });
    await s.send({ messageId: 'next', content: [{ type: 'text', text: 'next' }] });
    // 正式绑定只允许持久主会话。仅在测试中注入撤权探针，不放宽 bindHub 边界。
    const end = vi.fn();
    s['hub'] = { end } as unknown as NonNullable<typeof s['hub']>;
    const live = s.live!;
    const interrupt = live.interrupt.bind(live);
    const spy = vi.spyOn(live, 'interrupt').mockImplementation(async () => { await held; await interrupt(); });
    const pending = s.sendNow('next');
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce());
      expect(s.current.turn?.messageIds).toEqual(['first']);
      expect(end).toHaveBeenCalledOnce();
      expect(end.mock.invocationCallOrder[0]).toBeLessThan(spy.mock.invocationCallOrder[0]);
    } finally { s['hub'] = undefined; release(); await pending; spy.mockRestore(); }
  } finally { f.release('busy'); await f.dispose(); }
});
