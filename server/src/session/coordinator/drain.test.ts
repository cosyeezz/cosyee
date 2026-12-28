import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingPrompt, SessionConfig, WaitingDetail } from '@cosyee/shared';
import { AccountSwitchLog } from '../../accounts/switchLog.js';
import { type AccountSwitchEvent, Manager, type SessionAccounts } from '../../claude/manager.js';
import { resumePhaseOf, resumePromptText } from './recovery.js';
import { DRAIN_STOP_REASONS } from '../../claude/runnerTypes.js';
import { DrainController, type DrainDelegates, type DrainState } from './drain.js';
import { DotState } from '../../state.js';
import { SessionStore } from '../../session/store.js';
import { StopStore } from '../../stops.js';
import { StateStore } from '../../workspaces.js';
import { DelegateRecorder } from '../../delegate/recordFixture.js';
import { TestStores } from '../../../test-setup/state-stores.js';
import { type FakeMain, fakeMainAccounts, fakeMainHost } from '../../engine/testing/fakeMain.js';

const stores = new TestStores();

const SID1 = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
const SID3 = '33333333-3333-4333-8333-333333333333';
const SID4 = '44444444-4444-4444-8444-444444444444';
const MSG1 = 'aaaa1111-1111-4111-8111-111111111111';
const MSG2 = 'aaaa2222-2222-4222-8222-222222222222';
const MSG3 = 'aaaa3333-3333-4333-8333-333333333333';
const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };

const tick = () => new Promise((res) => setTimeout(res, 20));
/** 卡在等用户回答 */
function ask(r: FakeMain) {
  r.setPrompts([{ id: 'req-ask', kind: 'question', toolUseId: 'tu-ask', at: 1, questions: [] } as unknown as PendingPrompt]);
  r.toPhase('waiting-user');
}
/** 强行停下当前回合的次数 */
const stopped = (r: FakeMain) => r.calls.filter((c) => c === 'suspendTurn' || c === 'interrupt').length;
/** 已经开轮的消息，按先后 */
const begun = (r: FakeMain) => (r.events as { type?: string; id?: string; text?: string }[]).filter((e) => e.type === 'cosyee_user');

function makeClient() {
  const msgs: any[] = [];
  return { send: (m: any) => msgs.push(m), msgs };
}

function makeFakeHarness(
  dir: string,
  opts?: {
    delegateRecord?: DelegateRecorder;
    withStops?: boolean;
    now?: () => number;
    accounts?: SessionAccounts & { valid: Set<string> };
    onAccountSwitch?: (ev: AccountSwitchEvent) => void;
    findCwd?: (id: string) => Promise<string | null>;
  },
) {
  const store = stores.track(new StateStore(path.join(dir, 'state.json')));
  const dots = new DotState(store);
  const stops = opts?.withStops ? new StopStore(store, opts.now ? { now: opts.now } : undefined) : undefined;
  const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') });
  if (opts?.accounts && 'bindings' in opts.accounts) {
    const bMap = (opts.accounts as { bindings: Map<string, string> }).bindings;
    const origBind = sessionStore.bind.bind(sessionStore);
    vi.spyOn(sessionStore, 'bind').mockImplementation((sid, input) => {
      if (input.accountId) bMap.set(sid, input.accountId);
      origBind(sid, input);
    });
    const origUnbind = sessionStore.unbind.bind(sessionStore);
    vi.spyOn(sessionStore, 'unbind').mockImplementation((sid, scope) => {
      if (scope !== 'engine') bMap.delete(sid);
      origUnbind(sid, scope);
    });
  }
  const sessions = {
    findCwd: opts?.findCwd ?? (async () => dir),
    locate: async () => null,
    scan: async () => null,
  } as any;

  const host = fakeMainHost(opts?.accounts ? { accounts: fakeMainAccounts(opts.accounts.valid, dir) } : {});

  const manager = new Manager({
    dual: host.dual,
    delegateRecord: opts?.delegateRecord,
    dots,
    sessions,
    sessionStore,
    ...(opts?.accounts ? { accounts: opts.accounts } : {}),
    ...(opts?.onAccountSwitch ? { onAccountSwitch: opts.onAccountSwitch } : {}),
    ...(stops ? { stops } : {}),
    ...(opts?.now ? { now: opts.now } : {}),
    timings: { idleMs: 60_000, requestTimeoutMs: 1000 },
  });

  const client = makeClient();
  manager.addClient(client);

  const startSession = (sid: string, text = 'hello', persisted = false) => {
    // 排空用例从已开轮的宿主开始，不把异步受理当成同步开轮。
    if (opts?.accounts && !opts.accounts.boundAccount?.(sid)) {
      sessionStore.bind(sid, { engine: 'claude', accountId: opts.accounts.resolve(sid).id });
    }
    if (persisted) host.dual.local.store.save({ sessionId: sid, kind: 'chat', cwd: dir, model: CFG.model,
      account: { type: 'claude', accountId: opts?.accounts?.resolve(sid).id ?? 'default', machine: 'local' },
      createdAt: 1, lastActiveAt: 1, revision: 0 });
    sessionStore.setConfig(sid, CFG);
    manager['cwdOf'].set(sid, dir);
    manager['recoveryRunner'](sid, dir, CFG, true).send(text, CFG, '00000000-0000-4000-8000-000000000001');
    return { r: host.last(sid) };
  };

  const configs = {
    get: (id: string) => sessionStore.configOf(id),
    set: (id: string, c: SessionConfig) => sessionStore.setConfig(id, c),
  };
  const started = (sid: string) => host.runners.some((r) => r.sessionId === sid);
  return { store, dots, mailbox: host.dual.local.mailbox, stops, configs, sessionStore, manager, client, last: host.last, started, startSession };
}

describe('DrainController 与主会话排空', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-drain-'));
  });

  afterEach(async () => {
    await DelegateRecorder.closeAll();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('排空停止文案不含产品品牌名', () => {
    for (const text of Object.values(DRAIN_STOP_REASONS)) expect(text.toLowerCase()).not.toContain('cosyee');
    expect(DRAIN_STOP_REASONS.account).not.toBe(DRAIN_STOP_REASONS.restart);
  });

  it('空闲会话与等待用户回应会话立即就绪；空闲不写 inflight，等待用户保留 waiting-user', async () => {
    const h = makeFakeHarness(dir);
    // SID1：跑完一轮回到 idle
    const s1 = h.startSession(SID1, 'done');
    s1.r.finish();
    expect(s1.r.status).toBe('idle');
    expect(h.dots.getInflight(SID1)).toBeNull();

    // SID2：挂起 AskUserQuestion，进入 waiting-user
    const s2 = h.startSession(SID2, 'ask');
    ask(s2.r);
    expect(s2.r.phase).toBe('waiting-user');
    expect(h.dots.getInflight(SID2)?.phase).toBe('waiting-user');

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const report = await ctrl.begin('planned-restart', { initiator: SID1, timeoutMs: 5000 });

    expect(report.timedOut).toBe(false);
    expect(report.reason).toBe('planned-restart');
    expect(report.initiator).toBe(SID1);
    expect(report.sessions).toEqual({
      [SID1]: 'idle',
      [SID2]: 'waiting-user',
    });
    // 空闲不写 drained，等待用户保持 waiting-user
    expect(h.dots.getInflight(SID1)).toBeNull();
    expect(h.dots.getInflight(SID2)?.phase).toBe('waiting-user');
    expect(h.manager.coordinator.holdingForRestart).toBe(true);
    expect(ctrl.active).toBe(true);
    expect(ctrl.state.phase).toBe('drained');
  });

  it('工具执行中：等工具跑完在边界停下，本轮结束后记 drained 且结果 tool-boundary', async () => {
    const h = makeFakeHarness(dir);
    await h.manager.coordinator.recovery.startRecovery();
    const { r } = h.startSession(SID1, 'run tool');
    r.toPhase('tool-running', 'tu-bash-1');
    expect(r.phase).toBe('tool-running');

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 工具尚未结束，排空仍在进行
    expect(ctrl.state.phase).toBe('draining');
    expect(stopped(r)).toBe(0);

    // 工具执行完毕，CLI 回调 PostToolUse hook
    r.finish({ drainStopped: true });

    const report = await drainP;
    expect(report.timedOut).toBe(false);
    expect(report.sessions[SID1]).toBe('tool-boundary');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');
  });

  it('生成中纯文本回复：不打断，等 result 自然结束，结果 text-done 并记 drained', async () => {
    const h = makeFakeHarness(dir);
    await h.manager.coordinator.recovery.startRecovery();
    const { r } = h.startSession(SID1, 'explain');

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 不发 interrupt
    expect(stopped(r)).toBe(0);

    r.finish();

    const report = await drainP;
    expect(report.timedOut).toBe(false);
    expect(report.sessions[SID1]).toBe('text-done');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');
  });

  it('排空期间不开新一轮：排队消息、后台任务续轮、新消息、新会话都留到之后', async () => {
    const h = makeFakeHarness(dir);
    // SID1：运行中有排队消息，停下后不接着处理
    const s1 = h.startSession(SID1, 'turn1');
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'queued-msg', id: MSG1, isNew: false, mode: 'later' });
    expect(s1.r.queueItems().length).toBe(1);

    // SID2：回合还在等后台任务
    const s2 = h.startSession(SID2, 'turn2');
    s2.r.setWaiting({ tasks: [] } as unknown as WaitingDetail);

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 排空期间对全新会话 SID4 发消息：不启动进程，落盘为 held(restart)
    h.manager.handle(h.client, { t: 'send', sessionId: SID4, cwd: dir, text: 'new-session-msg', config: CFG, id: MSG2, isNew: true });
    expect(h.started(SID4)).toBe(false);
    expect(h.mailbox.entries(SID4)).toMatchObject([{ id: MSG2, text: 'new-session-msg', state: 'held', heldReasons: ['restart'] }]);

    s1.r.finish();
    s2.r.finish();

    const report = await drainP;
    expect(report.timedOut).toBe(false);
    expect(report.sessions[SID1]).toBe('text-done');
    expect(report.sessions[SID2]).toBe('text-done');
    expect(s1.r.status).toBe('idle');
    expect(s2.r.status).toBe('idle');
    // SID1 的排队消息扣在引擎队列里，没有开轮
    expect(s1.r.queueItems()).toMatchObject([{ id: MSG1, held: 'restart' }]);
    expect(begun(s1.r)).toHaveLength(1);
  });

  it('超时：发送 interrupt，按当时 phase（tool-running / generating）记 inflight，结果 forced 且 timedOut=true', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);

    // SID1：卡在工具执行中
    const s1 = h.startSession(SID1, 'stuck-tool');
    s1.r.toPhase('tool-running', 'tu-slow-1');
    expect(s1.r.phase).toBe('tool-running');

    // SID2：卡在生成中
    const s2 = h.startSession(SID2, 'stuck-gen');
    expect(s2.r.phase).toBe('generating');

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 200 });

    await vi.advanceTimersByTimeAsync(200);
    const report = await drainP;

    expect(report.timedOut).toBe(true);
    expect(report.sessions).toEqual({
      [SID1]: 'forced',
      [SID2]: 'forced',
    });
    expect(stopped(s1.r)).toBe(1);
    expect(stopped(s2.r)).toBe(1);
    expect(h.dots.getInflight(SID1)).toMatchObject({ phase: 'tool-running', toolUseId: 'tu-slow-1' });
    expect(h.dots.getInflight(SID2)?.phase).toBe('generating');

    // 强停带来的回合结束不清除超时记下的 inflight
    expect([s1.r.status, s2.r.status]).toEqual(['idle', 'idle']);
  });

  it('生成中宽限期：generating 会话超过 20_000 后立刻强停并记 generating，不等总超时', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);
    const { r } = h.startSession(SID1, 'long-text');
    expect(r.phase).toBe('generating');

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 180_000 });

    // 未超过宽限期：不发 interrupt，仍在排空中
    await vi.advanceTimersByTimeAsync(20_000 - 1);
    expect(ctrl.state.phase).toBe('draining');
    expect(stopped(r)).toBe(0);

    // 到达宽限期：立即强停，记 inflight 为 generating，结果 forced 且未触发总超时
    await vi.advanceTimersByTimeAsync(1);
    const report = await drainP;

    expect(report.timedOut).toBe(false);
    expect(report.sessions).toEqual({ [SID1]: 'forced' });
    expect(stopped(r)).toBe(1);
    expect(h.dots.getInflight(SID1)?.phase).toBe('generating');
    expect(r.status).toBe('idle'); // 强停带来的回合结束不清除 inflight
  });

  it('生成中宽限期：tool-running 会话在宽限期不被强停；宽限期后转为 generating 时被强停', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);
    await h.manager.coordinator.recovery.startRecovery();
    const { r } = h.startSession(SID1, 'long-tool');
    r.toPhase('tool-running', 'tu-long-1');
    expect(r.phase).toBe('tool-running');

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 180_000 });

    // 超过宽限期仍处于 tool-running：继续等待，不发 interrupt
    await vi.advanceTimersByTimeAsync(20_000 + 5_000);
    expect(ctrl.state.phase).toBe('draining');
    expect(stopped(r)).toBe(0);
    expect(h.dots.getInflight(SID1)).toMatchObject({ phase: 'tool-running', toolUseId: 'tu-long-1' });

    // 工具跑完但未在边界停下，继续进入 generating 阶段
    r.toPhase('generating');
    expect(r.phase).toBe('generating');

    // 宽限期已过，轮询检查到转为 generating 后立即强停
    await vi.advanceTimersByTimeAsync(1_000);
    const report = await drainP;

    expect(report.timedOut).toBe(false);
    expect(report.sessions).toEqual({ [SID1]: 'forced' });
    expect(stopped(r)).toBe(1);
    expect(h.dots.getInflight(SID1)?.phase).toBe('generating');
  });

  it('生成中宽限期：宽限期内正常停下的会话不会被重复处理或误强停', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);

    const s1 = h.startSession(SID1, 'quick-text');
    expect(s1.r.phase).toBe('generating');

    const s2 = h.startSession(SID2, 'slow-tool');
    s2.r.toPhase('tool-running', 'tu-slow-2');
    expect(s2.r.phase).toBe('tool-running');

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 180_000 });

    // SID1 在宽限期内正常结束
    await vi.advanceTimersByTimeAsync(5_000);
    s1.r.finish();
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // 推进超过宽限期：SID1 不应被再次处理或强停，SID2（tool-running）也不应被强停
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ctrl.state.phase).toBe('draining');
    expect(stopped(s1.r)).toBe(0);
    expect(stopped(s2.r)).toBe(0);
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // SID2 在工具边界正常停下
    s2.r.finish({ drainStopped: true });

    const report = await drainP;
    expect(report.timedOut).toBe(false);
    expect(report.sessions).toEqual({
      [SID1]: 'text-done',
      [SID2]: 'tool-boundary',
    });
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');
    expect(h.dots.getInflight(SID2)?.phase).toBe('drained');
  });

  it('drained 记录在 manager.shutdown() 与进程退出后仍保留在磁盘上', async () => {
    const h = makeFakeHarness(dir);
    await h.manager.coordinator.recovery.startRecovery();
    const { r } = h.startSession(SID1, 'work');
    const ctrl = new DrainController({ manager: h.manager.coordinator });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });
    r.finish();
    const report = await drainP;
    expect(report.sessions[SID1]).toBe('text-done');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    await h.manager.shutdown(1000);

    // 内存与磁盘 inflight.json 都保留 drained
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');
    const persisted = JSON.parse(fs.readFileSync(h.dots.inflightPath, 'utf8'));
    expect(persisted[SID1]).toMatchObject({ cwd: dir, phase: 'drained' });
  });

  it('cancel() 放弃排空：关 hold、清 drained、放行 held(restart) 消息、调委派 cancelDrain、恢复 idle 状态', async () => {
    const h = makeFakeHarness(dir);
    const { r } = h.startSession(SID1, 'busy');

    let resolveDelegateDrain!: (v: unknown) => void;
    const delegates: DrainDelegates = {
      drain: vi.fn(() => new Promise((res) => { resolveDelegateDrain = res; })),
      cancelDrain: vi.fn(() => resolveDelegateDrain({ paused: [], finished: [], forced: [] })),
    };

    const states: DrainState[] = [];
    const ctrl = new DrainController({ manager: h.manager.coordinator, delegates });
    ctrl.onChange((s) => states.push(s));

    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });
    expect(ctrl.active).toBe(true);
    expect(h.manager.coordinator.holdingForRestart).toBe(true);

    // 排空期间 SID1 收到一条用户消息 → 暂存为 held(restart)
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'after-cancel', id: MSG3, isNew: false });
    expect(h.mailbox.entries(SID1)).toMatchObject([{ id: MSG3, text: 'after-cancel', state: 'held', heldReasons: ['restart'] }]);

    // SID1 本轮结束写入 drained，此时委派仍在排空中
    r.finish();
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // 放弃排空
    ctrl.cancel();
    const report = await drainP;

    expect(report.cancelled).toBe(true);
    expect(ctrl.active).toBe(false);
    expect(ctrl.state.phase).toBe('idle');
    expect(h.manager.coordinator.holdingForRestart).toBe(false);
    expect(r.draining).toBe(false);
    expect(delegates.cancelDrain).toHaveBeenCalledTimes(1);
    // drained inflight 已清除（随后 held 消息被放行重新开轮，进入 generating）
    await tick();
    expect(h.dots.getInflight(SID1)?.phase).not.toBe('drained');
    // held(restart) 消息已被放行开轮
    expect(begun(r).map((e) => e.id)).toContain(MSG3);
    expect(states.map((s) => s.phase)).toEqual(['draining', 'idle']);
  });

  it('委派接口被调用且报告原样合并；begin() 重复调用幂等返回同一个 Promise', async () => {
    const h = makeFakeHarness(dir);
    let nowVal = 1000;
    const delegateReport = { paused: ['job-1'], finished: ['job-2'], forced: [] };
    const delegates: DrainDelegates = {
      drain: vi.fn(async () => {
        nowVal += 250;
        return delegateReport;
      }),
      cancelDrain: vi.fn(),
    };

    const ctrl = new DrainController({ manager: h.manager.coordinator, delegates, now: () => nowVal });
    const p1 = ctrl.begin('rebuild', { initiator: SID1, timeoutMs: 30_000 });
    const p2 = ctrl.begin('other-reason', { timeoutMs: 1000 });
    expect(p1).toBe(p2);

    const report = await p1;
    expect(delegates.drain).toHaveBeenCalledTimes(1);
    expect(delegates.drain).toHaveBeenCalledWith({ timeoutMs: 30_000 });
    expect(report.delegates).toEqual(delegateReport);
    expect(report.timedOut).toBe(false);
    expect(report.durationMs).toBe(250);

    // 排空完成后未 cancel 前再次 begin() 仍返回同一 Promise
    const p3 = ctrl.begin('third');
    expect(p3).toBe(p1);

    // cancel() 后可以开启新一轮排空
    ctrl.cancel();
    const p4 = ctrl.begin('second-round', { timeoutMs: 5000 });
    expect(p4).not.toBe(p1);
    const report2 = await p4;
    expect(report2.reason).toBe('second-round');
    expect(delegates.drain).toHaveBeenCalledTimes(2);
  });

  it('排空期间委派完成通知被压住不注入，cancel() 后放行补发', async () => {
    const delegateRecord = new DelegateRecorder(path.join(dir, 'delegate'));
    const h = makeFakeHarness(dir, { delegateRecord });
    const { r } = h.startSession(SID1, 'delegate-host');
    r.finish();

    const ctrl = new DrainController({ manager: h.manager.coordinator });
    await ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 模拟一个后台委派完成通知在排空期间到达：deliverNotification 应被拦截，不注入
    const jobs = (h.manager as any).jobsFor(SID1);
    const fakeNotification = {
      conversationId: `dlg_${'a'.repeat(24)}`,
      toolUseId: 'tu-del-1',
      status: 'done' as const,
      description: 'check',
      result: 'all good',
    };
    const other = { ...fakeNotification, conversationId: `dlg_${'b'.repeat(24)}`, result: 'foreign' };
    const rec = { backend: 'fake', sessionId: 's1', agent: 'general-purpose', cwd: dir, createdAt: 1 };
    delegateRecord.createId(fakeNotification.conversationId, rec, SID1);
    delegateRecord.createId(other.conversationId, rec, SID2);
    jobs.notifications.enqueue(other, false);
    jobs.notifications.enqueue(fakeNotification, false);
    expect(jobs.pendingNotifications()).toMatchObject([{ n: fakeNotification }]);
    const deliveredDuringDrain = await (h.manager as any).entries.delegate(SID1, fakeNotification, { allowSpawn: true });
    expect(deliveredDuringDrain).toBe(false);
    expect(r.injected).toEqual([]);
    const before = r.sends.length;

    // 放弃排空后，待送达委派通知被自动放行注入
    ctrl.cancel();
    await tick();
    expect(r.injected.length + r.sends.length - before).toBe(1);
    expect(jobs.pendingNotifications().length).toBe(0);
    ctrl.cancel();
    await tick();
    expect(r.injected.length + r.sends.length - before).toBe(1);
    expect(JSON.stringify([r.injected, r.sends])).not.toContain(other.conversationId);
  });
});

describe('单会话排空（drainSession / cancelSessionDrain / awaitRunnerExit）', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-session-drain-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('drainSession 只影响目标会话：另一会话照常发送且不暂存，cancelSessionDrain 后仅放行目标会话', async () => {
    const h = makeFakeHarness(dir);
    const s1 = h.startSession(SID1, 'turn-s1');
    const s2 = h.startSession(SID2, 'turn-s2');

    const drainP = h.manager.coordinator.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });

    // 全局标记不受影响
    expect(h.manager.coordinator.draining).toBe(false);
    expect(h.manager.coordinator.holdingForRestart).toBe(false);
    expect(s1.r.draining).toBe(true);
    expect(s1.r.holdingForRestart).toBe(true);
    expect(s2.r.draining).toBe(false);
    expect(s2.r.holdingForRestart).toBe(false);

    // 排空期间发给 SID1 的消息被暂存为 held(restart)，不开轮
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'held-for-s1', id: MSG1, isNew: false });
    expect(h.mailbox.entries(SID1)).toMatchObject([{ id: MSG1, text: 'held-for-s1', state: 'held', heldReasons: ['switch', 'restart'] }]);
    expect(begun(s1.r).map((e) => e.id)).not.toContain(MSG1);

    // 发给 SID2 的消息照常排队，不暂存
    h.manager.handle(h.client, { t: 'send', sessionId: SID2, cwd: dir, text: 'live-for-s2', id: MSG2, isNew: false });
    await tick();
    if (s2.r.status !== 'idle') s2.r.finish();
    await h.mailbox.whenIdle(SID2);
    expect(s2.r.sends.filter(e => e.id === MSG2)).toHaveLength(1);
    expect(h.mailbox.entries(SID2).some((m) => m.id === MSG2 && m.state === 'held')).toBe(false);

    // 全新会话 SID3 照常启动
    h.manager.handle(h.client, { t: 'send', sessionId: SID3, cwd: dir, text: 'live-for-s3', config: CFG, id: MSG3, isNew: true });
    await vi.waitFor(() => expect(begun(h.last(SID3)).map((e) => e.id)).toEqual([MSG3]));
    expect(h.mailbox.entries(SID3)).toEqual([]);

    // SID1 自然结束本轮
    s1.r.finish();
    expect(await drainP).toBe('text-done');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // cancelSessionDrain(SID1) 清掉 SID1 的排空状态并放行暂存消息
    h.manager.coordinator.cancelSessionDrain(SID1);
    expect(s1.r.draining).toBe(false);
    expect(s1.r.holdingForRestart).toBe(false);
    await tick();
    expect(begun(s1.r).map((e) => e.id)).toContain(MSG1);
    expect(h.mailbox.entries(SID1)).toEqual([]);
  });

  it('各 outcome：idle / waiting-user / text-done / forced（force:true 与超时）', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);

    // 1. idle（无 runner 与空闲 runner）
    expect(await h.manager.coordinator.drainSession(SID4, { reason: 'account' })).toBe('idle');
    expect(h.dots.getInflight(SID4)).toBeNull();
    h.manager.coordinator.cancelSessionDrain(SID4);

    const s1 = h.startSession(SID1, 'done');
    s1.r.finish();
    expect(await h.manager.coordinator.drainSession(SID1, { reason: 'account' })).toBe('idle');
    expect(h.dots.getInflight(SID1)).toBeNull();
    h.manager.coordinator.cancelSessionDrain(SID1);

    // 2. waiting-user
    const s2 = h.startSession(SID2, 'ask');
    ask(s2.r);
    expect(await h.manager.coordinator.drainSession(SID2, { reason: 'account' })).toBe('waiting-user');
    expect(h.dots.getInflight(SID2)?.phase).toBe('waiting-user');
    h.manager.coordinator.cancelSessionDrain(SID2);

    // 3. force: true 立即 interrupt 并返回 forced
    const s3 = h.startSession(SID3, 'force-me');
    s3.r.toPhase('tool-running', 'tu-force-1');
    expect(await h.manager.coordinator.drainSession(SID3, { reason: 'account', force: true })).toBe('forced');
    expect(stopped(s3.r)).toBe(1);
    expect(h.dots.getInflight(SID3)).toMatchObject({ phase: 'tool-running', toolUseId: 'tu-force-1' });
    h.manager.coordinator.cancelSessionDrain(SID3);

    // 4. 超时 forced
    const s4 = h.startSession(SID4, 'timeout-me');
    const timeoutP = h.manager.coordinator.drainSession(SID4, { reason: 'account', timeoutMs: 200 });
    await vi.advanceTimersByTimeAsync(200);
    expect(await timeoutP).toBe('forced');
    expect(stopped(s4.r)).toBe(1);
    expect(h.dots.getInflight(SID4)?.phase).toBe('generating');
  });

  it('排空一开始就暂存排队消息和新消息；停下并退出旧进程后取消排空，暂存的新消息在新进程上送出', async () => {
    const h = makeFakeHarness(dir);
    await h.manager.coordinator.recovery.startRecovery();
    const { r } = h.startSession(SID1, 'turn-tool', true);
    const s2 = h.startSession(SID2, 'other');
    r.toPhase('tool-running', 'tu-drain-1');

    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'steering-next', id: MSG1, isNew: false, mode: 'next' });
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'followup-later', id: MSG2, isNew: false, mode: 'later' });
    expect(r.queueItems().map((m) => m.id)).toEqual([MSG1, MSG2]);

    // 工具还没结束，两条消息已经扣住
    const drainP = h.manager.coordinator.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });
    expect(r.holdingForRestart).toBe(true);
    expect(r.queueItems()).toMatchObject([{ id: MSG1, mode: 'next', held: 'switch' }, { id: MSG2, mode: 'later', held: 'switch' }]);

    // 排空期间的新消息同样扣住
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'during-drain', id: MSG3, isNew: false, mode: 'next' });
    r.finish({ drainStopped: true });
    expect(await drainP).toBe('tool-boundary');
    expect(begun(r)).toHaveLength(1);
    expect(h.mailbox.entries(SID1)).toMatchObject([
      { id: MSG1, heldReasons: ['switch', 'restart'] }, { id: MSG2, heldReasons: ['switch', 'restart'] },
      { id: MSG3, text: 'during-drain', state: 'held', heldReasons: ['switch', 'restart'] },
    ]);

    // 只退出目标会话的进程
    await h.manager.awaitRunnerExit(SID1, 1000);
    expect(r.exited).toBe(true);
    expect((h.manager as any).runners.has(SID1)).toBe(false);
    expect(s2.r.alive).toBe(true);

    h.manager.coordinator.cancelSessionDrain(SID1);
    await tick();
    const next = h.last(SID1);
    expect(h.mailbox.holdReasons(SID1)).toEqual([]);
    expect(next).not.toBe(r);
    for (const id of [MSG1, MSG2]) {
      expect(begun(next).at(-1)?.id).toBe(id);
      next.finish();
      await h.mailbox.whenIdle(SID1);
    }
    expect(begun(next).map((e) => e.id)).toEqual([MSG1, MSG2, MSG3]);
    expect(h.mailbox.entries(SID1)).toEqual([]);
  });

  it('全局 drainSessions 与单会话排空共存回归：全局取消不误伤独立进行中的单会话排空', async () => {
    const h = makeFakeHarness(dir);
    const s1 = h.startSession(SID1, 'single-drain');
    const s2 = h.startSession(SID2, 'global-drain');

    // SID1 先进入单会话排空
    const singleP = h.manager.coordinator.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });
    // 随后全局排空启动并取消
    const globalP = h.manager.coordinator.drainSessions({ timeoutMs: 5000 });
    h.manager.coordinator.cancelDrainSessions();
    await globalP;

    // SID2 恢复正常，SID1 仍处于单会话排空与暂存状态
    expect(s2.r.draining).toBe(false);
    expect(s2.r.holdingForRestart).toBe(false);
    expect(s1.r.draining).toBe(true);
    expect(s1.r.holdingForRestart).toBe(true);

    // SID1 完成本轮后正常解析
    s1.r.finish();
    expect(await singleP).toBe('text-done');
    h.manager.coordinator.cancelSessionDrain(SID1);
  });
});

describe('Manager.resumeSession 主会话续接（account / restart / deliver-only）', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-resume-session-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('resumePhaseOf 与 resumePromptText 对 account / restart 各阶段返回预期结果且不含产品品牌名', () => {
    expect(resumePhaseOf('idle')).toBe('deliver-only');
    expect(resumePhaseOf('text-done')).toBe('deliver-only');
    expect(resumePhaseOf('waiting-user')).toBe('waiting-user');
    expect(resumePhaseOf('tool-boundary')).toBe('tool-boundary');
    expect(resumePhaseOf('forced', 'tool-running')).toBe('tool-running');
    expect(resumePhaseOf('forced', 'generating')).toBe('generating');
    expect(resumePhaseOf('forced', null)).toBe('generating');

    for (const p of ['generating', 'tool-boundary', 'drained'] as const) {
      const acc = resumePromptText(p, undefined, 'account');
      expect(acc).toBe('执行账号已切换，从中断处继续。');
      expect(acc.toLowerCase()).not.toContain('cosyee');

      const rst = resumePromptText(p, undefined, 'restart');
      expect(rst).toBe('服务已重启，从中断处继续。');
    }

    const accTool = resumePromptText('tool-running', ['补充说明'], 'account');
    expect(accTool).toBe(
      '执行账号已切换，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。\n\n补充说明',
    );
    expect(accTool.toLowerCase()).not.toContain('cosyee');
  });

  it('waiting-user 不续跑不发消息；account 模式 tool-running 附核实说明', async () => {
    const h = makeFakeHarness(dir);
    h.configs.set(SID1, CFG);
    h.configs.set(SID2, CFG);

    // waiting-user：直接返回，不拉起 runner、不发消息
    await h.manager.coordinator.recovery.resumeSession(SID1, 'waiting-user', 'account', { cwd: dir });
    expect(h.started(SID1)).toBe(false);

    // tool-running（account）：发送带核实文案的续接消息
    await h.manager.coordinator.recovery.resumeSession(SID2, 'tool-running', 'account', { cwd: dir });
    await tick();
    expect(h.last(SID2).sends.map((m) => m.text)).toEqual([
      '执行账号已切换，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。',
    ]);
  });

  it('deliver-only 不发续接说明：有暂存消息时仅按原顺序投递，无暂存消息时不拉起进程', async () => {
    const h = makeFakeHarness(dir);
    h.configs.set(SID1, CFG);
    h.configs.set(SID2, CFG);

    // 等待用户时重启，两条已受理消息进入恢复分流，而非另加一个独立的 restart 暂扣。
    h.dots.markInflight(SID2, dir, 'waiting-user');
    const opening = { engine: 'claude', accountId: 'default', cwd: dir, machine: 'local', isNew: false } as const;
    await Promise.all([
      h.mailbox.accept({ sessionId: SID2, messageId: MSG1, text: '用户暂存一', config: CFG, opening, mode: 'next' }),
      h.mailbox.accept({ sessionId: SID2, messageId: MSG2, text: '用户暂存二', config: CFG, opening, mode: 'later' }),
    ]);
    await h.manager.coordinator.recovery.startRecovery();
    await h.manager.coordinator.recovery.resumeSession(SID1, 'deliver-only', 'account', { cwd: dir });
    expect(h.started(SID1)).toBe(false);
    expect(h.started(SID2)).toBe(false);
    expect(h.mailbox.queue(SID2).map(m => m.id)).toEqual([MSG1, MSG2]);
    h.dots.clearInflight(SID2);

    await h.manager.coordinator.recovery.resumeSession(SID2, 'deliver-only', 'account', { cwd: dir });
    await tick();
    expect(h.mailbox.holdReasons(SID2)).toEqual([]);
    expect(h.last(SID2).sends.map(m => m.id)).toEqual([MSG1]);
    h.last(SID2).finish();
    await h.mailbox.whenIdle(SID2);
    expect(h.last(SID2).sends.map((m) => ({ id: m.id, text: m.text }))).toEqual([
      { id: MSG1, text: '用户暂存一' },
      { id: MSG2, text: '用户暂存二' },
    ]);
  });

  it('账号切换完整链路：drainSession → awaitRunnerExit → cancelSessionDrain({ release: false }) → resumeSession 先发续接说明，再逐条送出暂存消息且不重复', async () => {
    const h = makeFakeHarness(dir);
    await h.manager.coordinator.recovery.startRecovery();
    const { r } = h.startSession(SID1, 'initial-turn', true);
    r.toPhase('tool-running', 'tu-acc-1');

    // 发起账号切换排空，期间来两条消息
    const drainP = h.manager.coordinator.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: '排空期间消息一', id: MSG1, isNew: false, mode: 'next' });
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: '排空期间消息二', id: MSG2, isNew: false, mode: 'later' });

    // 工具结束触发 PostToolUse continue:false → tool-boundary
    r.finish({ drainStopped: true });
    const outcome = await drainP;
    expect(outcome).toBe('tool-boundary');
    if (outcome === 'cancelled') throw new Error('排空已作废');

    // 旧进程退出
    await h.manager.awaitRunnerExit(SID1, 1000);
    expect(h.mailbox.entries(SID1).map((m) => m.id)).toEqual([MSG1, MSG2]);

    // 仍处于排空/暂存状态时调用 resumeSession 应直接忽略
    await h.manager.coordinator.recovery.resumeSession(SID1, resumePhaseOf(outcome), 'account', { cwd: dir });
    expect((h.manager as any).runners.has(SID1)).toBe(false);

    // 解除排空（release: false 不提前释放队列），由 resumeSession 统一投递
    h.manager.coordinator.cancelSessionDrain(SID1, { release: false });
    expect((h.manager as any).runners.has(SID1)).toBe(false);
    expect(h.mailbox.entries(SID1).map((m) => m.id)).toEqual([MSG1, MSG2]);

    await h.manager.coordinator.recovery.resumeSession(SID1, resumePhaseOf(outcome), 'account', { cwd: dir });
    await tick();
    const next = h.last(SID1);
    expect(h.mailbox.holdReasons(SID1)).toEqual([]);
    expect(next).not.toBe(r);
    for (const text of ['执行账号已切换，从中断处继续。', '排空期间消息一']) {
      expect(next.sends.at(-1)?.text).toBe(text);
      next.finish();
      await h.mailbox.whenIdle(SID1);
    }
    expect(next.sends.map((m) => m.text)).toEqual(['执行账号已切换，从中断处继续。', '排空期间消息一', '排空期间消息二']);
    expect(next.sends.slice(1).map((m) => m.id)).toEqual([MSG1, MSG2]);
  });

  it('account 模式 cwd 不存在时记 interrupted stop 并标未读，缺少配置时用默认值', async () => {
    const T_NOW = 1_700_000_200_000;
    const h = makeFakeHarness(dir, { withStops: true, now: () => T_NOW });
    const missingCwd = path.join(dir, 'no-such-dir');
    h.configs.set(SID1, CFG);

    // SID1: cwd 不存在；SID2: 缺少 config
    await h.manager.coordinator.recovery.resumeSession(SID1, 'generating', 'account', { cwd: missingCwd });
    await h.manager.coordinator.recovery.resumeSession(SID2, 'tool-running', 'account', { cwd: dir });

    expect(h.stops!.get(SID2)).toBeNull();
    expect(h.started(SID2)).toBe(true);
    {
      const sid = SID1;
      expect(h.stops!.get(sid)).toEqual({
        kind: 'interrupted',
        reason: '切换执行账号后没能自动继续',
        attempts: 0,
        state: 'stopped',
        at: T_NOW,
      });
      // 中断未处理显示红点（优先于蓝点）
      expect(h.dots.dot(sid)).toBe('error');
    }
  });
});

describe('单会话切换账号与 resetAll 暂存保留', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-acct-switch-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeMockAccounts(initial?: { valid?: string[] }) {
    const valid = new Set(initial?.valid ?? ['default', 'acc-b', 'acc-c']);
    const bindings = new Map<string, string>();
    const active = 'default';
    const api: SessionAccounts & {
      valid: Set<string>;
      bindings: Map<string, string>;
    } = {
      valid,
      bindings,
      resolve: (sid) => {
        const b = bindings.get(sid);
        if (b && valid.has(b)) return { id: b, dir: b === 'default' ? null : path.join(dir, b) };
        return { id: active, dir: null };
      },
      prepare: () => {},
      boundAccount: (sid) => {
        const b = bindings.get(sid);
        return b && valid.has(b) ? b : null;
      },
      validateTarget: (id) => {
        if (!valid.has(id)) return { ok: false, code: 404, error: '账号不存在' };
        return { ok: true, dir: id === 'default' ? null : path.join(dir, id) };
      },
    };
    return api;
  }

  it('正常切换：tool-boundary 停下、切号写绑定、落盘 switchLog、以账号续接文案续跑', async () => {
    const T_NOW = 1_700_000_500_000;
    const acc = makeMockAccounts();
    const events: AccountSwitchEvent[] = [];
    const h = makeFakeHarness(dir, {
      accounts: acc,
      onAccountSwitch: (ev) => events.push(ev),
      now: () => T_NOW,
    });

    await h.manager.coordinator.recovery.startRecovery();
    const { r } = h.startSession(SID1, '干活', true);
    // 进入 tool-running
    r.toPhase('tool-running', 'tu-1');

    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    await new Promise((res) => setImmediate(res));

    expect(h.manager.pendingAccountSwitch(SID1)).toEqual({ to: 'acc-b', since: T_NOW });
    expect(events).toEqual([
      { sessionId: SID1, state: 'waiting', from: 'default', to: 'acc-b', phase: 'tool-running' },
    ]);

    // 排空期间来一条新消息应进信箱暂存
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, isNew: false, text: '补充要求', id: MSG1 });
    expect(h.mailbox.entries(SID1).map((m) => m.id)).toEqual([MSG1]);

    // 工具完成触发 PostToolUse → tool-boundary
    r.finish({ drainStopped: true });

    const res = await switchP;
    expect(res).toEqual({ ok: true });
    expect(h.manager.pendingAccountSwitch(SID1)).toBeNull();
    expect(acc.boundAccount!(SID1)).toBe('acc-b');

    // 新会话进程用 acc-b 启动，先发续接说明，再送出暂存消息
    await tick();
    const next = h.last(SID1);
    expect(h.mailbox.holdReasons(SID1)).toEqual([]);
    expect(next).not.toBe(r);
    expect(next.accountId).toBe('acc-b');
    expect(next.sends.map(m => m.text)).toEqual(['执行账号已切换，从中断处继续。']);
    next.finish();
    await h.mailbox.whenIdle(SID1);
    expect(next.sends.map((m) => m.text)).toEqual(['执行账号已切换，从中断处继续。', '补充要求']);

    // 事件与落盘日志
    expect(events).toEqual([
      { sessionId: SID1, state: 'waiting', from: 'default', to: 'acc-b', phase: 'tool-running' },
      { sessionId: SID1, state: 'done', from: 'default', to: 'acc-b', forced: false },
    ]);
    const log = new AccountSwitchLog(dir);
    expect(log.read(SID1)).toEqual([
      { sessionId: SID1, at: T_NOW, from: 'default', to: 'acc-b', forced: false },
    ]);
  });

  it('取消切换：等待阶段 cancelSessionSwitch 返回 409 并放行暂存消息到原账号', async () => {
    const acc = makeMockAccounts();
    const events: AccountSwitchEvent[] = [];
    const h = makeFakeHarness(dir, { accounts: acc, onAccountSwitch: (ev) => events.push(ev) });

    const { r } = h.startSession(SID1, '干活');
    r.toPhase('tool-running', 'tu-c1');

    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    await new Promise((res) => setImmediate(res));

    // 排空期间发消息进暂存
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, isNew: false, text: '取消后应放行', id: MSG1 });
    expect(h.mailbox.entries(SID1).map((m) => m.id)).toEqual([MSG1]);

    // 取消切换
    expect(h.manager.cancelSessionSwitch(SID1)).toBe(true);
    const res = await switchP;
    expect(res).toMatchObject({ ok: false, code: 409 });
    expect(acc.boundAccount!(SID1)).toBe('default');
    expect(events.map((e) => e.state)).toEqual(['waiting', 'cancelled']);

    // 原进程仍存活，本轮结束后暂存消息放行到原账号
    r.finish();
    await h.mailbox.whenIdle(SID1);
    await tick();
    expect(h.last(SID1)).toBe(r);
    expect(begun(r).map((e) => e.text)).toContain('取消后应放行');
  });

  it('强制切换：等待阶段 forceSessionSwitch 立即强停，按 tool-running 续接并记 forced:true', async () => {
    const T_NOW = 1_700_000_600_000;
    const acc = makeMockAccounts();
    const events: AccountSwitchEvent[] = [];
    const h = makeFakeHarness(dir, {
      accounts: acc,
      onAccountSwitch: (ev) => events.push(ev),
      now: () => T_NOW,
    });

    await h.manager.coordinator.recovery.startRecovery();
    const { r } = h.startSession(SID1, '干活', true);
    r.toPhase('tool-running', 'tu-f1');

    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    await new Promise((res) => setImmediate(res));

    expect(h.manager.forceSessionSwitch(SID1)).toBe(true);
    const res = await switchP;
    expect(res).toEqual({ ok: true });
    expect(events.at(-1)).toMatchObject({ state: 'done', forced: true });

    await tick();
    expect(h.mailbox.holdReasons(SID1)).toEqual([]);
    expect(h.last(SID1).sends.map((m) => m.text)).toEqual([
      '执行账号已切换，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。',
    ]);

    const log = new AccountSwitchLog(dir);
    expect(log.read(SID1)[0]?.forced).toBe(true);
  });

  it('仅有原生压缩、无运行器时换号仍等压缩结束', async () => {
    const accounts = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts });
    h.manager['compression'].apply(SID1, { phase: 'compact', origin: 'native', startedAt: 1 });
    const c = h.manager.coordinator;
    const decision = c.admit(SID1, 'switch-account');
    expect(c.admit(SID1, 'send').action).toBe('allow');
    expect(c.admit(SID1, 'compact').action).toBe('reject');
    const task = h.manager.switchSessionAccount(SID1, 'acc-b');
    await tick();
    const early = accounts.boundAccount!(SID1);
    h.manager['compression'].apply(SID1, { phase: 'done', origin: 'native', startedAt: 1 });
    expect(await task).toEqual({ ok: true });
    expect(early).not.toBe('acc-b');
    expect(decision.action).toBe('wait');
    expect(accounts.boundAccount!(SID1)).toBe('acc-b');
  });

  it('同账号直接写绑定不排空；并发同会话同 target 复用 Promise、不同 target 返回 409', async () => {
    const acc = makeMockAccounts();
    const events: AccountSwitchEvent[] = [];
    const h = makeFakeHarness(dir, { accounts: acc, onAccountSwitch: (ev) => events.push(ev) });

    const { r } = h.startSession(SID1, '干活');
    // 同账号 default 直接写 pin，不排空也不发事件
    const sameRes = await h.manager.switchSessionAccount(SID1, 'default');
    expect(sameRes).toEqual({ ok: true });
    expect(acc.boundAccount!(SID1)).toBe('default');
    expect(events).toEqual([]);
    expect(h.last(SID1)).toBe(r);

    // 发起到 acc-b 的切换（挂在 tool-running 等待）
    r.toPhase('tool-running', 'tu-cc');
    const p1 = h.manager.switchSessionAccount(SID1, 'acc-b');
    const p2 = h.manager.switchSessionAccount(SID1, 'acc-b');
    expect(p2).toBe(p1);

    // 不同 target 返回 409
    const diff = await h.manager.switchSessionAccount(SID1, 'acc-c');
    expect(diff).toMatchObject({ ok: false, code: 409 });

    // 收尾
    h.manager.cancelSessionSwitch(SID1);
    expect(await p1).toMatchObject({ ok: false, code: 409 });
  });

  it('失败回滚：排空期间目标账号被删返回 410，发射 failed 并保留放行暂存消息', async () => {
    const acc = makeMockAccounts();
    const events: AccountSwitchEvent[] = [];
    const h = makeFakeHarness(dir, { accounts: acc, onAccountSwitch: (ev) => events.push(ev) });

    const { r } = h.startSession(SID1, '干活');
    r.toPhase('tool-running', 'tu-rm');

    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    await new Promise((res) => setImmediate(res));

    // 排空期间发消息进暂存，同时删除目标账号
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, isNew: false, text: '别丢这条消息', id: MSG1 });
    acc.valid.delete('acc-b');

    // 工具结束触发 tool-boundary
    r.finish({ drainStopped: true });

    const res = await switchP;
    expect(res).toMatchObject({ ok: false, code: 410 });
    expect(events.map((e) => e.state)).toEqual(['waiting', 'failed']);
    expect(acc.boundAccount!(SID1)).toBe('default');

    // 暂存消息已放行到原账号（没丢失）
    await tick();
    expect(begun(h.last(SID1)).map((e) => e.text)).toContain('别丢这条消息');
  });

  it('排空后复验失败清掉已写的换号意图，重启不再接管', async () => {
    const accounts = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts });
    const { r } = h.startSession(SID1, '干活', true);
    const store = h.manager['dual'].local.store;
    await h.manager.coordinator.recovery.startRecovery();
    r.toPhase('tool-running', 'tu-lost');
    const task = h.manager.switchSessionAccount(SID1, 'acc-b');
    expect(store.intents('switch', SID1)[0]?.step).toBe('drain');
    accounts.valid.delete('acc-b');
    r.finish({ drainStopped: true });
    expect(await task).toMatchObject({ ok: false, code: 410 });
    expect(store.intents('switch', SID1)).toEqual([]);
  });

  it('waiting-user 切换：停旧进程写绑定但不续跑，避免重复一轮', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc });

    const { r } = h.startSession(SID1, '问我');
    ask(r);
    expect(r.phase).toBe('waiting-user');

    const res = await h.manager.switchSessionAccount(SID1, 'acc-b');
    expect(res).toEqual({ ok: true });
    expect(acc.boundAccount!(SID1)).toBe('acc-b');
    // 旧进程已退出，且没有拉起新进程发续接消息
    expect((h.manager as any).runners.has(SID1)).toBe(false);
  });

  it('跨账号受理同步发 waiting，目录查不到只补一次 failed', async () => {
    const events: string[] = [];
    const h = makeFakeHarness(dir, { accounts: makeMockAccounts(), findCwd: async () => null,
      onAccountSwitch: event => events.push(event.state) });
    const task = h.manager.switchSessionAccount(SID1, 'acc-b');
    const first = events.slice();
    expect(await task).toMatchObject({ ok: false, code: 404 });
    expect(first).toEqual(['waiting']);
    expect(events).toEqual(['waiting', 'failed']);
  });

  it('会话不存在返回 404，目标账号不存在返回 404', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc, findCwd: async () => null });

    expect(await h.manager.switchSessionAccount(SID1, 'no-acc')).toMatchObject({ ok: false, code: 404 });
    expect(await h.manager.switchSessionAccount(SID1, 'acc-b')).toMatchObject({ ok: false, code: 404 });
  });

  it('回合已答完、还在等后台任务时：安全点切换等任务跑完再切，不提前杀掉进程', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc });
    const { r } = h.startSession(SID1, '后台跑个任务');
    r.setWaiting({ tasks: [] } as unknown as WaitingDetail);
    expect(r.status).toBe('running');

    let settled = false;
    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    void switchP.then(() => { settled = true; });
    await new Promise((res) => setImmediate(res));

    // 超过 generating 宽限期也不强停：仍在等后台任务
    vi.advanceTimersByTime(25_000);
    await new Promise((res) => setImmediate(res));
    expect(settled).toBe(false);
    expect((h.manager as any).runners.get(SID1)).toBe(r);
    expect(acc.boundAccount!(SID1)).toBe('default');

    // 任务结束、处理完通知，这一轮结束才是安全点
    r.setWaiting(null);
    r.finish();
    vi.useRealTimers();
    expect(await switchP).toEqual({ ok: true });
    expect(acc.boundAccount!(SID1)).toBe('acc-b');
  });

  async function setupStoppedSession(h: ReturnType<typeof makeFakeHarness>) {
    const { r } = h.startSession(SID1, '只回复 ok');
    r.finish();
    expect(r.status).not.toBe('running');
    h.stops!.set(SID1, { kind: 'rate_limit', reason: '已达额度上限', attempts: 0, state: 'waiting', retryAt: Date.now() + 3_600_000, cwd: dir, at: Date.now() });
    return r;
  }

  it('因额度用尽停下的会话：换号不带 run 只改绑定、不重试原消息', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc, withStops: true });
    const r = await setupStoppedSession(h);
    expect(await h.manager.switchSessionAccount(SID1, 'acc-b')).toEqual({ ok: true });
    await tick();
    expect(acc.boundAccount!(SID1)).toBe('acc-b');
    // 空闲且没给 run：不起新进程、不发任何用户消息
    expect(h.last(SID1)).toBe(r);
    expect(r.sends.map((m) => m.text)).toEqual(['只回复 ok']);
    expect(h.stops!.get(SID1)?.state).toBe('waiting');
  });

  it('因额度用尽停下的会话：换号带 run:true 立即重试原消息', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc, withStops: true });
    const r = await setupStoppedSession(h);

    expect(await h.manager.switchSessionAccount(SID1, 'acc-b', { run: true })).toEqual({ ok: true });
    await tick();
    const next = h.last(SID1);
    expect(next).not.toBe(r);
    expect(next.sends).toHaveLength(1);
    expect(next.sends[0]!.text).toContain('自动重试');
    expect(h.stops!.get(SID1)?.state).toBe('retrying');
  });

  it('validateAccountSwitch：run:true 无停止记录 / 正在重试 / 会话执行中返回 400，目标账号不可用返回其 code', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc, withStops: true });
    const { r } = h.startSession(SID1, '干活');
    const waitingStop = { kind: 'rate_limit' as const, reason: 'x', attempts: 0, state: 'waiting' as const, retryAt: Date.now() + 60_000, cwd: dir, at: Date.now() };

    // 无停止记录
    expect(h.manager.validateAccountSwitch(SID1, 'acc-b', { run: true })).toMatchObject({ ok: false, code: 400 });
    expect(h.manager.validateAccountSwitch(SID1, 'acc-b')).toEqual({ ok: true });
    expect(h.manager.validateAccountSwitch(SID1, 'no-acc')).toMatchObject({ ok: false, code: 404 });

    // 有停止记录但会话仍在执行
    h.stops!.set(SID1, waitingStop);
    expect(r.status).toBe('running');
    expect(h.manager.validateAccountSwitch(SID1, 'acc-b', { run: true })).toMatchObject({ ok: false, code: 400 });

    // 空闲后可以；retrying 状态不可以
    r.finish();
    h.stops!.set(SID1, waitingStop);
    expect(h.manager.validateAccountSwitch(SID1, 'acc-b', { run: true })).toEqual({ ok: true });
    h.stops!.set(SID1, { ...waitingStop, attempts: 1, state: 'retrying' });
    expect(h.manager.validateAccountSwitch(SID1, 'acc-b', { run: true })).toMatchObject({ ok: false, code: 400 });
  });

  it('换号带 model/effort：写入会话配置并广播 session.config；model 在目标账号不可用返回 400', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc });
    h.startSession(SID1, '干活').r.finish();
    h.configs.set(SID1, CFG);
    h.client.msgs.length = 0;

    expect(await h.manager.switchSessionAccount(SID1, 'acc-b', { model: 'opus', effort: 'high' })).toEqual({ ok: true });
    expect(h.configs.get(SID1)).toMatchObject({ model: 'opus', effort: 'high' });
    expect(h.client.msgs).toContainEqual(
      expect.objectContaining({ t: 'session.config', sessionId: SID1, account: 'acc-b', config: expect.objectContaining({ model: 'opus', effort: 'high' }) }),
    );

    const bad = await h.manager.switchSessionAccount(SID1, 'acc-c', { model: 'glm-4.6' });
    expect(bad).toMatchObject({ ok: false, code: 400 });
    expect((bad as { error: string }).error).toContain('该账号不支持模型');
    expect(acc.boundAccount!(SID1)).toBe('acc-b');
  });

  it('retryCancel 重建 StopInfo 时保留 suggest / account / resetsAt', async () => {
    const h = makeFakeHarness(dir, { withStops: true });
    h.stops!.set(SID1, {
      kind: 'rate_limit',
      reason: '已达额度上限',
      cwd: dir,
      account: 'acc-a',
      suggest: { account: 'acc-b', remainPct: 70 },
      resetsAt: 2_000_000,
      attempts: 2,
      state: 'waiting',
      retryAt: Date.now() + 60_000,
      at: 1234,
    });
    h.manager.handle(h.client, { t: 'retry.cancel', sessionId: SID1 });
    expect(h.stops!.get(SID1)).toEqual({
      kind: 'rate_limit',
      reason: '已达额度上限',
      cwd: dir,
      account: 'acc-a',
      suggest: { account: 'acc-b', remainPct: 70 },
      resetsAt: 2_000_000,
      attempts: 2,
      state: 'stopped',
      at: 1234,
    });
  });

  it('resetAll 与 stopAccounts 不删除压缩暂存消息', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc });

    const { r: r1 } = h.startSession(SID1, 's1');
    acc.bindings.set(SID2, 'acc-b');
    const { r: r2 } = h.startSession(SID2, 's2');
    // 在信箱写入压缩暂存消息，两个会话都在压缩中
    await h.mailbox.hold(SID1, 'compact');
    await h.mailbox.hold(SID2, 'compact');
    await h.manager['sendInternal'](SID1, dir, '压缩暂存1', CFG, { msgId: MSG1, mode: 'next' });
    await h.manager['sendInternal'](SID2, dir, '压缩暂存2', CFG, { msgId: MSG2, mode: 'next' });
    r1.compress('compact');
    r2.compress('compact');

    await h.manager.stopAccounts((a) => a === r1.accountId, 1000);
    expect(h.mailbox.entries(SID1).map((m) => m.id)).toEqual([MSG1]);

    expect(r2.alive).toBe(true);
    await h.manager.resetAll(1000);
    expect(h.mailbox.entries(SID2).map((m) => m.id)).toEqual([MSG2]);
  });
});
