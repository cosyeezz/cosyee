import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { AccountSwitchLog } from './accounts/switchLog.js';
import { type AccountSwitchEvent, DRAIN_GENERATING_GRACE_MS, Manager, type SessionAccounts, resumePhaseOf, resumePromptText } from './claude/manager.js';
import { DRAIN_STOP_REASON, DRAIN_STOP_REASONS, Runner } from './claude/runner.js';
import { captureInputs } from './claude/startInputs.js';
import { QueueStore } from './claude/queueStore.js';
import { DrainController, type DrainDelegates, type DrainState } from './drain.js';
import { DotState } from './state.js';
import { StopStore } from './stops.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

const stores = new TestStores();

type Json = Record<string, any>;

const SID1 = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
const SID3 = '33333333-3333-4333-8333-333333333333';
const SID4 = '44444444-4444-4444-8444-444444444444';
const MSG1 = 'aaaa1111-1111-4111-8111-111111111111';
const MSG2 = 'aaaa2222-2222-4222-8222-222222222222';
const MSG3 = 'aaaa3333-3333-4333-8333-333333333333';
const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };

const initFrame = { type: 'system', subtype: 'init', tools: ['Bash', 'Read'] };
const resultOk = { type: 'result', subtype: 'success' };

function makeClient() {
  const msgs: any[] = [];
  return { send: (m: any) => msgs.push(m), msgs };
}

function makeFakeHarness(
  dir: string,
  opts?: {
    withStops?: boolean;
    now?: () => number;
    accounts?: SessionAccounts;
    onAccountSwitch?: (ev: AccountSwitchEvent) => void;
    findCwd?: (id: string) => Promise<string | null>;
  },
) {
  const store = stores.track(new StateStore(path.join(dir, 'state.json')));
  const dots = new DotState(store);
  const queues = new QueueStore(dir);
  const stops = opts?.withStops ? new StopStore(store, opts.now ? { now: opts.now } : undefined) : undefined;
  const cfgMap = new Map<string, SessionConfig>();
  const configs = {
    get: (id: string) => cfgMap.get(id) ?? null,
    set: (id: string, c: SessionConfig) => { cfgMap.set(id, { ...c }); },
  };
  const sessions = {
    findCwd: opts?.findCwd ?? (async () => dir),
    locate: async () => null,
    scan: async () => null,
  } as any;

  const writesBySession = new Map<string, Json[]>();
  const runnersBySession = new Map<string, Runner>();

  vi.spyOn(Runner.prototype, 'start').mockImplementation(function (this: any) {
    if (this.proc) return;
    const writes: Json[] = [];
    writesBySession.set(this.sessionId, writes);
    runnersBySession.set(this.sessionId, this);
    this.proc = {
      pid: undefined,
      stdin: {
        writable: true,
        destroyed: false,
        write: (s: string) => writes.push(JSON.parse(s)),
        end: () => {
          // 模拟 stdin 关闭后进程正常退出
          queueMicrotask(() => {
            if (!this.closed) this.onClose(0);
          });
        },
      },
    };
    this.closed = false;
    this.intentional = false;
    this.startBaseDeny = [];
    this._startSnapshot = { profileId: '', inputs: captureInputs(this.startInputSources()) };
    if (this.probeMode) {
      this._status = 'idle';
    } else {
      this.setStatus('starting');
    }
  });

  const manager = new Manager({
    dots,
    sessions,
    configs,
    queues,
    ...(opts?.accounts ? { accounts: opts.accounts } : {}),
    ...(opts?.onAccountSwitch ? { onAccountSwitch: opts.onAccountSwitch } : {}),
    ...(stops ? { stops } : {}),
    ...(opts?.now ? { now: opts.now } : {}),
    timings: { idleMs: 60_000, limboQuietMs: 5000, limboBusyMs: 30_000, interruptKillMs: 500, requestTimeoutMs: 1000 },
  });

  const client = makeClient();
  manager.addClient(client);

  const startSession = (sid: string, text = 'hello') => {
    manager.handle(client, { t: 'send', sessionId: sid, cwd: dir, text, config: CFG, id: '00000000-0000-4000-8000-000000000001', isNew: true });
    const r = runnersBySession.get(sid)!;
    const writes = writesBySession.get(sid)!;
    r.handleMessage(initFrame);
    return { r, writes };
  };

  return { store, dots, queues, stops, configs, manager, client, writesBySession, runnersBySession, startSession };
}

describe('DrainController 与主会话排空', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-drain-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('排空停止文案不含产品品牌名', () => {
    expect(DRAIN_STOP_REASON.toLowerCase()).not.toContain('cosyee');
  });

  it('空闲会话与等待用户回应会话立即就绪；空闲不写 inflight，等待用户保留 waiting-user', async () => {
    const h = makeFakeHarness(dir);
    // SID1：跑完一轮回到 idle
    const s1 = h.startSession(SID1, 'done');
    s1.r.handleMessage(resultOk);
    expect(s1.r.status).toBe('idle');
    expect(h.dots.getInflight(SID1)).toBeNull();

    // SID2：挂起 AskUserQuestion，进入 waiting-user
    const s2 = h.startSession(SID2, 'ask');
    s2.r.handleMessage({
      type: 'control_request',
      request_id: 'req-ask-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-ask-1',
        input: { questions: [{ question: '继续吗？', header: '确认', options: [{ label: '是', description: '继续' }], multiSelect: false }] },
      },
    });
    expect(s2.r.phase).toBe('waiting-user');
    expect(h.dots.getInflight(SID2)?.phase).toBe('waiting-user');

    const ctrl = new DrainController({ manager: h.manager });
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
    expect(h.manager.holdingForRestart).toBe(true);
    expect(ctrl.active).toBe(true);
    expect(ctrl.state.phase).toBe('drained');
  });

  it('工具执行中：等工具跑完，PostToolUse 回 continue:false + stopReason，本轮结束后记 drained 且结果 tool-boundary', async () => {
    const h = makeFakeHarness(dir);
    const { r, writes } = h.startSession(SID1, 'run tool');
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-bash-1', name: 'Bash', input: { command: 'echo hi' } }] },
    });
    expect(r.phase).toBe('tool-running');

    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 工具尚未结束，排空仍在进行
    expect(ctrl.state.phase).toBe('draining');
    expect(writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(false);

    // 工具执行完毕，CLI 回调 PostToolUse hook
    r.handleMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-bash-1', content: 'hi' }] },
    });
    r.handleMessage({
      type: 'control_request',
      request_id: 'hook-post-1',
      request: {
        subtype: 'hook_callback',
        callback_id: 'post-tool-notice',
        input: { tool_name: 'Bash', tool_use_id: 'tu-bash-1' },
      },
    });

    const postResp = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'hook-post-1');
    expect(postResp).toBeDefined();
    expect(postResp!.response.response.continue).toBe(false);
    expect(postResp!.response.response.stopReason).toBe(DRAIN_STOP_REASON);
    expect(String(postResp!.response.response.stopReason).toLowerCase()).not.toContain('cosyee');

    // CLI 按 continue:false 立即发 result 结束本轮
    r.handleMessage(resultOk);

    const report = await drainP;
    expect(report.timedOut).toBe(false);
    expect(report.sessions[SID1]).toBe('tool-boundary');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');
  });

  it('生成中调新工具：PreToolUse 回 deny + continue:false，新工具不执行，本轮结束记 drained 且结果 tool-boundary', async () => {
    const h = makeFakeHarness(dir);
    const { r, writes } = h.startSession(SID1, 'plan edits');
    expect(r.phase).toBe('generating');

    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 生成中模型尝试调用新工具 → CLI 触发 PreToolUse (tool-gate)
    r.handleMessage({
      type: 'control_request',
      request_id: 'hook-pre-1',
      request: {
        subtype: 'hook_callback',
        callback_id: 'tool-gate',
        input: { tool_name: 'Write', tool_input: { file_path: 'a.txt', content: 'x' } },
      },
    });

    const preResp = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'hook-pre-1');
    expect(preResp).toBeDefined();
    const body = preResp!.response.response;
    expect(body.continue).toBe(false);
    expect(body.stopReason).toBe(DRAIN_STOP_REASON);
    expect(body.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: DRAIN_STOP_REASON,
    });
    expect(JSON.stringify(body).toLowerCase()).not.toContain('cosyee');

    // CLI 拒绝工具并立即结束本轮
    r.handleMessage(resultOk);

    const report = await drainP;
    expect(report.timedOut).toBe(false);
    expect(report.sessions[SID1]).toBe('tool-boundary');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');
  });

  it('生成中纯文本回复：不打断，等 result 自然结束，结果 text-done 并记 drained', async () => {
    const h = makeFakeHarness(dir);
    const { r, writes } = h.startSession(SID1, 'explain');
    r.handleMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } } });

    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 不发 interrupt
    expect(writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(false);

    r.handleMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello world' }] } });
    r.handleMessage(resultOk);

    const report = await drainP;
    expect(report.timedOut).toBe(false);
    expect(report.sessions[SID1]).toBe('text-done');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');
  });

  it('limbo 续轮被压住（排队消息、已在 limbo、压缩请求、排空期间新消息/新会话均进 held）', async () => {
    const h = makeFakeHarness(dir);
    // SID1：运行中有排队消息，排空期间收到 result 不进入 limbo，直接收尾
    const s1 = h.startSession(SID1, 'turn1');
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'queued-msg', config: CFG, id: MSG1, isNew: false, mode: 'later' });
    expect(s1.r.queueItems().length).toBe(1);

    // SID2：已经收到 result 进入 limbo 等后台任务续轮；进入排空时应立即收尾
    const s2 = h.startSession(SID2, 'turn2');
    s2.r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'bg-1', task_type: 'local_agent' });
    s2.r.handleMessage(resultOk);
    expect(s2.r.status).toBe('running'); // 处于 limbo

    // SID3：本轮调用了 request_compaction，排空期间结束本轮不发 /compact
    const s3 = h.startSession(SID3, 'turn3');
    (s3.r as any).turnCompactRequested = true;
    (h.manager as any).advisorFor(SID3).request('focus');

    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 排空期间对全新会话 SID4 发消息：不启动进程，落盘为 held(restart)
    h.manager.handle(h.client, { t: 'send', sessionId: SID4, cwd: dir, text: 'new-session-msg', config: CFG, id: MSG2, isNew: true });
    expect(h.runnersBySession.has(SID4)).toBe(false);
    expect(h.queues.read(SID4)).toMatchObject([{ id: MSG2, text: 'new-session-msg', state: 'held', heldReason: 'restart' }]);

    // SID1 收到 result → 不进 limbo，直接结束
    s1.r.handleMessage(resultOk);
    // SID3 收到 result → 不发 /compact
    s3.r.handleMessage(resultOk);

    const report = await drainP;
    expect(report.timedOut).toBe(false);
    expect(report.sessions[SID1]).toBe('text-done');
    expect(report.sessions[SID2]).toBe('text-done');
    expect(report.sessions[SID3]).toBe('text-done');
    expect(s1.r.status).toBe('idle');
    expect(s2.r.status).toBe('idle');
    expect(s3.r.status).toBe('idle');
    // SID3 未启动 compactFlow
    expect((h.manager as any).compactFlows.has(SID3)).toBe(false);
    // SID1 的排队消息仍保留在持久化队列中待重启后投递
    expect(h.queues.read(SID1).some((m) => m.id === MSG1 && m.state === 'pending')).toBe(true);
  });

  it('超时：发送 interrupt，按当时 phase（tool-running / generating）记 inflight，结果 forced 且 timedOut=true', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);

    // SID1：卡在工具执行中
    const s1 = h.startSession(SID1, 'stuck-tool');
    s1.r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-slow-1', name: 'Bash', input: { command: 'sleep 999' } }] },
    });
    expect(s1.r.phase).toBe('tool-running');

    // SID2：卡在生成中
    const s2 = h.startSession(SID2, 'stuck-gen');
    expect(s2.r.phase).toBe('generating');

    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 200 });

    await vi.advanceTimersByTimeAsync(200);
    const report = await drainP;

    expect(report.timedOut).toBe(true);
    expect(report.sessions).toEqual({
      [SID1]: 'forced',
      [SID2]: 'forced',
    });
    expect(s1.writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(true);
    expect(s2.writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(true);
    expect(h.dots.getInflight(SID1)).toMatchObject({ phase: 'tool-running', toolUseId: 'tu-slow-1' });
    expect(h.dots.getInflight(SID2)?.phase).toBe('generating');

    // 即使随后 CLI 响应 interrupt 发了 result，也不应清除超时记下的 inflight
    s1.r.handleMessage(resultOk);
    s2.r.handleMessage(resultOk);
    expect(h.dots.getInflight(SID1)).toMatchObject({ phase: 'tool-running', toolUseId: 'tu-slow-1' });
    expect(h.dots.getInflight(SID2)?.phase).toBe('generating');
  });

  it('生成中宽限期：generating 会话超过 DRAIN_GENERATING_GRACE_MS 后立刻强停并记 generating，不等总超时', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);
    const { r, writes } = h.startSession(SID1, 'long-text');
    expect(r.phase).toBe('generating');

    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 180_000 });

    // 未超过宽限期：不发 interrupt，仍在排空中
    await vi.advanceTimersByTimeAsync(DRAIN_GENERATING_GRACE_MS - 1);
    expect(ctrl.state.phase).toBe('draining');
    expect(writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(false);

    // 到达宽限期：立即强停，记 inflight 为 generating，结果 forced 且未触发总超时
    await vi.advanceTimersByTimeAsync(1);
    const report = await drainP;

    expect(report.timedOut).toBe(false);
    expect(report.sessions).toEqual({ [SID1]: 'forced' });
    expect(writes.filter((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toHaveLength(1);
    expect(h.dots.getInflight(SID1)?.phase).toBe('generating');

    // 随后 CLI 返回 result 也不应清除强停记下的 inflight
    r.handleMessage(resultOk);
    expect(h.dots.getInflight(SID1)?.phase).toBe('generating');
  });

  it('生成中宽限期：tool-running 会话在宽限期不被强停；宽限期后转为 generating 时被强停', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);
    const { r, writes } = h.startSession(SID1, 'long-tool');
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-long-1', name: 'Bash', input: { command: 'sleep 30' } }] },
    });
    expect(r.phase).toBe('tool-running');

    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 180_000 });

    // 超过宽限期仍处于 tool-running：继续等待，不发 interrupt
    await vi.advanceTimersByTimeAsync(DRAIN_GENERATING_GRACE_MS + 5_000);
    expect(ctrl.state.phase).toBe('draining');
    expect(writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(false);
    expect(h.dots.getInflight(SID1)).toMatchObject({ phase: 'tool-running', toolUseId: 'tu-long-1' });

    // 工具跑完但未在边界停下，继续进入 generating 阶段
    r.handleMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-long-1', content: 'done' }] },
    });
    r.handleMessage({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'continuing...' } },
    });
    expect(r.phase).toBe('generating');

    // 宽限期已过，轮询检查到转为 generating 后立即强停
    await vi.advanceTimersByTimeAsync(1_000);
    const report = await drainP;

    expect(report.timedOut).toBe(false);
    expect(report.sessions).toEqual({ [SID1]: 'forced' });
    expect(writes.filter((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toHaveLength(1);
    expect(h.dots.getInflight(SID1)?.phase).toBe('generating');
  });

  it('生成中宽限期：宽限期内正常停下的会话不会被重复处理或误强停', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);

    const s1 = h.startSession(SID1, 'quick-text');
    expect(s1.r.phase).toBe('generating');

    const s2 = h.startSession(SID2, 'slow-tool');
    s2.r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-slow-2', name: 'Bash', input: { command: 'sleep 30' } }] },
    });
    expect(s2.r.phase).toBe('tool-running');

    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 180_000 });

    // SID1 在宽限期内正常结束
    await vi.advanceTimersByTimeAsync(5_000);
    s1.r.handleMessage(resultOk);
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // 推进超过宽限期：SID1 不应被再次处理或强停，SID2（tool-running）也不应被强停
    await vi.advanceTimersByTimeAsync(DRAIN_GENERATING_GRACE_MS);
    expect(ctrl.state.phase).toBe('draining');
    expect(s1.writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(false);
    expect(s2.writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(false);
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // SID2 在工具边界正常停下
    s2.r.handleMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-slow-2', content: 'ok' }] },
    });
    s2.r.handleMessage({
      type: 'control_request',
      request_id: 'hook-post-slow-2',
      request: {
        subtype: 'hook_callback',
        callback_id: 'post-tool-notice',
        input: { tool_name: 'Bash', tool_use_id: 'tu-slow-2' },
      },
    });
    s2.r.handleMessage(resultOk);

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
    const { r } = h.startSession(SID1, 'work');
    const ctrl = new DrainController({ manager: h.manager });
    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });
    r.handleMessage(resultOk);
    const report = await drainP;
    expect(report.sessions[SID1]).toBe('text-done');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // 关闭服务：stdin.end() 触发 onClose(0)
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
    const ctrl = new DrainController({ manager: h.manager, delegates });
    ctrl.onChange((s) => states.push(s));

    const drainP = ctrl.begin('rebuild', { timeoutMs: 5000 });
    expect(ctrl.active).toBe(true);
    expect(h.manager.holdingForRestart).toBe(true);

    // 排空期间 SID1 收到一条用户消息 → 暂存为 held(restart)
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'after-cancel', config: CFG, id: MSG3, isNew: false });
    expect(h.queues.read(SID1)).toMatchObject([{ id: MSG3, text: 'after-cancel', state: 'held', heldReason: 'restart' }]);

    // SID1 本轮结束写入 drained，此时委派仍在排空中
    r.handleMessage(resultOk);
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // 放弃排空
    ctrl.cancel();
    const report = await drainP;

    expect(report.cancelled).toBe(true);
    expect(ctrl.active).toBe(false);
    expect(ctrl.state.phase).toBe('idle');
    expect(h.manager.holdingForRestart).toBe(false);
    expect(r.draining).toBe(false);
    expect(delegates.cancelDrain).toHaveBeenCalledTimes(1);
    // drained inflight 已清除（随后 held 消息被放行重新开轮，进入 generating）
    await new Promise((res) => setTimeout(res, 20));
    expect(h.dots.getInflight(SID1)?.phase).not.toBe('drained');
    // held(restart) 消息已被放行写入 stdin
    const writes = h.writesBySession.get(SID1)!;
    expect(writes.some((w) => w.type === 'user' && w.uuid === MSG3)).toBe(true);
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

    const ctrl = new DrainController({ manager: h.manager, delegates, now: () => nowVal });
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
    const h = makeFakeHarness(dir);
    const { r, writes } = h.startSession(SID1, 'delegate-host');
    r.handleMessage(resultOk);

    const ctrl = new DrainController({ manager: h.manager });
    await ctrl.begin('rebuild', { timeoutMs: 5000 });

    // 模拟一个后台委派完成通知在排空期间到达：deliverNotification 应被拦截，不注入
    const jobs = (h.manager as any).jobsFor(SID1);
    const fakeNotification = {
      conversationId: 'conv-d1',
      toolUseId: 'tu-del-1',
      status: 'done' as const,
      description: 'check',
      result: 'all good',
    };
    jobs.pending.push({ n: fakeNotification, fromRestart: false });
    const deliveredDuringDrain = await (h.manager as any).deliverNotification(SID1, fakeNotification, { allowSpawn: true });
    expect(deliveredDuringDrain).toBe(false);
    const userWritesBefore = writes.filter((w) => w.type === 'user').length;

    // 放弃排空后，待送达委派通知被自动放行注入
    ctrl.cancel();
    await new Promise((res) => setTimeout(res, 20));
    const userWritesAfter = writes.filter((w) => w.type === 'user').length;
    expect(userWritesAfter).toBe(userWritesBefore + 1);
    expect(jobs.pendingNotifications().length).toBe(0);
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

  it('排空停止文案参数化：account 与 restart 文案均不含产品品牌名，PreToolUse/PostToolUse 返回对应理由', async () => {
    expect(DRAIN_STOP_REASONS.restart).toBe(DRAIN_STOP_REASON);
    expect(DRAIN_STOP_REASONS.account).not.toBe(DRAIN_STOP_REASON);
    expect(DRAIN_STOP_REASONS.account.toLowerCase()).not.toContain('cosyee');
    expect(DRAIN_STOP_REASONS.restart.toLowerCase()).not.toContain('cosyee');

    const h = makeFakeHarness(dir);
    // SID1：reason='account' 触发 PreToolUse
    const s1 = h.startSession(SID1, 'account-pre');
    const p1 = h.manager.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });
    s1.r.handleMessage({
      type: 'control_request',
      request_id: 'hook-pre-acc',
      request: {
        subtype: 'hook_callback',
        callback_id: 'tool-gate',
        input: { tool_name: 'Write', tool_input: { file_path: 'a.txt', content: 'x' } },
      },
    });
    const preResp = s1.writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'hook-pre-acc');
    expect(preResp!.response.response).toMatchObject({
      continue: false,
      stopReason: DRAIN_STOP_REASONS.account,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: DRAIN_STOP_REASONS.account,
      },
    });
    s1.r.handleMessage(resultOk);
    expect(await p1).toBe('tool-boundary');

    // SID2：reason='account' 触发 PostToolUse
    const s2 = h.startSession(SID2, 'account-post');
    s2.r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-acc-1', name: 'Bash', input: { command: 'echo 1' } }] },
    });
    const p2 = h.manager.drainSession(SID2, { reason: 'account', timeoutMs: 5000 });
    s2.r.handleMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-acc-1', content: '1' }] },
    });
    s2.r.handleMessage({
      type: 'control_request',
      request_id: 'hook-post-acc',
      request: {
        subtype: 'hook_callback',
        callback_id: 'post-tool-notice',
        input: { tool_name: 'Bash', tool_use_id: 'tu-acc-1' },
      },
    });
    const postResp = s2.writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'hook-post-acc');
    expect(postResp!.response.response).toMatchObject({
      continue: false,
      stopReason: DRAIN_STOP_REASONS.account,
    });
    s2.r.handleMessage(resultOk);
    expect(await p2).toBe('tool-boundary');
  });

  it('drainSession 只影响目标会话：另一会话照常发送且不暂存，cancelSessionDrain 后仅放行目标会话', async () => {
    const h = makeFakeHarness(dir);
    const s1 = h.startSession(SID1, 'turn-s1');
    const s2 = h.startSession(SID2, 'turn-s2');

    const drainP = h.manager.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });

    // 全局标记不受影响
    expect(h.manager.draining).toBe(false);
    expect(h.manager.holdingForRestart).toBe(false);
    expect(s1.r.draining).toBe(true);
    expect(s1.r.holdingForRestart).toBe(true);
    expect(s2.r.draining).toBe(false);
    expect(s2.r.holdingForRestart).toBe(false);

    // 排空期间发给 SID1 的消息被暂存为 held(restart)，不写 stdin
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'held-for-s1', config: CFG, id: MSG1, isNew: false });
    expect(h.queues.read(SID1)).toMatchObject([{ id: MSG1, text: 'held-for-s1', state: 'held', heldReason: 'restart' }]);
    expect(s1.writes.some((w) => w.type === 'user' && w.uuid === MSG1)).toBe(false);

    // 发给 SID2 的消息照常写入 stdin，不暂存
    h.manager.handle(h.client, { t: 'send', sessionId: SID2, cwd: dir, text: 'live-for-s2', config: CFG, id: MSG2, isNew: false });
    await new Promise((res) => setTimeout(res, 10));
    expect(s2.writes.some((w) => w.type === 'user' && w.uuid === MSG2)).toBe(true);
    expect(h.queues.read(SID2).some((m) => m.id === MSG2 && m.state === 'held')).toBe(false);

    // 全新会话 SID3 照常启动并写入 stdin
    h.manager.handle(h.client, { t: 'send', sessionId: SID3, cwd: dir, text: 'live-for-s3', config: CFG, id: MSG3, isNew: true });
    expect(h.runnersBySession.has(SID3)).toBe(true);
    expect(h.queues.read(SID3)).toEqual([]);

    // SID2 触发 PreToolUse 不受 SID1 排空影响
    s2.r.handleMessage({
      type: 'control_request',
      request_id: 'hook-pre-s2',
      request: {
        subtype: 'hook_callback',
        callback_id: 'tool-gate',
        input: { tool_name: 'Bash', tool_input: { command: 'ls' } },
      },
    });
    const s2Pre = s2.writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'hook-pre-s2');
    expect(s2Pre!.response.response.continue).toBeUndefined();

    // SID1 自然结束本轮
    s1.r.handleMessage(resultOk);
    expect(await drainP).toBe('text-done');
    expect(h.dots.getInflight(SID1)?.phase).toBe('drained');

    // cancelSessionDrain(SID1) 清掉 SID1 的排空状态并放行暂存消息
    h.manager.cancelSessionDrain(SID1);
    expect(s1.r.draining).toBe(false);
    expect(s1.r.holdingForRestart).toBe(false);
    await new Promise((res) => setTimeout(res, 20));
    expect(s1.writes.some((w) => w.type === 'user' && w.uuid === MSG1)).toBe(true);
    expect(h.queues.read(SID1)).toEqual([]);
  });

  it('各 outcome：idle / waiting-user / text-done / forced（force:true 与超时）', async () => {
    vi.useFakeTimers();
    const h = makeFakeHarness(dir);

    // 1. idle（无 runner 与空闲 runner）
    expect(await h.manager.drainSession(SID4, { reason: 'account' })).toBe('idle');
    expect(h.dots.getInflight(SID4)).toBeNull();
    h.manager.cancelSessionDrain(SID4);

    const s1 = h.startSession(SID1, 'done');
    s1.r.handleMessage(resultOk);
    expect(await h.manager.drainSession(SID1, { reason: 'account' })).toBe('idle');
    expect(h.dots.getInflight(SID1)).toBeNull();
    h.manager.cancelSessionDrain(SID1);

    // 2. waiting-user
    const s2 = h.startSession(SID2, 'ask');
    s2.r.handleMessage({
      type: 'control_request',
      request_id: 'req-ask-s2',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-ask-s2',
        input: { questions: [{ question: '继续？', header: '确认', options: [{ label: '是', description: '继续' }], multiSelect: false }] },
      },
    });
    expect(await h.manager.drainSession(SID2, { reason: 'account' })).toBe('waiting-user');
    expect(h.dots.getInflight(SID2)?.phase).toBe('waiting-user');
    h.manager.cancelSessionDrain(SID2);

    // 3. force: true 立即 interrupt 并返回 forced
    const s3 = h.startSession(SID3, 'force-me');
    s3.r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-force-1', name: 'Bash', input: { command: 'sleep 10' } }] },
    });
    expect(await h.manager.drainSession(SID3, { reason: 'account', force: true })).toBe('forced');
    expect(s3.writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(true);
    expect(h.dots.getInflight(SID3)).toMatchObject({ phase: 'tool-running', toolUseId: 'tu-force-1' });
    h.manager.cancelSessionDrain(SID3);

    // 4. 超时 forced
    const s4 = h.startSession(SID4, 'timeout-me');
    const timeoutP = h.manager.drainSession(SID4, { reason: 'account', timeoutMs: 200 });
    await vi.advanceTimersByTimeAsync(200);
    expect(await timeoutP).toBe('forced');
    expect(s4.writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'interrupt')).toBe(true);
    expect(h.dots.getInflight(SID4)?.phase).toBe('generating');
  });

  it('排空开始时（钩子停止/result 前）立即对已写 stdin 的 next/later 消息发 cancel_async_message 并回到暂存，排空期间新消息不写 stdin', async () => {
    const h = makeFakeHarness(dir);
    const { r, writes } = h.startSession(SID1, 'turn-tool');
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-drain-1', name: 'Bash', input: { command: 'sleep 1' } }] },
    });
    expect(r.phase).toBe('tool-running');

    // 执行中发两条排队消息：MSG1(next) 与 MSG2(later)，等待 queueWrite 真正写入 stdin
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'steering-next', config: CFG, id: MSG1, isNew: false, mode: 'next' });
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'followup-later', config: CFG, id: MSG2, isNew: false, mode: 'later' });
    await new Promise((res) => setTimeout(res, 10));

    expect(writes.some((w) => w.type === 'user' && w.uuid === MSG1 && w.priority === 'next')).toBe(true);
    expect(writes.some((w) => w.type === 'user' && w.uuid === MSG2 && w.priority === 'later')).toBe(true);

    // 发起会话级排空：此时工具尚未结束、尚未收到任何 hook 或 result
    const drainP = h.manager.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });

    // 排空开始瞬间就必须立刻发 cancel_async_message 并把两条消息转入 queueStore 暂存
    const cancelledUuids = writes
      .filter((w) => w.type === 'control_request' && w.request?.subtype === 'cancel_async_message')
      .map((w) => w.request.message_uuid);
    expect(cancelledUuids).toEqual([MSG1, MSG2]);
    expect(h.queues.read(SID1)).toMatchObject([
      { id: MSG1, text: 'steering-next', mode: 'next', state: 'held', heldReason: 'restart' },
      { id: MSG2, text: 'followup-later', mode: 'later', state: 'held', heldReason: 'restart' },
    ]);

    // 排空期间新来的消息 MSG3 只进 queueStore 暂存，绝不写 stdin
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'during-drain', config: CFG, id: MSG3, isNew: false, mode: 'next' });
    await new Promise((res) => setTimeout(res, 10));
    expect(writes.some((w) => w.type === 'user' && w.uuid === MSG3)).toBe(false);
    expect(h.queues.read(SID1)).toMatchObject([
      { id: MSG1, state: 'held', heldReason: 'restart' },
      { id: MSG2, state: 'held', heldReason: 'restart' },
      { id: MSG3, text: 'during-drain', state: 'held', heldReason: 'restart' },
    ]);

    // CLI 对取消的排队消息回发 cancelled 帧，不应删掉 queueStore 里的暂存条目
    r.handleMessage({ type: 'command_lifecycle', command_uuid: MSG1, state: 'cancelled' });
    r.handleMessage({ type: 'command_lifecycle', command_uuid: MSG2, state: 'cancelled' });
    expect(h.queues.read(SID1).map((m) => m.id)).toEqual([MSG1, MSG2, MSG3]);

    // 随后工具结束 → PostToolUse 返回 continue:false → result 收尾
    r.handleMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-drain-1', content: 'ok' }] } });
    r.handleMessage({
      type: 'control_request',
      request_id: 'hook-post-cancel-test',
      request: { subtype: 'hook_callback', callback_id: 'post-tool-notice', input: { tool_name: 'Bash', tool_use_id: 'tu-drain-1' } },
    });
    r.handleMessage(resultOk);
    expect(await drainP).toBe('tool-boundary');

    // 旧进程退出后取消排空，三条消息按序在新进程上补投
    await h.manager.awaitRunnerExit(SID1, 1000);
    h.manager.cancelSessionDrain(SID1);
    await new Promise((res) => setTimeout(res, 20));
    const newWrites = h.writesBySession.get(SID1)!;
    const deliveredUuids = newWrites.filter((w) => w.type === 'user').map((w) => w.uuid);
    expect(deliveredUuids).toEqual([MSG1, MSG2, MSG3]);
    // MSG1 开新轮移出队列；MSG2、MSG3 已从 held(restart) 转为新进程的 pending 排队状态
    expect(h.queues.read(SID1)).toMatchObject([
      { id: MSG2, state: 'pending' },
      { id: MSG3, state: 'pending' },
    ]);
  });

  it('会话级排空撤回不误伤已开始执行的消息；退出旧进程后取消排空可重新投递未处理消息', async () => {
    const h = makeFakeHarness(dir);
    const { r, writes } = h.startSession(SID1, 'turn1');
    const s2 = h.startSession(SID2, 'other');

    // 执行中发两条排队消息：MSG1 未处理，MSG2 模拟已回显开始
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'unprocessed-msg', config: CFG, id: MSG1, isNew: false, mode: 'later' });
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: 'started-msg', config: CFG, id: MSG2, isNew: false, mode: 'next' });
    await new Promise((res) => setTimeout(res, 10));
    // MSG2 收到 user 回显，标记为已开始
    r.handleMessage({ type: 'user', isReplay: true, uuid: MSG2, message: { content: 'started-msg' } });

    expect(h.queues.read(SID1).find((m) => m.id === MSG1)?.state).toBe('pending');
    expect(h.queues.read(SID1).find((m) => m.id === MSG2)?.state).toBe('started');

    // 开始会话级排空：MSG1 立即撤回并发 cancel_async_message；已开始的 MSG2 不发 cancel
    const drainP = h.manager.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });
    expect(
      writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'cancel_async_message' && w.request?.message_uuid === MSG1),
    ).toBe(true);
    expect(
      writes.some((w) => w.type === 'control_request' && w.request?.subtype === 'cancel_async_message' && w.request?.message_uuid === MSG2),
    ).toBe(false);

    r.handleMessage(resultOk);
    expect(await drainP).toBe('text-done');

    // MSG1 已撤回为 held(restart)；MSG2 已被 finishTurn 清除
    expect(h.queues.read(SID1)).toMatchObject([{ id: MSG1, text: 'unprocessed-msg', state: 'held', heldReason: 'restart' }]);

    // 迟到的 cancelled 帧不会误删已撤回的 held(restart) 消息
    r.handleMessage({ type: 'command_lifecycle', command_uuid: MSG1, state: 'cancelled' });
    expect(h.queues.read(SID1)).toMatchObject([{ id: MSG1, text: 'unprocessed-msg', state: 'held', heldReason: 'restart' }]);

    // awaitRunnerExit 关闭并等待 SID1 旧进程退出，不影响 SID2
    await h.manager.awaitRunnerExit(SID1, 1000);
    expect(r.exited).toBe(true);
    expect((h.manager as any).runners.has(SID1)).toBe(false);
    expect(s2.r.alive).toBe(true);

    // 取消单会话排空后，撤回的 MSG1 自动拉起新进程并投递
    h.manager.cancelSessionDrain(SID1);
    await new Promise((res) => setTimeout(res, 20));
    const newRunner = h.runnersBySession.get(SID1)!;
    expect(newRunner).not.toBe(r);
    const newWrites = h.writesBySession.get(SID1)!;
    expect(newWrites.some((w) => w.type === 'user' && w.uuid === MSG1)).toBe(true);
    expect(h.queues.read(SID1)).toEqual([]);
  });

  it('全局 drainSessions 与单会话排空共存回归：全局取消不误伤独立进行中的单会话排空', async () => {
    const h = makeFakeHarness(dir);
    const s1 = h.startSession(SID1, 'single-drain');
    const s2 = h.startSession(SID2, 'global-drain');

    // SID1 先进入单会话排空
    const singleP = h.manager.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });
    // 随后全局排空启动并取消
    const globalP = h.manager.drainSessions({ timeoutMs: 5000 });
    h.manager.cancelDrainSessions();
    await globalP;

    // SID2 恢复正常，SID1 仍处于单会话排空与暂存状态
    expect(s2.r.draining).toBe(false);
    expect(s2.r.holdingForRestart).toBe(false);
    expect(s1.r.draining).toBe(true);
    expect(s1.r.holdingForRestart).toBe(true);

    // SID1 完成本轮后正常解析
    s1.r.handleMessage(resultOk);
    expect(await singleP).toBe('text-done');
    h.manager.cancelSessionDrain(SID1);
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

  const userFrameText = (w: Json): string => {
    const c = w.message?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((b: any) => (b?.type === 'text' ? b.text : '')).join('');
    return '';
  };

  it('waiting-user 不续跑不发消息；account 模式 tool-running 附核实说明', async () => {
    const h = makeFakeHarness(dir);
    h.configs.set(SID1, CFG);
    h.configs.set(SID2, CFG);

    // waiting-user：直接返回，不拉起 runner、不发消息
    await h.manager.resumeSession(SID1, 'waiting-user', 'account', { cwd: dir });
    expect(h.runnersBySession.has(SID1)).toBe(false);
    expect(h.writesBySession.has(SID1)).toBe(false);

    // tool-running（account）：发送带核实文案的续接消息
    await h.manager.resumeSession(SID2, 'tool-running', 'account', { cwd: dir });
    const r2 = h.runnersBySession.get(SID2)!;
    r2.handleMessage(initFrame);
    await new Promise((res) => setTimeout(res, 15));
    const userFrames = h.writesBySession.get(SID2)!.filter((w) => w.type === 'user');
    expect(userFrames).toHaveLength(1);
    expect(userFrameText(userFrames[0]!)).toBe(
      '执行账号已切换，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。',
    );
  });

  it('deliver-only 不发续接说明：有暂存消息时仅按原顺序投递，无暂存消息时不拉起进程', async () => {
    const h = makeFakeHarness(dir);
    h.configs.set(SID1, CFG);
    h.configs.set(SID2, CFG);

    // SID1 无暂存消息 → 不拉起进程
    await h.manager.resumeSession(SID1, 'deliver-only', 'account', { cwd: dir });
    expect(h.runnersBySession.has(SID1)).toBe(false);

    // SID2 有两条暂存消息 → 仅投递暂存原文，不附带续接说明
    h.queues.upsert(SID2, { id: MSG1, text: '用户暂存一', mode: 'next', createdAt: 1, state: 'held', heldReason: 'restart' });
    h.queues.upsert(SID2, { id: MSG2, text: '用户暂存二', mode: 'later', createdAt: 2, state: 'held', heldReason: 'restart' });

    await h.manager.resumeSession(SID2, 'deliver-only', 'account', { cwd: dir });
    const r2 = h.runnersBySession.get(SID2)!;
    r2.handleMessage(initFrame);
    await new Promise((res) => setTimeout(res, 15));

    const userFrames = h.writesBySession.get(SID2)!.filter((w) => w.type === 'user');
    expect(userFrames.map((w) => ({ uuid: w.uuid, text: userFrameText(w) }))).toEqual([
      { uuid: MSG1, text: '用户暂存一' },
      { uuid: MSG2, text: '用户暂存二' },
    ]);
    for (const f of userFrames) {
      expect(userFrameText(f)).not.toContain('执行账号已切换');
      expect(userFrameText(f)).not.toContain('服务已重启');
    }
  });

  it('账号切换完整链路：drainSession → awaitRunnerExit → cancelSessionDrain({ release: false }) → resumeSession 合并暂存消息且不重复投递', async () => {
    const h = makeFakeHarness(dir);
    const { r } = h.startSession(SID1, 'initial-turn');
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-acc-1', name: 'Bash', input: { command: 'echo 1' } }] },
    });

    // 执行中发一条排队消息 MSG1
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: '排队消息一', config: CFG, id: MSG1, isNew: false, mode: 'next' });
    await new Promise((res) => setTimeout(res, 10));

    // 发起账号切换排空，期间又来一条 MSG2
    const drainP = h.manager.drainSession(SID1, { reason: 'account', timeoutMs: 5000 });
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, text: '排空期间消息二', config: CFG, id: MSG2, isNew: false, mode: 'later' });

    // 工具结束触发 PostToolUse continue:false → tool-boundary
    r.handleMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-acc-1', content: 'ok' }] } });
    r.handleMessage({
      type: 'control_request',
      request_id: 'hook-post-acc',
      request: { subtype: 'hook_callback', callback_id: 'post-tool-notice', input: { tool_name: 'Bash', tool_use_id: 'tu-acc-1' } },
    });
    r.handleMessage(resultOk);
    const outcome = await drainP;
    expect(outcome).toBe('tool-boundary');

    // 旧进程退出
    await h.manager.awaitRunnerExit(SID1, 1000);
    expect(h.queues.read(SID1).map((m) => m.id)).toEqual([MSG1, MSG2]);

    // 仍处于排空/暂存状态时调用 resumeSession 应直接忽略
    await h.manager.resumeSession(SID1, resumePhaseOf(outcome), 'account', { cwd: dir });
    expect((h.manager as any).runners.has(SID1)).toBe(false);

    // 解除排空（release: false 不提前释放队列），由 resumeSession 统一合并投递
    h.manager.cancelSessionDrain(SID1, { release: false });
    expect((h.manager as any).runners.has(SID1)).toBe(false);
    expect(h.queues.read(SID1).map((m) => m.id)).toEqual([MSG1, MSG2]);

    await h.manager.resumeSession(SID1, resumePhaseOf(outcome), 'account', { cwd: dir });
    const newRunner = h.runnersBySession.get(SID1)!;
    expect(newRunner).not.toBe(r);
    newRunner.handleMessage(initFrame);
    await new Promise((res) => setTimeout(res, 15));

    // 只发了 1 条合并消息，没有先单独投递 MSG1/MSG2 再发续接消息的重复
    const userFrames = h.writesBySession.get(SID1)!.filter((w) => w.type === 'user');
    expect(userFrames).toHaveLength(1);
    expect(userFrameText(userFrames[0]!)).toBe(
      '执行账号已切换，从中断处继续。\n\n排队消息一\n\n排空期间消息二',
    );
    expect(h.queues.read(SID1)).toEqual([]);
  });

  it('account 模式 cwd 不存在或缺少 config 时回退记 interrupted stop 并标未读', async () => {
    const T_NOW = 1_700_000_200_000;
    const h = makeFakeHarness(dir, { withStops: true, now: () => T_NOW });
    const missingCwd = path.join(dir, 'no-such-dir');
    h.configs.set(SID1, CFG);

    // SID1: cwd 不存在；SID2: 缺少 config
    await h.manager.resumeSession(SID1, 'generating', 'account', { cwd: missingCwd });
    await h.manager.resumeSession(SID2, 'tool-running', 'account', { cwd: dir });

    for (const sid of [SID1, SID2]) {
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
      bind: (sid, account) => {
        bindings.set(sid, account);
      },
      unbind: (sid) => {
        bindings.delete(sid);
      },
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

  function userFrameText(frame: Json): string {
    const c = frame?.message?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((b: any) => b?.text ?? '').join('');
    return '';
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

    const { r } = h.startSession(SID1, '干活');
    // 进入 tool-running
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }] },
    });

    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    await new Promise((res) => setImmediate(res));

    expect(h.manager.pendingAccountSwitch(SID1)).toEqual({ to: 'acc-b', since: T_NOW });
    expect(events).toEqual([
      { sessionId: SID1, state: 'waiting', from: 'default', to: 'acc-b', phase: 'tool-running' },
    ]);

    // 排空期间来一条新消息应进 queueStore 暂存
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, isNew: false, text: '补充要求', config: CFG, id: MSG1 });
    expect(h.queues.read(SID1).map((m) => m.id)).toEqual([MSG1]);

    // 工具完成触发 PostToolUse → tool-boundary
    r.handleMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] } });
    r.handleMessage({
      type: 'control_request',
      request_id: 'hook-post-sw',
      request: { subtype: 'hook_callback', callback_id: 'post-tool-notice', input: { tool_name: 'Bash', tool_use_id: 'tu-1' } },
    });
    r.handleMessage(resultOk);

    const res = await switchP;
    expect(res).toEqual({ ok: true });
    expect(h.manager.pendingAccountSwitch(SID1)).toBeNull();
    expect(acc.boundAccount!(SID1)).toBe('acc-b');

    // 新 runner 用 acc-b 启动并发送账号续接文案（含暂存消息）
    const newRunner = h.runnersBySession.get(SID1)!;
    expect(newRunner).not.toBe(r);
    expect(newRunner.accountId).toBe('acc-b');
    newRunner.handleMessage(initFrame);
    await new Promise((res2) => setTimeout(res2, 15));

    const userFrames = h.writesBySession.get(SID1)!.filter((w) => w.type === 'user');
    expect(userFrames).toHaveLength(1);
    expect(userFrameText(userFrames[0]!)).toBe('执行账号已切换，从中断处继续。\n\n补充要求');
    expect(h.queues.read(SID1)).toEqual([]);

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
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-c1', name: 'Bash', input: {} }] },
    });

    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    await new Promise((res) => setImmediate(res));

    // 排空期间发消息进暂存
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, isNew: false, text: '取消后应放行', config: CFG, id: MSG1 });
    expect(h.queues.read(SID1).map((m) => m.id)).toEqual([MSG1]);

    // 取消切换
    expect(h.manager.cancelSessionSwitch(SID1)).toBe(true);
    const res = await switchP;
    expect(res).toMatchObject({ ok: false, code: 409 });
    expect(acc.boundAccount!(SID1)).toBe('default');
    expect(events.map((e) => e.state)).toEqual(['waiting', 'cancelled']);

    // 原进程仍存活，本轮结束后暂存消息放行到原账号
    r.handleMessage(resultOk);
    await new Promise((res2) => setTimeout(res2, 20));
    expect(h.runnersBySession.get(SID1)).toBe(r);
    const texts = h.writesBySession.get(SID1)!.filter((w) => w.type === 'user').map(userFrameText);
    expect(texts).toContain('取消后应放行');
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

    const { r } = h.startSession(SID1, '干活');
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-f1', name: 'Bash', input: {} }] },
    });

    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    await new Promise((res) => setImmediate(res));

    expect(h.manager.forceSessionSwitch(SID1)).toBe(true);
    const res = await switchP;
    expect(res).toEqual({ ok: true });
    expect(events.at(-1)).toMatchObject({ state: 'done', forced: true });

    const newRunner = h.runnersBySession.get(SID1)!;
    newRunner.handleMessage(initFrame);
    await new Promise((res2) => setTimeout(res2, 15));
    const userFrames = h.writesBySession.get(SID1)!.filter((w) => w.type === 'user');
    expect(userFrames).toHaveLength(1);
    expect(userFrameText(userFrames[0]!)).toContain('执行账号已切换，从中断处继续。');
    expect(userFrameText(userFrames[0]!)).toContain('工具调用');

    const log = new AccountSwitchLog(dir);
    expect(log.read(SID1)[0]?.forced).toBe(true);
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
    expect(h.runnersBySession.get(SID1)).toBe(r);

    // 发起到 acc-b 的切换（挂在 tool-running 等待）
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-cc', name: 'Bash', input: {} }] },
    });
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
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-rm', name: 'Bash', input: {} }] },
    });

    const switchP = h.manager.switchSessionAccount(SID1, 'acc-b');
    await new Promise((res) => setImmediate(res));

    // 排空期间发消息进暂存，同时删除目标账号
    h.manager.handle(h.client, { t: 'send', sessionId: SID1, cwd: dir, isNew: false, text: '别丢这条消息', config: CFG, id: MSG1 });
    acc.valid.delete('acc-b');

    // 工具结束触发 tool-boundary
    r.handleMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-rm', content: 'ok' }] } });
    r.handleMessage({
      type: 'control_request',
      request_id: 'hook-post-rm',
      request: { subtype: 'hook_callback', callback_id: 'post-tool-notice', input: { tool_name: 'Bash', tool_use_id: 'tu-rm' } },
    });
    r.handleMessage(resultOk);

    const res = await switchP;
    expect(res).toMatchObject({ ok: false, code: 410 });
    expect(events.map((e) => e.state)).toEqual(['waiting', 'failed']);
    expect(acc.boundAccount!(SID1)).toBe('default');

    // 暂存消息已放行到原账号（没丢失）
    await new Promise((res2) => setTimeout(res2, 20));
    const texts = h.writesBySession.get(SID1)!.filter((w) => w.type === 'user').map(userFrameText);
    expect(texts).toContain('别丢这条消息');
  });

  it('waiting-user 切换：停旧进程写绑定但不续跑，避免重复一轮', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc });

    const { r } = h.startSession(SID1, '问我');
    r.handleMessage({
      type: 'control_request',
      request_id: 'req-ask-sw',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-ask-sw',
        input: { questions: [{ question: '继续？', header: '确认', options: [{ label: '是', description: '继续' }], multiSelect: false }] },
      },
    });
    expect(r.phase).toBe('waiting-user');

    const res = await h.manager.switchSessionAccount(SID1, 'acc-b');
    expect(res).toEqual({ ok: true });
    expect(acc.boundAccount!(SID1)).toBe('acc-b');
    // 旧进程已退出，且没有拉起新进程发续接消息
    expect((h.manager as any).runners.has(SID1)).toBe(false);
  });

  it('会话不存在返回 404，目标账号不存在返回 404', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc, findCwd: async () => null });

    expect(await h.manager.switchSessionAccount(SID1, 'no-acc')).toMatchObject({ ok: false, code: 404 });
    expect(await h.manager.switchSessionAccount(SID1, 'acc-b')).toMatchObject({ ok: false, code: 404 });
  });

  it('回合已答完、还在等后台任务时：安全点切换等任务跑完再切，不提前杀掉进程', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc });
    const { r } = h.startSession(SID1, '后台跑个任务');
    r.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', task_type: 'local_agent' }] });
    r.handleMessage(resultOk);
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

    // 任务结束 → CLI 续轮处理通知 → 这一轮结束才是安全点
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 't1' });
    r.handleMessage(resultOk);
    vi.useRealTimers();
    expect(await switchP).toEqual({ ok: true });
    expect(acc.boundAccount!(SID1)).toBe('acc-b');
  });

  async function setupStoppedSession(h: ReturnType<typeof makeFakeHarness>) {
    const { r } = h.startSession(SID1, '只回复 ok');
    r.handleMessage(resultOk);
    expect(r.status).not.toBe('running');
    h.stops!.set(SID1, { kind: 'rate_limit', reason: '已达额度上限', attempts: 0, state: 'waiting', retryAt: Date.now() + 3_600_000, cwd: dir, at: Date.now() });
    return r;
  }

  it('因额度用尽停下的会话：换号不带 run 只改绑定、不重试原消息', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc, withStops: true });
    const r = await setupStoppedSession(h);
    const writesBefore = h.writesBySession.get(SID1)!;

    expect(await h.manager.switchSessionAccount(SID1, 'acc-b')).toEqual({ ok: true });
    await new Promise((res) => setTimeout(res, 15));
    expect(acc.boundAccount!(SID1)).toBe('acc-b');
    // 空闲且没给 run：不起新进程、不发任何用户消息（runnersBySession 仍是旧 runner）
    const next = h.runnersBySession.get(SID1)!;
    expect(next).toBe(r);
    const userFrames = h.writesBySession.get(SID1)!.filter((w) => w.type === 'user');
    expect(h.writesBySession.get(SID1)).toBe(writesBefore);
    expect(userFrames.map(userFrameText)).toEqual(['只回复 ok']);
    expect(h.stops!.get(SID1)?.state).toBe('waiting');
  });

  it('因额度用尽停下的会话：换号带 run:true 立即重试原消息', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc, withStops: true });
    const r = await setupStoppedSession(h);

    expect(await h.manager.switchSessionAccount(SID1, 'acc-b', { run: true })).toEqual({ ok: true });
    await new Promise((res) => setTimeout(res, 15));
    const next = h.runnersBySession.get(SID1)!;
    expect(next).not.toBe(r);
    next.handleMessage(initFrame);
    await new Promise((res) => setTimeout(res, 15));
    const userFrames = h.writesBySession.get(SID1)!.filter((w) => w.type === 'user');
    expect(userFrames).toHaveLength(1);
    expect(userFrameText(userFrames[0]!)).toContain('自动重试');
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
    r.handleMessage(resultOk);
    h.stops!.set(SID1, waitingStop);
    expect(h.manager.validateAccountSwitch(SID1, 'acc-b', { run: true })).toEqual({ ok: true });
    h.stops!.set(SID1, { ...waitingStop, attempts: 1, state: 'retrying' });
    expect(h.manager.validateAccountSwitch(SID1, 'acc-b', { run: true })).toMatchObject({ ok: false, code: 400 });
  });

  it('换号带 model/effort：写入会话配置并广播 session.config；model 在目标账号不可用返回 400', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc });
    h.startSession(SID1, '干活').r.handleMessage(resultOk);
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

  it('resetAll 与 stopAccounts 不再删除压缩暂存消息', async () => {
    const acc = makeMockAccounts();
    const h = makeFakeHarness(dir, { accounts: acc });

    const { r: r1 } = h.startSession(SID1, 's1');
    acc.bind(SID2, 'acc-b');
    const { r: r2 } = h.startSession(SID2, 's2');
    // 在 queueStore 写入压缩暂存消息并在 compactFlows 登记
    h.queues.write(SID1, [{ id: MSG1, text: '压缩暂存1', mode: 'next', state: 'held', heldReason: 'compact', createdAt: 1 }]);
    h.queues.write(SID2, [{ id: MSG2, text: '压缩暂存2', mode: 'next', state: 'held', heldReason: 'compact', createdAt: 2 }]);
    (h.manager as any).compactFlows.set(SID1, { held: [{ id: MSG1, text: '压缩暂存1', mode: 'next' }] });
    (h.manager as any).compactFlows.set(SID2, { held: [{ id: MSG2, text: '压缩暂存2', mode: 'next' }] });

    await h.manager.stopAccounts((a) => a === r1.accountId, 1000);
    expect(h.queues.read(SID1).map((m) => m.id)).toEqual([MSG1]);

    // 重新登记并测 resetAll
    expect(r2.alive).toBe(true);
    await h.manager.resetAll(1000);
    expect(h.queues.read(SID2).map((m) => m.id)).toEqual([MSG2]);
  });
});
