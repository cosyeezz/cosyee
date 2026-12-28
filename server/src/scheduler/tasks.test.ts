import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerMsg } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailHandler } from '../collab/mailbox.js';
import { SqliteSchedulerPersist } from './db.js';
import { Scheduler } from './engine.js';
import { specInput } from './fixtures.js';
import { ScheduleError } from './spec.js';
import { ScheduleService } from './tasks.js';
import type { AgentRun } from './executors/scheduledPrompt.js';
import type { ExecutionResult } from './judge.js';

const dirs: string[] = [];
const services: ScheduleService[] = [];

interface Harness {
  service: ScheduleService;
  engine: Scheduler;
  db: SqliteSchedulerPersist;
  sendNotice: ReturnType<typeof vi.fn>;
  broadcast: ReturnType<typeof vi.fn>;
  backendRun: ReturnType<typeof vi.fn>;
  handlers: Map<string, MailHandler>;
  enqueued: Array<{ peer: string; type: string; taskId: string; payload: Record<string, unknown> }>;
}

type RunAgent = (payload: unknown, run: AgentRun) => Promise<ExecutionResult>;

function harness(opts: {
  db?: SqliteSchedulerPersist; mailbox?: boolean; start?: boolean; runAgent?: RunAgent;
  notice?: { sendNotice: (sessionId: string, text: string) => Promise<boolean> };
} = {}): Harness {
  const db = opts.db ?? new SqliteSchedulerPersist(':memory:');
  const engine = new Scheduler();
  const sendNotice = vi.fn(async () => true);
  const broadcast = vi.fn();
  const backendRun = vi.fn(async (_request: { taskId: string }) => ({ response: '好的', stopReason: 'end_turn', sessionId: 'bs1' }));
  const handlers = new Map<string, MailHandler>();
  const enqueued: Harness['enqueued'] = [];
  const service = new ScheduleService({
    db, engine,
    notice: opts.notice ?? { sendNotice },
    vault: { revealParam: () => null },
    workspaces: { list: () => ({ list: [] }) } as never,
    peers: { selfName: () => 'me' },
    mailbox: opts.mailbox ? {
      registerHandler: (type, handler) => { handlers.set(type, handler); },
      enqueue: (peer, type, taskId, _turn, payload) => { enqueued.push({ peer, type, taskId, payload }); },
    } : undefined,
    broadcast: broadcast as unknown as (msg: ServerMsg) => void,
    runAgent: opts.runAgent ?? (async (_payload, run) => {
      const result = await backendRun({ taskId: run.id });
      return { status: 'ok', sessionId: result.sessionId, summary: result.response, output: result.response };
    }),
  });
  services.push(service);
  if (opts.start !== false) service.start();
  return { service, engine, db, sendNotice, broadcast, backendRun, handlers, enqueued };
}

const remindPayload = { kind: 'remind', sessionId: 's1', text: '喝水' };
const agentPayload = { kind: 'agent', prompt: 'p', cwd: '/w', backend: 'codex', session: 'new' };
const input = (overrides: Record<string, unknown> = {}) => specInput({ payload: remindPayload, ...overrides });

async function fire(h: Harness, id: string): Promise<void> {
  await h.engine.runNow('user:' + id);
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const service of services.splice(0)) try { service.close(); } catch { /* 已关闭 */ }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ScheduleService 基本操作', () => {
  it('创建后可列出和读取，下次触发时间已排好', () => {
    const h = harness();
    const task = h.service.create(input());
    expect(h.service.list().map((t) => t.id)).toEqual([task.id]);
    expect(task.state).toMatchObject({ runCount: 0, consecutiveFailures: 0 });
    expect(task.state.nextAt).toBeGreaterThan(Date.now());
    expect(h.engine.snapshot().some((job) => job.id === 'user:' + task.id)).toBe(true);
    // 视图中不暴露内部字段
    expect(Object.keys(task.state)).not.toContain('dailyRuns');
  });

  it('不存在的任务返回 404；非法 spec 返回 400', () => {
    const h = harness();
    expect(() => h.service.get('nope')).toThrow(ScheduleError);
    try { h.service.get('nope'); } catch (error) { expect((error as ScheduleError).status).toBe(404); }
    expect(() => h.service.create({ name: 'x' })).toThrow(ScheduleError);
  });

  it('更新、暂停、恢复、删除', () => {
    const h = harness();
    const { id } = h.service.create(input());
    expect(h.service.update(id, input({ name: '新名字' })).spec.name).toBe('新名字');
    const paused = h.service.toggle(id, false);
    expect(paused.spec.enabled).toBe(false);
    expect(paused.state).toMatchObject({ nextAt: null, stoppedReason: '手动暂停' });
    expect(h.engine.snapshot().some((job) => job.id === 'user:' + id)).toBe(false);
    const resumed = h.service.toggle(id, true);
    expect(resumed.spec.enabled).toBe(true);
    expect(resumed.state.stoppedReason).toBeUndefined();
    expect(resumed.state.nextAt).not.toBeNull();
    h.service.remove(id);
    expect(h.service.list()).toEqual([]);
    expect(h.engine.snapshot().some((job) => job.id === 'user:' + id)).toBe(false);
  });

  it('runNow 执行一次并记录结果；暂停中的任务也能手动运行', async () => {
    const h = harness();
    const { id } = h.service.create(input({ enabled: false }));
    h.service.runNow(id);
    await vi.waitFor(() => expect(h.service.runs(id, 10)[0]?.status).toBe('ok'));
    const [run] = h.service.runs(id, 10);
    expect(h.sendNotice).toHaveBeenCalledWith('s1', '喝水', `schedule:${run!.id}:remind`);
    expect(run).toMatchObject({ status: 'ok', taskId: id });
    expect(run!.endedAt).toBeDefined();
    expect(h.service.run(run!.id).id).toBe(run!.id);
    expect(h.service.get(id).state).toMatchObject({ runCount: 1, lastStatus: 'ok' });
  });
});

describe('停止条件', () => {
  it('onSuccess：成功后自动停止并注销', async () => {
    const h = harness();
    const { id } = h.service.create(input({ stop: { onSuccess: true } }));
    await fire(h, id);
    const task = h.service.get(id);
    expect(task.spec.enabled).toBe(false);
    expect(task.state).toMatchObject({ stoppedReason: '任务成功后停止', nextAt: null });
    expect(h.engine.snapshot().some((job) => job.id === 'user:' + id)).toBe(false);
  });

  it('onSuccess：失败时不停止', async () => {
    const h = harness();
    h.sendNotice.mockResolvedValue(false);
    const { id } = h.service.create(input({ stop: { onSuccess: true } }));
    await fire(h, id);
    expect(h.service.get(id).spec.enabled).toBe(true);
  });

  it('maxRuns：达到次数后停止', async () => {
    const h = harness();
    const { id } = h.service.create(input({ stop: { maxRuns: 2 } }));
    await fire(h, id);
    expect(h.service.get(id).spec.enabled).toBe(true);
    await fire(h, id);
    const task = h.service.get(id);
    expect(task.spec.enabled).toBe(false);
    expect(task.state).toMatchObject({ runCount: 2, stoppedReason: '已达到运行次数上限' });
  });

  it('until：截止时间已过，创建时即被停用', () => {
    const h = harness();
    const task = h.service.create(input({ stop: { until: Date.now() - 1000 } }));
    expect(task.spec.enabled).toBe(false);
    expect(task.state).toMatchObject({ stoppedReason: '已到达停止时间', nextAt: null });
  });

  it('until：下次触发时间不超过截止时间', () => {
    const h = harness();
    const until = Date.now() + 5000;
    const task = h.service.create(input({ stop: { until } }));
    expect(task.state.nextAt).toBe(until);
  });

  it('连续失败达到上限自动暂停，并发出 stopped 通知', async () => {
    const h = harness();
    h.sendNotice.mockResolvedValue(false);
    const { id } = h.service.create(input({
      stop: { maxConsecutiveFailures: 2 }, notify: { on: ['stopped'], channels: ['app'] },
    }));
    await fire(h, id);
    expect(h.service.get(id).spec.enabled).toBe(true);
    expect(h.service.get(id).state.consecutiveFailures).toBe(1);
    await fire(h, id);
    const task = h.service.get(id);
    expect(task.spec.enabled).toBe(false);
    expect(task.state).toMatchObject({ consecutiveFailures: 2, stoppedReason: '连续失败达到上限，已自动暂停', nextAt: null });
    expect(h.broadcast).toHaveBeenCalledWith(expect.objectContaining({
      t: 'schedule.notify', taskId: id, level: 'info', body: '连续失败达到上限，已自动暂停',
    }));
  });

  it('默认连续失败上限为 5；成功会清零计数', async () => {
    const h = harness();
    h.sendNotice.mockResolvedValue(false);
    const { id } = h.service.create(input());
    for (let i = 0; i < 4; i++) await fire(h, id);
    expect(h.service.get(id)).toMatchObject({ spec: { enabled: true }, state: { consecutiveFailures: 4 } });
    h.sendNotice.mockResolvedValue(true);
    await fire(h, id);
    expect(h.service.get(id).state.consecutiveFailures).toBe(0);
    h.sendNotice.mockResolvedValue(false);
    for (let i = 0; i < 4; i++) await fire(h, id);
    expect(h.service.get(id).spec.enabled).toBe(true);
    await fire(h, id);
    expect(h.service.get(id).spec.enabled).toBe(false);
  });

  it('手动重新启用后连续失败计数清零', async () => {
    const h = harness();
    h.sendNotice.mockResolvedValue(false);
    const { id } = h.service.create(input({ stop: { maxConsecutiveFailures: 1 } }));
    await fire(h, id);
    expect(h.service.get(id).spec.enabled).toBe(false);
    const resumed = h.service.toggle(id, true);
    expect(resumed.state.consecutiveFailures).toBe(0);
    expect(resumed.spec.enabled).toBe(true);
  });

  it('once 触发器：执行后停止（失败且开启退避时除外）', async () => {
    const h = harness();
    const { id } = h.service.create(input({ trigger: { type: 'once', at: Date.now() + 60_000 } }));
    await fire(h, id);
    expect(h.service.get(id)).toMatchObject({ spec: { enabled: false }, state: { stoppedReason: '单次任务已完成' } });
  });
});

describe('不重叠与执行窗口', () => {
  it('上次运行未结束时不再启动新的运行', async () => {
    const h = harness();
    let release!: () => void;
    h.sendNotice.mockImplementation(() => new Promise<boolean>((resolve) => { release = () => resolve(true); }));
    const { id } = h.service.create(input());
    h.service.runNow(id);
    await vi.waitFor(() => expect(h.service.runs(id, 10)[0]?.status).toBe('running'));
    h.service.runNow(id); // 服务层直接忽略
    void h.engine.runNow('user:' + id).catch(() => {}); // 引擎层也不会重叠
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.sendNotice).toHaveBeenCalledTimes(1);
    expect(h.service.runs(id, 10).filter((r) => r.status === 'running')).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(h.service.runs(id, 10)[0]?.status).toBe('ok'));
    expect(h.service.get(id).state.runCount).toBe(1);
  });

  it('不在窗口内：记录 skipped，不计入运行次数', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 14, 12, 0, 0));
    const h = harness();
    const { id } = h.service.create(input({ window: { start: '22:00', end: '23:00' } }));
    await fire(h, id);
    expect(h.sendNotice).not.toHaveBeenCalled();
    expect(h.service.runs(id, 10)[0]).toMatchObject({ status: 'skipped', summary: '当前时间不在执行窗口内' });
    expect(h.service.get(id).state.runCount).toBe(0);
    vi.setSystemTime(new Date(2026, 11, 14, 22, 30, 0));
    await fire(h, id);
    expect(h.sendNotice).toHaveBeenCalledTimes(1);
  });

  it('once 任务在窗口外被推迟到下个窗口，而不是丢弃', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 14, 12, 0, 0));
    const h = harness();
    const { id } = h.service.create(input({
      trigger: { type: 'once', at: Date.now() + 1000 }, window: { start: '22:00', end: '23:00' },
    }));
    await fire(h, id);
    const task = h.service.get(id);
    expect(task.spec.enabled).toBe(true);
    expect(task.state.nextAt).toBe(new Date(2026, 11, 14, 22, 0, 0).getTime());
  });

  it('智能体每日运行上限', async () => {
    const h = harness();
    const { id } = h.service.create(specInput({ payload: { ...agentPayload, maxRunsPerDay: 1 } }));
    await fire(h, id);
    await fire(h, id);
    expect(h.backendRun).toHaveBeenCalledTimes(1);
    expect(h.service.runs(id, 10)[0]).toMatchObject({ status: 'skipped', summary: '已达到当天运行上限' });
    expect(h.service.get(id).state.runCount).toBe(1);
  });
});

describe('判定与汇报', () => {
  it('change：首次与变化时 attention，不变时 ok；指纹持久化', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sched-change-'));
    dirs.push(dir);
    const file = path.join(dir, 'v.txt').replace(/\\/g, '/');
    const h = harness();
    const { id } = h.service.create(specInput({
      judge: { type: 'change' }, payload: { kind: 'script', shell: 'bash', command: 'cat ' + JSON.stringify(file), cwd: dir },
    }));
    fs.writeFileSync(file, 'price 100\n');
    await fire(h, id);
    expect(h.service.runs(id, 1)[0]).toMatchObject({ status: 'attention', changed: true });
    await fire(h, id);
    expect(h.service.runs(id, 1)[0]).toMatchObject({ status: 'ok', changed: false });
    fs.writeFileSync(file, 'price 101\n');
    await fire(h, id);
    expect(h.service.runs(id, 1)[0]).toMatchObject({ status: 'attention', changed: true });
    expect(h.service.get(id).state.lastFingerprint).toBeTruthy();
  });

  it('match：输出不匹配判失败', async () => {
    const h = harness();
    const { id } = h.service.create(specInput({
      judge: { type: 'match', pattern: 'READY' }, payload: { kind: 'script', shell: 'bash', command: 'echo starting', cwd: os.tmpdir() },
    }));
    await fire(h, id);
    expect(h.service.runs(id, 1)[0]).toMatchObject({ status: 'fail' });
    expect(h.service.get(id).state.consecutiveFailures).toBe(1);
  });

  it('智能体 report：汇报状态覆盖执行结果，运行结束后不再接受汇报', async () => {
    const h = harness();
    const { id } = h.service.create(specInput({ judge: { type: 'report' }, payload: agentPayload }));
    h.backendRun.mockImplementation((async (o: { taskId: string }) => {
      h.service.report(o.taskId, { status: 'attention', summary: '发现异常' });
      return { response: '好的', stopReason: 'end_turn', sessionId: 'bs1' };
    }) as never);
    await fire(h, id);
    const [run] = h.service.runs(id, 1);
    expect(run).toMatchObject({ status: 'attention', summary: '发现异常' });
    expect(() => h.service.report(run!.id, { status: 'ok' })).toThrow(ScheduleError);
  });

  it('智能体 reuse 会话：运行后记住会话 ID', async () => {
    const h = harness();
    const { id } = h.service.create(specInput({ payload: { ...agentPayload, session: 'reuse' } }));
    await fire(h, id);
    const payload = h.service.get(id).spec.payload;
    expect(payload.kind === 'agent' && payload.sessionId).toBe('bs1');
  });
});

describe('通知', () => {
  it('失败通知走 app 渠道广播，并投递到来源会话', async () => {
    const h = harness();
    h.sendNotice.mockImplementation(async (sid: string) => sid !== 's1');
    const { id } = h.service.create(input({
      notify: { on: ['failure'], channels: ['app', 'session'] }, originSessionId: 'origin1',
    }));
    await fire(h, id);
    expect(h.broadcast).toHaveBeenCalledWith(expect.objectContaining({
      t: 'schedule.notify', taskId: id, level: 'error', channels: ['app'],
    }));
    expect(h.sendNotice).toHaveBeenCalledWith('origin1', expect.stringContaining('测试任务'), expect.stringMatching(/:failure$/));
  });

  it('未订阅的事件不通知', async () => {
    const h = harness();
    const { id } = h.service.create(input({ notify: { on: ['failure'], channels: ['app'] } }));
    await fire(h, id);
    expect(h.broadcast.mock.calls.some(([msg]) => (msg as { t: string }).t === 'schedule.notify')).toBe(false);
  });
});

describe('重启与漏跑', () => {
  it('启动时把遗留的 running 记录标记为 cancelled', () => {
    const db = new SqliteSchedulerPersist(':memory:');
    const first = harness({ db, start: false });
    const task = first.service.create(input());
    db.saveRun({ id: 'stale', taskId: task.id, startedAt: Date.now() - 1000, status: 'running' });
    const second = harness({ db });
    expect(second.service.runs(task.id, 10).find((r) => r.id === 'stale')).toMatchObject({
      status: 'cancelled', summary: '服务重启，执行中断',
    });
  });

  it('missed=once：启动时补跑一次；missed=skip：推到下一个周期', () => {
    const db = new SqliteSchedulerPersist(':memory:');
    const first = harness({ db, start: false });
    const once = first.service.create(input({ name: 'once', missed: 'once' }));
    const skip = first.service.create(input({ name: 'skip', missed: 'skip' }));
    for (const task of [once, skip]) {
      const stored = db.task(task.id)!;
      stored.state.nextAt = Date.now() - 3_600_000;
      db.saveTask(stored);
    }
    const before = Date.now();
    const second = harness({ db });
    const onceNext = second.service.get(once.id).state.nextAt!;
    const skipNext = second.service.get(skip.id).state.nextAt!;
    expect(onceNext).toBeGreaterThanOrEqual(before);
    expect(onceNext).toBeLessThan(before + 5000);
    expect(skipNext).toBeGreaterThanOrEqual(before + 60_000);
  });

  it('启动时已过期的单次任务（missed=skip）被停用', () => {
    const db = new SqliteSchedulerPersist(':memory:');
    const first = harness({ db, start: false });
    const task = first.service.create(input({ trigger: { type: 'once', at: Date.now() + 60_000 }, missed: 'skip' }));
    const stored = db.task(task.id)!;
    stored.state.nextAt = Date.now() - 1000;
    db.saveTask(stored);
    const second = harness({ db });
    expect(second.service.get(task.id)).toMatchObject({ spec: { enabled: false }, state: { stoppedReason: '已错过单次触发' } });
  });
});

describe('跨机执行', () => {
  it('没有信箱时拒绝创建跨机任务（503）', () => {
    const h = harness();
    try {
      h.service.create(input({ machine: 'other' }));
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as ScheduleError).status).toBe(503);
      expect((error as ScheduleError).code).toBe('remote_unavailable');
    }
  });

  it('发送 schedule.exec，收到 schedule.result 后完成运行', async () => {
    const h = harness({ mailbox: true });
    const { id } = h.service.create(input({ machine: 'other' }));
    await fire(h, id);
    expect(h.sendNotice).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]).toMatchObject({ peer: 'other', type: 'schedule.exec' });
    const runId = h.enqueued[0]!.taskId;
    expect(h.service.runs(id, 1)[0]).toMatchObject({ id: runId, status: 'pending_remote', machine: 'other' });

    h.handlers.get('schedule.result')!({ peer: 'Other', task_id: runId } as never, { runId, status: 'ok', summary: '远端完成', output: 'out' });
    expect(h.service.runs(id, 1)[0]).toMatchObject({ status: 'ok', summary: '远端完成' });
    expect(h.service.get(id).state).toMatchObject({ lastStatus: 'ok', consecutiveFailures: 0 });
  });

  it('来自其它机器的结果被忽略', async () => {
    const h = harness({ mailbox: true });
    const { id } = h.service.create(input({ machine: 'other' }));
    await fire(h, id);
    const runId = h.enqueued[0]!.taskId;
    h.handlers.get('schedule.result')!({ peer: 'stranger', task_id: runId } as never, { runId, status: 'ok' });
    expect(h.service.runs(id, 1)[0]!.status).toBe('pending_remote');
  });

  it('接收端：执行 schedule.exec 并回传 schedule.result，重复请求只重发结果', async () => {
    const h = harness({ mailbox: true });
    const request = {
      runId: 'remote-run-1', taskName: '远端提醒', payload: remindPayload, timeoutMs: 5000, judge: { type: 'exit' },
      number: 1, deadline: Date.now() + 60_000,
    };
    h.handlers.get('schedule.exec')!({ peer: 'boss', task_id: 'remote-run-1' } as never, request);
    await h.engine.runNow('schedule.exec:remote-run-1'); // 引擎未启动，手动触发已登记的一次性任务
    await vi.waitFor(() => expect(h.enqueued.some((m) => m.type === 'schedule.result')).toBe(true));
    expect(h.sendNotice).toHaveBeenCalledWith('s1', '喝水', 'schedule:remote-run-1:remind');
    expect(h.enqueued.find((m) => m.type === 'schedule.result')).toMatchObject({
      peer: 'boss', taskId: 'remote-run-1', payload: { runId: 'remote-run-1', status: 'ok' },
    });
    // 重复请求不会再次执行，只重发已有结果
    h.handlers.get('schedule.exec')!({ peer: 'boss', task_id: 'remote-run-1' } as never, request);
    expect(h.sendNotice).toHaveBeenCalledTimes(1);
    expect(h.enqueued.filter((m) => m.type === 'schedule.result')).toHaveLength(2);
    // 远端运行记录不对 UI 暴露
    expect(() => h.service.run('remote-run-1')).toThrow(ScheduleError);
  });
});

describe('智能体任务：宿主执行器', () => {
  const spec = (overrides: Record<string, unknown> = {}) => specInput({ payload: agentPayload, ...overrides });

  function open(opts: Parameters<typeof harness>[0] = {}) {
    const outcome = { ok: true, wait: undefined as Promise<void> | undefined };
    const calls: string[] = [];
    const runAgent: RunAgent = async (_payload, run) => {
      calls.push(run.id);
      run.onSession('bs1', undefined);
      if (outcome.wait) await outcome.wait;
      return { status: outcome.ok ? 'ok' : 'fail', summary: outcome.ok ? '好的' : '失败', sessionId: 'bs1' };
    };
    const h = harness({ ...opts, runAgent });
    return { ...h, h, outcome, calls };
  }

  it('成功后停止；复用会话记住会话编号', async () => {
    const { h, service, calls } = open();
    const { id } = service.create(spec({ stop: { onSuccess: true }, payload: { ...agentPayload, session: 'reuse' } }));
    await fire(h, id);
    expect(service.get(id)).toMatchObject({
      spec: { enabled: false, payload: { sessionId: 'bs1' } }, state: { stoppedReason: '任务成功后停止', nextAt: null, runCount: 1 },
    });
    expect(service.runs(id, 10)).toEqual([expect.objectContaining({ id: calls[0], status: 'ok', summary: '好的', sessionId: 'bs1' })]);
  });

  it('失败按退避重试，成功后恢复；连续失败达到上限暂停', async () => {
    const { h, service, outcome, calls } = open();
    const { id } = service.create(spec({
      trigger: { type: 'interval', everyMs: 3_600_000 }, backoff: true,
      stop: { maxConsecutiveFailures: 3 },
    }));
    outcome.ok = false;
    const delay = async () => {
      const before = Date.now();
      await fire(h, id);
      return Math.round((service.get(id).state.nextAt! - before) / 10_000) * 10_000;
    };
    const first = await delay(), second = await delay();
    expect([first, second]).toEqual([30_000, 60_000]);
    outcome.ok = true;
    await fire(h, id);
    expect(service.get(id).state.consecutiveFailures).toBe(0);
    outcome.ok = false;
    expect(await delay()).toBe(30_000);
    for (let i = 0; i < 2; i++) await fire(h, id);
    expect(service.get(id)).toMatchObject({ spec: { enabled: false }, state: { stoppedReason: '连续失败达到上限，已自动暂停' } });
    expect(calls).toHaveLength(6);
  });

  it('错过：补跑一次或跳到下个周期，启动本身不执行', () => {
    const db = new SqliteSchedulerPersist(':memory:');
    const first = open({ db, start: false });
    const tasks = (['once', 'skip'] as const).map((missed) => first.service.create(spec({ name: missed, missed })));
    for (const { id } of tasks) {
      const stored = db.task(id)!;
      stored.state.nextAt = Date.now() - 3_600_000;
      db.saveTask(stored);
    }
    const before = Date.now();
    const second = open({ db });
    const [once, skip] = tasks.map(({ id }) => second.service.get(id).state.nextAt! - before);
    expect(once).toBeLessThan(5000);
    expect(skip).toBeGreaterThanOrEqual(60_000);
    expect(second.calls).toEqual([]);
  });

  it('重启：执行中的记录标为中断，迟到的结果不再写入，也不自动重跑', async () => {
    const db = new SqliteSchedulerPersist(':memory:');
    const first = open({ db });
    let release!: () => void;
    first.outcome.wait = new Promise((resolve) => { release = resolve; });
    const { id } = first.service.create(spec());
    const late = fire(first.h, id);
    await vi.waitFor(() => expect(first.calls).toHaveLength(1));
    const second = open({ db });
    expect(second.service.runs(id, 10)[0]).toMatchObject({ status: 'cancelled', summary: '服务重启，执行中断' });
    expect(second.calls).toEqual([]);
    const settled = second.service.runs(id, 10);
    release();
    await late;
    expect(second.service.runs(id, 10)).toEqual(settled);
  });

  it('汇报只合并一次：状态和摘要以汇报为准，会话编号保留', async () => {
    const { h, service, outcome, calls } = open();
    const { id } = service.create(spec({ judge: { type: 'report' } }));
    let release!: () => void;
    outcome.wait = new Promise((resolve) => { release = resolve; });
    const task = fire(h, id);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    service.report(calls[0]!, { status: 'attention', summary: '发现异常' });
    release();
    await task;
    expect(service.runs(id, 10)).toEqual([expect.objectContaining({ status: 'attention', summary: '发现异常', sessionId: 'bs1' })]);
  });

  it('接收端执行跨机任务并回传，重复请求不重跑', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-run-id-'));
    dirs.push(dir);
    const file = path.join(dir, 'scheduler.sqlite');
    const { h, calls } = open({ mailbox: true, db: new SqliteSchedulerPersist(file) });
    const request = {
      runId: 'remote-2', taskName: '远端巡检', payload: agentPayload, timeoutMs: 5000, judge: { type: 'exit' },
      number: 1, deadline: Date.now() + 60_000,
    };
    const exec = () => h.handlers.get('schedule.exec')!({ peer: 'boss', task_id: 'remote-2' } as never, request);
    exec();
    await h.engine.runNow('schedule.exec:remote-2');
    await vi.waitFor(() => expect(h.enqueued.some((m) => m.type === 'schedule.result')).toBe(true));
    exec();
    expect(calls).toEqual(['remote-2']);
    const results = h.enqueued.filter((m) => m.type === 'schedule.result');
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ peer: 'boss', payload: { runId: 'remote-2', status: 'ok', summary: '好的' } });
    const settled = h.db.run(request.runId);
    h.service.close();
    const restarted = open({ mailbox: true, db: new SqliteSchedulerPersist(file) });
    restarted.handlers.get('schedule.exec')!({ peer: 'boss', task_id: request.runId } as never, request);
    expect(restarted.calls).toEqual([]);
    expect(restarted.enqueued).toEqual([results[0]]);
    expect(restarted.db.run(request.runId)).toEqual(settled);
  });
});

describe('注入的通知发送器', () => {
  it('提醒和结束通知都走它，每次运行只发一次，不再经过 manager', async () => {
    const sendNotice = vi.fn(async (_id: string, _text: string) => true);
    const h = harness({ notice: { sendNotice } });
    const { id } = h.service.create(input({ notify: { on: ['success'], channels: ['app', 'session'] }, originSessionId: 'origin1' }));
    await fire(h, id);
    expect(sendNotice.mock.calls).toEqual([['s1', '喝水', expect.stringMatching(/:remind$/)],
      ['origin1', expect.stringContaining('测试任务'), expect.stringMatching(/:success$/)]]);
    expect(h.sendNotice).not.toHaveBeenCalled();
    expect(h.broadcast.mock.calls.filter(([msg]) => (msg as { t: string }).t === 'schedule.notify')).toHaveLength(1);
  });
});
