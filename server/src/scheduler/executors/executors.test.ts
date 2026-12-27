import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ScheduleNotify, ScheduleTask, ScheduleTaskPayload, ScheduleTaskRun } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Manager } from '../../claude/manager.js';
import { BackendError, type DelegateBackend } from '../../delegate/backend.js';
import { executeAgent, type AgentDeps } from './agent.js';
import { executeReminder } from './remind.js';
import { executeScript } from './script.js';
import { parsePayload } from '../spec.js';
import { baseSpec } from '../fixtures.js';
import { notifyRun } from '../notify.js';

type Script = Extract<ScheduleTaskPayload, { kind: 'script' }>;
type Agent = Extract<ScheduleTaskPayload, { kind: 'agent' }>;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sched-exec-'));
  dirs.push(dir);
  return dir;
};
const never = new AbortController().signal;
const bash = (command: string, extra: Partial<Script> = {}): Script => ({ kind: 'script', shell: 'bash', command, ...extra });

describe('executeScript', () => {
  it('真实执行 echo：退出码 0 判 ok，输出被收集', async () => {
    const result = await executeScript(bash('echo hello-sched', { cwd: tmp() }), { revealParam: vi.fn() }, never);
    expect(result.status).toBe('ok');
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('hello-sched');
    expect(result.summary).toBe('退出码 0');
  });

  it('非零退出码判 fail，stderr 也进入输出', async () => {
    const result = await executeScript(bash('echo oops 1>&2; exit 3', { cwd: tmp() }), { revealParam: vi.fn() }, never);
    expect(result).toMatchObject({ status: 'fail', exitCode: 3, summary: '退出码 3' });
    expect(result.output).toContain('oops');
  });

  it('自定义环境变量传入子进程', async () => {
    const result = await executeScript(bash('echo "v=$MY_VAR"', { cwd: tmp(), env: { MY_VAR: 'xyz' } }), { revealParam: vi.fn() }, never);
    expect(result.output).toContain('v=xyz');
  });

  it('vault 引用注入环境变量，输出与摘要中明文被掩码', async () => {
    const secret = 'S3cr3t-Pa55word!';
    const revealParam = vi.fn(() => secret);
    const result = await executeScript(
      bash('echo "token=$MY_SECRET"; echo "again $MY_SECRET" 1>&2; test "$MY_SECRET" = "' + secret + '"', {
        cwd: tmp(), vaultRefs: [{ itemId: 'item1', key: 'password', env: 'MY_SECRET' }],
      }), { revealParam }, never);
    expect(revealParam).toHaveBeenCalledWith('item1', 'password');
    expect(result.status).toBe('ok'); // 子进程确实拿到了明文
    expect(result.output).toContain('token=***');
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('revealParam 返回 null 判失败，且不启动子进程', async () => {
    const marker = path.join(tmp(), 'ran');
    const result = await executeScript(
      bash('touch ' + JSON.stringify(marker.replace(/\\/g, '/')), { vaultRefs: [{ itemId: 'gone', key: 'k', env: 'X' }] }),
      { revealParam: () => null }, never);
    expect(result.status).toBe('fail');
    expect(result.summary).toContain('Vault');
    expect(result.summary).toContain('gone/k');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('revealParam 抛错同样判失败', async () => {
    const result = await executeScript(
      bash('echo x', { vaultRefs: [{ itemId: 'i', key: 'k', env: 'X' }] }),
      { revealParam: () => { throw new Error('locked'); } }, never);
    expect(result.status).toBe('fail');
    expect(result.summary).not.toContain('locked');
  });

  it('abort 信号终止子进程并抛出原因', async () => {
    const controller = new AbortController();
    const pending = executeScript(bash('sleep 30', { cwd: tmp() }), { revealParam: vi.fn() }, controller.signal);
    setTimeout(() => controller.abort(new Error('stop')), 300);
    await expect(pending).rejects.toThrow('stop');
  });
});

describe('executeReminder', () => {
  it('发送成功判 ok', async () => {
    const sendNotice = vi.fn(async () => true);
    const result = await executeReminder({ kind: 'remind', sessionId: 's1', text: '喝水' }, { sendNotice });
    expect(sendNotice).toHaveBeenCalledWith('s1', '喝水');
    expect(result).toMatchObject({ status: 'ok', sessionId: 's1' });
  });

  it('会话不存在判 fail', async () => {
    const result = await executeReminder({ kind: 'remind', sessionId: 's1', text: 'x' }, { sendNotice: async () => false });
    expect(result.status).toBe('fail');
  });
});

const claude: Agent = { kind: 'agent', prompt: '检查一下', cwd: '/work', backend: 'claude', session: 'new', model: 'm1', effort: 'high' };

function claudeDeps(overrides: Record<string, unknown> = {}) {
  let turnEnd: ((r: { ok: boolean; error?: string; lastText?: string; msgId?: string }) => void) | undefined;
  const manager = {
    deliverSessionMessage: vi.fn(async () => 'ok' as const),
    onTurnEnd: vi.fn((_id: string, cb: typeof turnEnd) => { turnEnd = cb; return () => { turnEnd = undefined; }; }),
    cancelScheduledMessage: vi.fn(async () => true),
    defaultConfigForAccount: vi.fn(() => ({ model: 'default-model' })),
    ...overrides,
  };
  const deps = { manager, backendFor: vi.fn(), defaultClaudeAccount: () => 'acc-default', toolkitCommand: 'cosyee-toolkit' } as unknown as AgentDeps;
  return { manager, deps, endTurn: (r: Parameters<NonNullable<typeof turnEnd>>[0]) => turnEnd?.(r) };
}
const runOf = (extra: Record<string, unknown> = {}) => ({
  id: 'run1', taskName: '巡检', number: 4, signal: never, onSession: vi.fn(), ...extra,
});

describe('executeAgent：claude 后端走 deliverSessionMessage', () => {
  it.each([true, false])('回合结束（成功 %s）时缓冲已清空，仍按消息 ID 完成任务', async ok => {
    const { deps } = claudeDeps();
    const manager = Object.assign(Object.create(Manager.prototype), deps.manager, {
      turnEndListeners: new Map(), onTurnEnd: Manager.prototype.onTurnEnd,
    }) as Manager;
    const run = runOf();
    const pending = executeAgent(claude, run, { ...deps, manager });
    const sessionId = run.onSession.mock.calls[0][0];
    // 引擎在通知回合结束前已清掉缓冲，本轮事件只随通知带来
    const runner = { snapshot: () => ({ events: [] }) } as unknown as Parameters<Manager['notifyTurnEnd']>[1];
    manager['notifyTurnEnd'](sessionId, runner, { ok, compactedInTurn: false, interrupted: false, compactRequestedInTurn: false,
      turnEvents: [{ type: 'cosyee_user', id: run.id }, { type: 'result', result: 'ok' }] });
    expect(await pending).toMatchObject({ status: ok ? 'ok' : 'fail', output: 'ok', sessionId });
  });

  it('投递带汇报指令的提示词，回合结束后返回 ok', async () => {
    const { manager, deps, endTurn } = claudeDeps();
    const run = runOf();
    const pending = executeAgent(claude, run, deps);
    await vi.waitFor(() => expect(manager.deliverSessionMessage).toHaveBeenCalled());
    const arg = (manager.deliverSessionMessage.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(arg).toMatchObject({
      msgId: 'run1', mode: 'later', source: 'system', createCwd: '/work', permissionMode: 'auto',
      handoff: { account: 'acc-default', model: 'm1', effort: 'high' },
    });
    expect(String(arg.text)).toContain('检查一下');
    expect(String(arg.text)).toContain('schedule report --run run1');
    expect(String(arg.text)).toContain('第 4 次');
    endTurn({ ok: true, lastText: '一切正常', msgId: 'other' }); // 其它消息的回合结束被忽略
    endTurn({ ok: true, lastText: '一切正常', msgId: 'run1' });
    const result = await pending;
    expect(result).toMatchObject({ status: 'ok', summary: '一切正常', output: '一切正常' });
    expect(result.sessionId).toBe(arg.toId);
    expect(run.onSession).toHaveBeenCalledWith(arg.toId);
  });

  it('回合失败判 fail；reuse 复用既有会话 ID 且无模型时取账号默认模型', async () => {
    const { manager, deps, endTurn } = claudeDeps();
    const pending = executeAgent({ ...claude, session: 'reuse', sessionId: 'existing', model: undefined }, runOf(), deps);
    await vi.waitFor(() => expect(manager.deliverSessionMessage).toHaveBeenCalled());
    const arg = (manager.deliverSessionMessage.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(arg.toId).toBe('existing');
    expect(arg.handoff).toMatchObject({ model: 'default-model' });
    endTurn({ ok: false, error: '额度不足', msgId: 'run1' });
    expect(await pending).toMatchObject({ status: 'fail', summary: '额度不足', sessionId: 'existing' });
  });

  it('目标不可用（bad_cwd / 会话不存在）判 fail', async () => {
    const bad = claudeDeps({ deliverSessionMessage: vi.fn(async () => 'bad_cwd') });
    expect(await executeAgent(claude, runOf(), bad.deps)).toMatchObject({ status: 'fail', summary: '会话工作目录不可用' });
    const missing = claudeDeps({ deliverSessionMessage: vi.fn(async () => 'not_found') });
    expect(await executeAgent(claude, runOf(), missing.deps)).toMatchObject({ status: 'fail', summary: '目标会话不存在' });
  });

  it('abort 时取消已排队消息并抛出原因', async () => {
    const { manager, deps } = claudeDeps({ deliverSessionMessage: vi.fn(() => new Promise(() => {})) });
    const controller = new AbortController();
    const pending = executeAgent(claude, runOf({ signal: controller.signal }), deps);
    controller.abort(new Error('超时'));
    await expect(pending).rejects.toThrow('超时');
    expect(manager.cancelScheduledMessage).toHaveBeenCalledWith(expect.any(String), 'run1');
  });
});

describe('executeAgent：其它后端走委派后端', () => {
  function backendDeps(run: DelegateBackend['run']) {
    const backend = { run: vi.fn(run) } as unknown as DelegateBackend;
    const deps = { manager: {}, backendFor: vi.fn(() => backend), defaultClaudeAccount: () => 'x', toolkitCommand: 'tk' } as unknown as AgentDeps;
    return { backend, deps };
  }
  const codex: Agent = { kind: 'agent', prompt: 'go', cwd: '/w', backend: 'codex', session: 'reuse', sessionId: 'bs1', account: 'route1' };

  it.each(['成功', '异常', '后端不可用'])('新任务指定账号先取得占用，%s 后释放一次', async mode => {
    const release = vi.fn();
    const acquire = vi.fn(() => ({ accountId: 'route1', bound: null, release }));
    const { deps } = backendDeps(async () => {
      expect(release).not.toHaveBeenCalled();
      if (mode === '异常') throw new Error('模拟异常');
      return { response: 'ok', stopReason: 'end_turn', sessionId: 's', accountId: 'route1', toolCalls: 0 };
    });
    deps.manager.acquireAgentAccount = acquire;
    if (mode === '后端不可用') deps.backendFor = vi.fn(() => { throw new Error('模拟不可用'); });
    const result = await executeAgent({ ...codex, session: 'new' }, runOf({ backendAccount: 'old' }), deps);
    expect(result.status).toBe(mode === '成功' ? 'ok' : 'fail');
    expect(acquire).toHaveBeenCalledWith('codex', 'route1');
    expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.backendFor).mock.invocationCallOrder[0]);
    expect(release).toHaveBeenCalledOnce();
  });

  it('无指定的新任务由后端选默认，续接缺原绑定时按指定账号保护', async () => {
    const { deps } = backendDeps(async () => ({ response: 'ok', stopReason: 'end_turn', sessionId: 's', toolCalls: 0 }));
    const acquire = vi.fn(() => null);
    deps.manager.acquireAgentAccount = acquire;
    expect((await executeAgent({ ...codex, session: 'new', account: undefined }, runOf(), deps)).status).toBe('ok');
    expect(acquire).not.toHaveBeenCalled();
    expect((await executeAgent(codex, runOf(), deps)).status).toBe('fail');
    expect(acquire).toHaveBeenCalledWith('codex', 'route1');
    expect(deps.backendFor).toHaveBeenCalledOnce();
  });

  it('end_turn 判 ok，并透传会话与账号', async () => {
    const { backend, deps } = backendDeps(async () => ({ response: '完成了', stopReason: 'end_turn', sessionId: 'bs1', accountId: 'acc9' }) as never);
    const result = await executeAgent(codex, runOf({ backendAccount: 'bound' }), deps);
    expect(result).toMatchObject({ status: 'ok', summary: '完成了', output: '完成了', sessionId: 'bs1', accountId: 'acc9' });
    expect(deps.backendFor).toHaveBeenCalledWith('codex');
    expect((backend.run as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({
      cwd: '/w', cwdExplicit: true, sessionId: 'bs1', accountId: 'bound', routeAccountId: 'route1', taskId: 'run1',
    });
  });

  it('其它 stopReason 判 fail', async () => {
    const { deps } = backendDeps(async () => ({ response: '', stopReason: 'refusal', sessionId: 's' }) as never);
    const result = await executeAgent(codex, runOf(), deps);
    expect(result.status).toBe('fail');
    expect(result.summary).toContain('refusal');
  });

  it('Codex 的 ultra / persistent 保存后执行会透传给委派后端', async () => {
    for (const effort of ['ultra', 'persistent'] as const) {
      const payload = parsePayload({ kind: 'agent', prompt: 'go', cwd: '/w', backend: 'codex', session: 'reuse', sessionId: 'bs1', account: 'route1', effort });
      if (payload.kind !== 'agent') throw new Error('应为 agent payload');
      const { backend, deps } = backendDeps(async () => ({ response: '完成了', stopReason: 'end_turn', sessionId: 'bs1' }) as never);
      await executeAgent(payload, runOf(), deps);
      const arg = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(arg.defaults).toEqual({ model: null, effort });
      expect(arg.resume).toEqual({ model: null, effort });
    }
  });

  it('Codex 未指定强度传 null 跟随模型，显式 none 保留；Kiro 不发送，其他委派后端未指定仍回退 none', async () => {
    const runWith = async (extra: Partial<Agent>) => {
      const { backend, deps } = backendDeps(async () => ({ response: '完成了', stopReason: 'end_turn', sessionId: 'bs1' }) as never);
      await executeAgent({ ...codex, ...extra }, runOf(), deps);
      return (backend.run as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    };
    const unspecified = await runWith({ effort: undefined });
    expect(unspecified.defaults).toEqual({ model: null, effort: null });
    expect(unspecified.resume).toEqual({ model: null, effort: null });
    const explicitNone = await runWith({ effort: 'none' });
    expect(explicitNone.defaults).toEqual({ model: null, effort: 'none' });
    expect(explicitNone.resume).toEqual({ model: null, effort: 'none' });
    for (const session of ['new', 'reuse'] as const) {
      const kiro = await runWith({ backend: 'kirocli', session, effort: undefined });
      expect(kiro.defaults.effort).toBeNull();
      if (session === 'reuse') expect(kiro.resume.effort).toBeNull();
    }
    const other = await runWith({ backend: 'agy', effort: undefined });
    expect(other.defaults).toEqual({ model: null, effort: 'none' });
    expect(other.resume).toEqual({ model: null, effort: 'none' });
  });

  it('BackendError 保留会话信息；普通异常判 fail', async () => {
    const withSession = backendDeps(async () => { throw new BackendError('后端炸了', 'bs2', 'a2'); });
    expect(await executeAgent(codex, runOf(), withSession.deps)).toMatchObject({ status: 'fail', summary: '后端炸了', sessionId: 'bs2', accountId: 'a2' });
    const plain = backendDeps(async () => { throw new Error('网络断了'); });
    expect(await executeAgent(codex, runOf(), plain.deps)).toMatchObject({ status: 'fail', summary: '网络断了' });
  });

  it('已 abort 时直接抛出，不调用后端', async () => {
    const { backend, deps } = backendDeps(async () => ({}) as never);
    const controller = new AbortController();
    controller.abort(new Error('已取消'));
    await expect(executeAgent(codex, runOf({ signal: controller.signal }), deps)).rejects.toThrow('已取消');
    expect(backend.run).not.toHaveBeenCalled();
  });
});

function taskOf(
  notify: ScheduleNotify,
  extra: { originSessionId?: string; stoppedReason?: string; name?: string } = {},
): ScheduleTask {
  return {
    id: 'task-1',
    spec: baseSpec({
      name: extra.name ?? '巡检',
      notify,
      originSessionId: 'originSessionId' in extra ? extra.originSessionId : 'origin-1',
    }),
    state: {
      nextAt: null, runCount: 0, consecutiveFailures: 0,
      ...(extra.stoppedReason !== undefined ? { stoppedReason: extra.stoppedReason } : {}),
    },
    createdAt: 0, updatedAt: 0,
  };
}

function notifyRunOf(status: ScheduleTaskRun['status'], extra: Partial<ScheduleTaskRun> = {}): ScheduleTaskRun {
  return { id: 'run-1', taskId: 'task-1', startedAt: 0, status, ...extra };
}

describe('notifyRun：定时任务通知', () => {
  it('成功事件广播 app 渠道并向来源会话发送通知，session 渠道不进入广播 channels', async () => {
    const broadcast = vi.fn();
    const send = vi.fn(async () => true);
    notifyRun(
      taskOf({ on: ['success'], channels: ['app', 'session'] }),
      notifyRunOf('ok', { summary: '全部正常' }),
      false,
      { sendNotice: send },
      broadcast,
    );
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith({
      t: 'schedule.notify', taskId: 'task-1', title: '巡检', body: '全部正常',
      level: 'ok', channels: ['app'],
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('origin-1', '定时任务「巡检」：全部正常');
    await Promise.resolve();
  });

  it.each([
    ['success', 'ok', false, 'success', 'ok'],
    ['attention', 'attention', false, 'attention', 'warn'],
    ['failure(fail)', 'fail', false, 'failure', 'error'],
    ['failure(timeout)', 'timeout', false, 'failure', 'error'],
    ['stopped', 'skipped', true, 'stopped', 'info'],
  ] as const)('%s 事件级别与正文', (_label, status, stopped, event, level) => {
    const broadcast = vi.fn();
    const send = vi.fn(async () => true);
    notifyRun(
      taskOf({ on: [event], channels: ['app'] }, { stoppedReason: '手动暂停' }),
      notifyRunOf(status, { summary: '摘要' }),
      stopped,
      { sendNotice: send },
      broadcast,
    );
    expect(broadcast).toHaveBeenCalledWith({
      t: 'schedule.notify', taskId: 'task-1', title: '巡检',
      body: event === 'stopped' ? '手动暂停' : '摘要',
      level, channels: ['app'],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('stopped 缺省正文、摘要缺省用 status', () => {
    const broadcast = vi.fn();
    const send = { sendNotice: vi.fn(async () => true) };
    notifyRun(taskOf({ on: ['stopped'], channels: ['app'] }), notifyRunOf('ok'), true, send, broadcast);
    expect(broadcast).toHaveBeenCalledWith({
      t: 'schedule.notify', taskId: 'task-1', title: '巡检', body: '任务已停止',
      level: 'info', channels: ['app'],
    });
    broadcast.mockClear();
    notifyRun(taskOf({ on: ['failure'], channels: ['app'] }), notifyRunOf('fail'), false, send, broadcast);
    expect(broadcast).toHaveBeenCalledWith({
      t: 'schedule.notify', taskId: 'task-1', title: '巡检', body: 'fail',
      level: 'error', channels: ['app'],
    });
  });

  it('未订阅事件、changed=false、仅 app / 仅 session 与 sessionId 优先级', () => {
    const broadcast = vi.fn();
    const send = vi.fn(async () => true);
    const notice = { sendNotice: send };
    notifyRun(taskOf({ on: ['success'], channels: ['app', 'session'] }), notifyRunOf('ok', { changed: false, summary: '无变化' }), false, notice, broadcast);
    notifyRun(taskOf({ on: ['success'], channels: ['app'] }), notifyRunOf('fail', { summary: '失败' }), false, notice, broadcast);
    expect(broadcast).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    notifyRun(taskOf({ on: ['success'], channels: ['session'] }), notifyRunOf('ok', { summary: '仅会话' }), false, notice, broadcast);
    expect(broadcast).not.toHaveBeenCalled();
    expect(send).toHaveBeenLastCalledWith('origin-1', '定时任务「巡检」：仅会话');
    send.mockClear();
    notifyRun(taskOf({ on: ['success'], channels: ['session'], sessionId: 'explicit-session' }), notifyRunOf('ok', { summary: '指定会话' }), false, notice, broadcast);
    expect(send).toHaveBeenCalledWith('explicit-session', '定时任务「巡检」：指定会话');
    broadcast.mockClear();
    send.mockClear();
    notifyRun(taskOf({ on: ['success'], channels: ['app', 'session'] }, { originSessionId: undefined }), notifyRunOf('ok', { summary: '无来源' }), false, notice, broadcast);
    expect(broadcast).toHaveBeenCalledWith({
      t: 'schedule.notify', taskId: 'task-1', title: '巡检', body: '无来源',
      level: 'ok', channels: ['app'],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('会话通知失败不向调度器抛出', async () => {
    const broadcast = vi.fn();
    const send = vi.fn(async () => { throw new Error('通知失败'); });
    expect(() => notifyRun(
      taskOf({ on: ['success'], channels: ['session'] }),
      notifyRunOf('ok', { summary: '完成' }),
      false,
      { sendNotice: send },
      broadcast,
    )).not.toThrow();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
  });
});
