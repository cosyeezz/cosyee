import { testSessionStore } from './engine/testing/testDual.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DelegateJobInfo, ServerMsg } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { createEntries } from './session/coordinator/entries.js';
import type { DelegateJobs } from './delegate/jobs.js';
import { DelegateRecorder } from './delegate/recordFixture.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';

const stores = new TestStores();
const makeDots = () => {
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{}');
  return new DotState(stores.track(new StateStore(file, { groupsFile: null })));
};

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dm-')); });
afterEach(async () => {
  await stores.close();
  await DelegateRecorder.closeAll();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

const SID = '11111111-1111-4111-8111-111111111111';

const jobInfo = (state: DelegateJobInfo['state']): DelegateJobInfo => ({
  toolUseId: 'toolu_1',
  conversationId: 'conv-12345678',
  description: 'task',
  background: true,
  state,
  startedAt: 1,
  pending: 0,
  tail: '',
});

describe('Manager 的委派任务表', () => {
  it('探测进程与对话进程用同一张会话任务表：打开会话后马上发消息，探测进程会转正', () => {
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots: makeDots() } as never) as any;
    const make = (probe: boolean) => m.createRunner(SID, dir, false, { model: 'sonnet', effort: 'medium' }, probe).init.delegateJobs as DelegateJobs;
    const probe = make(true);
    expect(probe).toBeDefined();
    expect(make(false)).toBe(probe);
  });

  it('过程事件既写盘也广播', async () => {
    const rec = new DelegateRecorder(dir);
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots: makeDots(), delegateRecord: rec } as never) as any;
    const sent: any[] = [];
    m.emit = (_id: string, msg: unknown) => sent.push(msg);
    m.jobsFor(SID).o.onEvents([{ type: 'user', parent_tool_use_id: 'toolu_1', message: { content: 'x' } }]);
    expect(await rec.read(SID, 'toolu_1')).toHaveLength(1);
    expect(sent.map((x) => x.t)).toEqual(['event']);
  });

  it('后台委派运行中保持绿点，全部结束后通知侧栏并按订阅状态置 unread / null', () => {
    const dots = makeDots();
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots } as never) as any;
    const broadcast: ServerMsg[] = [];
    m.addClient({ send: (msg: ServerMsg) => broadcast.push(msg) });
    m.cwdOf.set(SID, dir);

    const onChange = m.jobsFor(SID).o.onChange as (jobs: DelegateJobInfo[]) => void;

    // 主进程已 idle，后台委派开始运行 → 绿点并通知侧栏
    onChange([jobInfo('running')]);
    expect(dots.dot(SID)).toBe('running');
    m.changes.flush();
    expect(broadcast.filter((x) => x.t === 'sessions.changed')).toHaveLength(1);

    // 委派全部结束且无订阅者 → 变为 unread 蓝点并通知侧栏
    onChange([jobInfo('done')]);
    expect(dots.dot(SID)).toBe('unread');
    m.changes.flush();
    expect(broadcast.filter((x) => x.t === 'sessions.changed')).toHaveLength(2);

    // 查看清除蓝点；有订阅者时委派结束后变为 null
    dots.viewed(SID);
    const sub = { send: () => {} };
    m.subs.set(SID, new Set([sub]));
    onChange([jobInfo('running')]);
    expect(dots.dot(SID)).toBe('running');
    onChange([jobInfo('done')]);
    expect(dots.dot(SID)).toBeNull();
  });

  it('切换账号（resetAll）不停掉后台委派，完成后照常通知', async () => {
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots: makeDots() } as never) as any;
    m.cwdOf.set(SID, dir);
    const notified: any[] = [];
    m.notifyDelegate = (_id: string, n: unknown) => notified.push(n);
    let finish!: (r: any) => void;
    let aborted = false;
    const backend = {
      id: 'fake', label: 'fake', available: () => true, models: async () => ({ models: [] }),
      run: (o: any) => new Promise((resolve, reject) => {
        finish = resolve;
        o.signal.addEventListener('abort', () => { aborted = true; reject(new Error('已取消')); });
      }),
    };
    const jobs = m.jobsFor(SID) as DelegateJobs;
    const ctx = { cwd: dir, backend, agents: { configDir: dir, cwd: dir, disabled: [] } };
    const r = await jobs.callTool('AgentStart', { type: 'general-purpose', description: 'd', prompt: 'p' }, ctx as never, 'toolu_bg', new AbortController().signal);
    expect(JSON.parse(r.content[0].text)).toMatchObject({ status: 'accepted', session_id: expect.stringMatching(/^dlg_/), task_id: expect.any(String) });
    // 首条 prompt 前要跑 git 收集上下文：等后端真正收到调用
    for (let i = 0; i < 200 && !finish; i++) await new Promise((res) => setTimeout(res, 10));
    expect(finish).toBeTypeOf('function');

    await m.resetAll(100);
    expect(aborted).toBe(false);
    expect(jobs.list()[0]!.state).toBe('running');

    finish({ stopReason: 'end_turn', response: 'ok', sessionId: 's1', toolCalls: 0 });
    await new Promise((res) => setTimeout(res, 20));
    expect(notified).toHaveLength(1);
    expect(notified[0].status).toBe('done');
  });

  it('进程退出清掉 Claude 后台任务但不影响仍在运行的 delegate 绿点', () => {
    const dots = makeDots();
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots } as never) as any;
    const broadcast: ServerMsg[] = [];
    m.addClient({ send: (msg: ServerMsg) => broadcast.push(msg) });
    m.cwdOf.set(SID, dir);

    const runner = m.createRunner(SID, dir, false, { model: 'sonnet', effort: 'medium' }, false);
    m.runners.set(SID, runner);
    // 模拟 Claude 后台子代理 + delegate 同时在跑
    runner.hooks.onBackgroundTasks(1);
    (m.jobsFor(SID).o.onChange as (jobs: DelegateJobInfo[]) => void)([jobInfo('running')]);
    expect(dots.dot(SID)).toBe('running');

    // 进程退出：Claude 后台任务清零，delegate 仍在跑 → 仍为 running
    runner.hooks.onExit();
    expect(dots.dot(SID)).toBe('running');

    // delegate 结束后不再残留绿点
    (m.jobsFor(SID).o.onChange as (jobs: DelegateJobInfo[]) => void)([jobInfo('done')]);
    expect(dots.dot(SID)).toBe('unread');
  });

  it('notifyDelegate：信箱拒收时保留 pending 并落盘，下次用户 send 时补发成功才移出', async () => {
    const rec = new DelegateRecorder(dir);
    const dots = makeDots();
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots, delegateRecord: rec } as never) as any;
    m.cwdOf.set(SID, dir);

    let failInject = true;
    const injected: string[] = [];
    const fakeRunner = {
      sessionId: SID,
      cwd: dir,
      alive: true,
      status: 'idle',
      accountId: 'default',
      engine: 'claude',
      promptItems: () => [],
      send: () => {},
      inject: () => { throw new Error('完成通知不能走进度插话'); },
      shutdown: () => {},
    };
    m.runners.set(SID, fakeRunner);
    const accept = m.dual.local.mailbox.accept.bind(m.dual.local.mailbox);
    m.dual.local.mailbox.accept = async (input: { text: string; source?: string }) => {
      if (input.source === 'system') {
        if (failInject) throw new Error('未受理');
        injected.push(input.text);
      }
      return accept(input);
    };

    const jobs = m.jobsFor(SID) as DelegateJobs;
    const n = {
      conversationId: `dlg_${'a'.repeat(24)}`,
      toolUseId: 'toolu_1',
      status: 'done' as const,
      description: 'task',
      taskId: `task_${'a'.repeat(32)}`,
      resultId: `res_${'a'.repeat(32)}`,
      result: 'done',
    };
    // 补投需要按原归属从持久化存储读取正文。
    n.resultId = jobs['persistence'].storeResult(n.result, n.conversationId);
    jobs['notifications'].enqueue(n, false);
    await jobs.flushPersist(true);
    await m.notifyDelegate(SID, n);
    expect(injected).toEqual([]);
    expect(jobs.pendingNotifications()).toHaveLength(1);

    // 下次用户 send：信箱受理成功，通知被补发并移出 pending
    failInject = false;
    Object.assign(fakeRunner, { config: { model: 'sonnet', effort: 'low' }, configureLive: () => undefined });
    const receipt = await m.coordinator.run({ type: 'configure', sessionId: SID, config: { model: 'sonnet', effort: 'medium' } }, { by: 'user' });
    expect(receipt.configured.fields).toMatchObject({ model: { ok: true }, effort: { ok: true } });
    await m.send({ send: () => {} }, { t: 'send', id: '00000000-0000-4000-8000-000000000001', sessionId: SID, cwd: dir, text: 'hi', isNew: false });
    await expect.poll(() => injected.length).toBe(1);
    expect(injected[0]).toContain(n.resultId);
    expect(jobs.pendingNotifications()).toHaveLength(0);
    await jobs.flushPersist();
    expect(rec.readJobs(SID)?.pendingNotifications).toEqual([]);
  });

  it('notifyDelegate：引擎受理后才确认；等待期间不重复投同一条，拒绝时保留，会话删除后不再写任务表', async () => {
    const rec = new DelegateRecorder(dir);
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots: makeDots(), delegateRecord: rec } as never) as any;
    m.cwdOf.set(SID, dir);
    const calls: { id?: string; resolve(): void; reject(e: Error): void }[] = [];
    m.runners.set(SID, { sessionId: SID, cwd: dir, alive: true, accountId: null, promptItems: () => [] });
    m.dual.local.mailbox.accept = async ({ messageId }: { messageId: string }) => {
      await new Promise<void>((resolve, reject) => calls.push({ id: messageId, resolve, reject }));
      return { messageId, duplicate: false };
    };
    const jobs = m.jobsFor(SID) as DelegateJobs;
    const add = (c: string) => {
      const n = { conversationId: `dlg_${c.repeat(24)}`, toolUseId: `toolu_${c}`, status: 'done' as const, description: 'task', taskId: `task_${c.repeat(32)}`, resultId: `res_${c.repeat(32)}`, result: 'ok' };
      jobs['notifications'].enqueue(n, false);
      return n;
    };

    const a = add('a');
    const first = m.notifyDelegate(SID, a);
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]!.id).toBe(a.resultId);
    await m.notifyDelegate(SID, a);
    expect(calls).toHaveLength(1);
    expect(jobs.pendingNotifications()).toHaveLength(1);
    calls[0]!.reject(new Error('引擎拒绝'));
    await first;
    expect(jobs.pendingNotifications()).toHaveLength(1);

    const again = m.notifyDelegate(SID, a);
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1]!.id).toBe(a.resultId);
    calls[1]!.resolve();
    await again;
    expect(jobs.pendingNotifications()).toHaveLength(0);

    const b = add('b');
    const last = m.notifyDelegate(SID, b);
    await expect.poll(() => calls.length).toBe(3);
    m.delegateJobs.delete(SID);
    calls[2]!.resolve();
    await last;
    expect(jobs.pendingNotifications()).toHaveLength(1);
  });

  it('notifyDelegate：缺 cwd 时通过 sessions.findCwd 补查，仍找不到时保留 pending 不丢弃', async () => {
    const rec = new DelegateRecorder(dir);
    let foundCwd: string | null = null;
    const sessions = { findCwd: async () => foundCwd };
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots: makeDots(), sessions, delegateRecord: rec } as never) as any;
    const jobs = m.jobsFor(SID) as DelegateJobs;
    const n = {
      conversationId: `dlg_${'b'.repeat(24)}`,
      toolUseId: 'toolu_2',
      status: 'done' as const,
      description: 'task',
      taskId: `task_${'b'.repeat(32)}`,
      resultId: `res_${'b'.repeat(32)}`,
      result: 'ok',
    };
    jobs['notifications'].enqueue(n, false);

    // findCwd 返回 null：保留在 pending
    await m.notifyDelegate(SID, n);
    expect(jobs.pendingNotifications()).toHaveLength(1);

    // findCwd 返回有效 cwd 且有活 runner：送达并移出 pending
    foundCwd = dir;
    const injected: string[] = [];
    m.runners.set(SID, { sessionId: SID, cwd: dir, alive: true });
    const accept = m.dual.local.mailbox.accept.bind(m.dual.local.mailbox);
    m.dual.local.mailbox.accept = (input: { text: string }) => { injected.push(input.text); return accept(input); };
    await m.notifyDelegate(SID, n);
    await jobs.flushPersist();
    expect(injected).toHaveLength(1);
    expect(jobs.pendingNotifications()).toHaveLength(0);
  });

  it.each(['受理', '永久拒收', '再次替换', '转受管'])('重启并发补投：冷启动后复核配置并按结果去重（%s）', async outcome => {
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots: makeDots(), delegateRecord: new DelegateRecorder(dir) } as never) as any;
    m.cwdOf.set(SID, dir);
    const jobs = m.jobsFor(SID) as DelegateJobs;
    const add = (c: string) => {
      const n = { conversationId: `dlg_${c.repeat(24)}`, toolUseId: `toolu_${c}`, status: 'done' as const, description: 'task', taskId: `task_${c.repeat(32)}`, resultId: `res_${c.repeat(32)}`, result: 'ok' };
      jobs['notifications'].enqueue(n, true);
      return n;
    };
    const a = add('a'), b = add('b');
    const port = m.entryPorts();
    const sent: string[] = [];
    const runner = { sessionId: SID, cwd: dir, alive: true, accountId: 'default', engine: 'claude' };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let checks = 0;
    port.resolveConfig = async () => {
      const check = ++checks;
      if (check === 2) await gate;
      if (check === 3 && outcome === '再次替换') m.runners.set(SID, { ...runner });
      if (check === 3 && outcome === '转受管') port.controlledOwner = () => true;
      return { model: `model-${check}`, effort: 'medium' };
    };
    port.send = async (_id: string, _cwd: string, _text: string, config: { model: string }, opts: { msgId: string }) => {
      sent.push(`${opts.msgId}:${config.model}`);
      if (opts.msgId === a.resultId) m.runners.set(SID, runner);
      else if (outcome === '永久拒收') throw new Error('信箱拒收');
    };
    const entries = createEntries(port);
    const deliver = (n: typeof a) => entries.delegate(SID, n, { allowSpawn: true });
    const first = deliver(a), second = deliver(b);
    expect(await first).toBe(true);
    expect(await deliver({ ...b })).toBe(true);
    release();
    expect(await second).toBe(outcome === '受理');
    expect(checks).toBe(3);
    expect(sent).toEqual([`${a.resultId}:model-1`, ...(['受理', '永久拒收'].includes(outcome) ? [`${b.resultId}:model-3`] : [])]);
    expect(jobs.pendingNotifications().map(p => p.n.resultId)).toEqual(outcome === '受理' ? [] : [b.resultId]);
    await jobs.flushPersist();
  });

  it('服务重启恢复 / 续跑完成的通知允许拉起 runner 投递（allowSpawn: true）', async () => {
    const rec = new DelegateRecorder(dir);
    // 启动恢复本身就会触发补投，必须在创建 Manager 前模拟存储故障。
    const readResult = rec.readResult.bind(rec);
    rec.readResult = async () => null;
    const dlgId = `dlg_${'e'.repeat(24)}`;
    await rec.saveJobs(SID, {
      jobs: [{ conversationId: dlgId, taskId: `task_${'9'.repeat(32)}`, toolUseId: 'toolu_9', description: 'bg', agent: 'general-purpose', background: true, state: 'running', startedAt: 100 }],
      pendingNotifications: [],
    });

    const dots = makeDots();
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots, delegateRecord: rec } as never) as any;
    m.cwdOf.set(SID, dir);
    let createdRunners = 0;
    const injected: string[] = [];
    await m.coordinator.recovery.startRecovery();
    const create = m.dual.create.bind(m.dual);
    m.dual.create = (ctx: unknown) => {
      createdRunners++;
      const r = create(ctx);
      r.send = (text: string) => injected.push(text);
      return r;
    };

    // 1. 恢复任务快照（running 变成 interrupted + pending），同步恢复阶段不拉起进程
    const jobs = m.jobsFor(SID) as DelegateJobs;
    expect(jobs.list()[0]).toMatchObject({ state: 'error', error: 'Interrupted because the service restarted' });
    expect(jobs.pendingNotifications()).toHaveLength(1);
    await jobs.flushPersist();
    expect(createdRunners).toBe(0);

    // 补投不能依赖仍在内存的结果：存储暂时不可读时不投递，恢复后再发一次。
    await expect.poll(() => m.flushing.has(SID)).toBe(false);
    await m.flushPending(SID, { allowSpawn: true });
    expect(createdRunners).toBe(0);
    expect(jobs.pendingNotifications()).toHaveLength(1);
    rec.readResult = readResult;

    // 2. flushPending(allowSpawn: true) 会为恢复的 fromRestart 通知拉起主会话 runner 并投递
    await m.flushPending(SID, { allowSpawn: true });
    await m.dual.local.mailbox.whenIdle(SID);
    await jobs.flushPersist();
    expect(createdRunners).toBe(1);
    expect(injected).toHaveLength(1);
    expect(injected[0]).toContain(dlgId);
    expect(jobs.pendingNotifications()).toHaveLength(0);
  });

  it('弱补投挂起时合并续跑和扫描的拉起请求，强补投失败不再自重试', async () => {
    const rec = new DelegateRecorder(dir);
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots: makeDots(), delegateRecord: rec } as never) as any;
    m.cwdOf.set(SID, dir);
    await m.coordinator.recovery.startRecovery();
    const jobs = m.jobsFor(SID) as DelegateJobs;
    const conversationId = `dlg_${'b'.repeat(24)}`;
    const n = {
      conversationId, toolUseId: 'toolu_upgrade', status: 'done' as const, description: 'upgrade',
      taskId: `task_${'b'.repeat(32)}`, resultId: jobs['persistence'].storeResult('ok', conversationId), result: 'ok',
    };
    jobs['notifications'].enqueue(n, true);
    const attempts: boolean[] = [];
    m.deliverNotification = async (_id: string, _n: unknown, { allowSpawn }: { allowSpawn: boolean }) => {
      attempts.push(allowSpawn);
      if (attempts.length === 2) await m.flushPending(SID, { allowSpawn: true });
      return false;
    };

    // 首轮已取快照、正在等待落盘；同一同步栈内发起两个强请求。
    const first = m.flushPending(SID, { allowSpawn: false });
    const restart = m.notifyDelegate(SID, n, { fromRestart: true });
    const scan = m.flushPending(SID, { allowSpawn: true });
    await Promise.all([first, restart, scan]);
    await expect.poll(() => m.flushing.has(SID)).toBe(false);
    expect(attempts).toEqual([false, true]);
    expect(jobs.pendingNotifications()).toHaveLength(1);
  });

  it('notifyDelegate：续跑完成（fromRestart: true）在主会话未运行时自动拉起 runner 并投递通知', async () => {
    const rec = new DelegateRecorder(dir);
    const dots = makeDots();
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots, delegateRecord: rec } as never) as any;
    m.cwdOf.set(SID, dir);
    let createdRunners = 0;
    const injected: string[] = [];
    await m.coordinator.recovery.startRecovery();
    const create = m.dual.create.bind(m.dual);
    m.dual.create = (ctx: unknown) => {
      createdRunners++;
      const r = create(ctx);
      r.send = (text: string) => injected.push(text);
      return r;
    };

    const jobs = m.jobsFor(SID) as DelegateJobs;
    const n = {
      conversationId: `dlg_${'f'.repeat(24)}`,
      toolUseId: 'toolu_resumed',
      status: 'done' as const,
      description: 'resumed task',
      taskId: `task_${'f'.repeat(32)}`,
      resultId: `res_${'f'.repeat(32)}`,
      result: 'resumed ok',
    };
    n.resultId = jobs['persistence'].storeResult(n.result, n.conversationId);
    jobs['notifications'].enqueue(n, true);

    await m.notifyDelegate(SID, n, { fromRestart: true });
    await m.dual.local.mailbox.whenIdle(SID);
    await jobs.flushPersist();
    expect(createdRunners).toBe(1);
    expect(injected).toHaveLength(1);
    expect(injected[0]).toContain(n.conversationId);
    expect(jobs.pendingNotifications()).toHaveLength(0);
  });

  it('forgetSession：静默停掉任务、丢弃任务表与待送达通知，并删除 <recordDir>/<sessionId>/', async () => {
    const rec = new DelegateRecorder(dir);
    const dots = makeDots();
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots, delegateRecord: rec } as never) as any;
    let aborted = false;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const backend = {
      id: 'fake', label: 'fake', available: () => true, models: async () => ({ models: [] }),
      run: (o: any) => new Promise((_res, rej) => {
        o.signal.addEventListener('abort', () => { aborted = true; rej(new Error('已取消')); });
        started();
      }),
    };
    const jobs = m.jobsFor(SID) as DelegateJobs;
    const ctx = { cwd: dir, backend, agents: { configDir: dir, cwd: dir, disabled: [] } };
    await jobs.callTool('AgentStart', { type: 'general-purpose', description: 'd', prompt: 'p' }, ctx as never, 'toolu_bg', new AbortController().signal);
    await jobs.flushPersist();
    expect(rec.readJobs(SID)?.jobs[0]?.state).toBe('running');
    // cur 在启动后端前即存在；等待后端实际登记取消监听，不能用调度耗时推断。
    await ready;

    m.forgetSession(SID);
    expect(aborted).toBe(true);
    expect(m.delegateJobs.has(SID)).toBe(false);
    // 等待异步删目录完成
    for (let i = 0; i < 100 && fs.existsSync(path.join(dir, SID)); i++) await new Promise((r) => setTimeout(r, 10));
    expect(fs.existsSync(path.join(dir, SID))).toBe(false);
  });
});
