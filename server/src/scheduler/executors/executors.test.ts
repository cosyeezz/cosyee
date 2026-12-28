import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ScheduleNotify, ScheduleTask, ScheduleTaskPayload, ScheduleTaskRun } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduledPrompt } from './scheduledPrompt.js';
import { executeReminder } from './remind.js';
import { executeScript } from './script.js';
import { baseSpec } from '../fixtures.js';
import { notifyRun } from '../notify.js';

type Script = Extract<ScheduleTaskPayload, { kind: 'script' }>;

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
    const result = await executeReminder({ kind: 'remind', sessionId: 's1', text: '喝水' }, { sendNotice }, 'run-1');
    expect(sendNotice).toHaveBeenCalledWith('s1', '喝水', 'schedule:run-1:remind');
    expect(result).toMatchObject({ status: 'ok', sessionId: 's1' });
  });

  it('会话不存在判 fail', async () => {
    const result = await executeReminder({ kind: 'remind', sessionId: 's1', text: 'x' }, { sendNotice: async () => false }, 'run-1');
    expect(result.status).toBe('fail');
  });
});

it('automation 和历史会话使用相同的运行编号与汇报命令', () => {
  const text = scheduledPrompt('检查一下', {
    id: 'run1', taskName: '巡检', number: 4, signal: never, onSession: vi.fn(),
  }, 'cosyee-toolkit');
  expect(text).toContain('检查一下\n\n这是定时任务「巡检」第 4 次运行（runId=run1）');
  expect(text).toContain('cosyee-toolkit schedule report --run run1 --status ok|fail|attention');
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
    expect(send).toHaveBeenCalledWith('origin-1', '定时任务「巡检」：全部正常', 'schedule:run-1:success');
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
    expect(send).toHaveBeenLastCalledWith('origin-1', '定时任务「巡检」：仅会话', 'schedule:run-1:success');
    send.mockClear();
    notifyRun(taskOf({ on: ['success'], channels: ['session'], sessionId: 'explicit-session' }), notifyRunOf('ok', { summary: '指定会话' }), false, notice, broadcast);
    expect(send).toHaveBeenCalledWith('explicit-session', '定时任务「巡检」：指定会话', 'schedule:run-1:success');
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
