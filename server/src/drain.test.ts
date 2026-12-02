import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { DRAIN_GENERATING_GRACE_MS, Manager } from './claude/manager.js';
import { DRAIN_STOP_REASON, Runner } from './claude/runner.js';
import { captureInputs } from './claude/startInputs.js';
import { QueueStore } from './claude/queueStore.js';
import { DrainController, type DrainDelegates, type DrainState } from './drain.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';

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

function makeFakeHarness(dir: string) {
  const store = new StateStore(path.join(dir, 'state.json'));
  const dots = new DotState(store);
  const queues = new QueueStore(dir);
  const cfgMap = new Map<string, SessionConfig>();
  const configs = {
    get: (id: string) => cfgMap.get(id) ?? null,
    set: (id: string, c: SessionConfig) => { cfgMap.set(id, { ...c }); },
  };
  const sessions = {
    findCwd: async () => dir,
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
    this.startMode = 'native';
    this.startDelegatePrompt = '';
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

  return { store, dots, queues, configs, manager, client, writesBySession, runnersBySession, startSession };
}

describe('DrainController 与主会话排空', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-drain-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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
