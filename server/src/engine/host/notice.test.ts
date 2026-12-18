import type {
  ScheduleNotify, ScheduleTask, ScheduleTaskRun,
} from '@cosyee/shared';
import { describe, expect, it, vi } from 'vitest';
import { baseSpec } from '../../scheduler/fixtures.js';
import { createNotice, sendNotice, type NoticeDeps } from './notice.js';
import { notifyRun } from './notify.js';
import { executeReminder } from './remind.js';

describe('notice：系统通知投递', () => {
  it('会话存在：透传 sessionId/text/source/mode，返回 true', async () => {
    const deliver = vi.fn(async () => 'ok' as const);
    const warn = vi.fn();
    const deps: NoticeDeps = { deliver, warn };
    expect(await sendNotice('session-12345678', '你好', deps)).toBe(true);
    expect(deliver).toHaveBeenCalledWith({
      sessionId: 'session-12345678', text: '你好', source: 'system', mode: 'queue',
    });
    expect(warn).not.toHaveBeenCalled();

    deliver.mockClear();
    expect(await sendNotice('s2', '插话', { deliver, warn, mode: 'steer' }, '/work')).toBe(true);
    expect(deliver).toHaveBeenCalledWith({
      sessionId: 's2', text: '插话', source: 'system', mode: 'steer', fallbackCwd: '/work',
    });

    const sender = createNotice({ deliver, warn });
    expect(await sender.sendNotice('s3', '提醒')).toBe(true);
    expect(deliver).toHaveBeenLastCalledWith({
      sessionId: 's3', text: '提醒', source: 'system', mode: 'queue',
    });
  });

  it('会话不存在：deliver 返回 not_found 时 false 且不告警', async () => {
    const deliver = vi.fn(async () => 'not_found' as const);
    const warn = vi.fn();
    expect(await sendNotice('missing-session', '你好', { deliver, warn })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('投递失败：捕获异常、记录告警并返回 false', async () => {
    const error = new Error('写入失败');
    const deliver = vi.fn(async () => { throw error; });
    const warn = vi.fn();
    expect(await sendNotice('session-12345678', '你好', { deliver, warn })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[notice] 补发内部通知失败 (session-):', error);
  });

  it('投递失败且告警回调自身抛错：仍返回 false 不向调用方抛出', async () => {
    const deliver = vi.fn(async () => { throw new Error('写入失败'); });
    const warn = vi.fn(() => { throw new Error('日志坏了'); });
    await expect(sendNotice('session-12345678', '你好', { deliver, warn })).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('remind：提醒执行器', () => {
  it('发送成功判 ok', async () => {
    const send = vi.fn(async () => true);
    const result = await executeReminder(
      { kind: 'remind', sessionId: 's1', text: '喝水' },
      { sendNotice: send },
    );
    expect(send).toHaveBeenCalledWith('s1', '喝水');
    expect(result).toMatchObject({ status: 'ok', summary: '已发送提醒', sessionId: 's1' });
  });

  it('会话不存在判 fail；投递失败也判 fail 并告警', async () => {
    const missing = await executeReminder(
      { kind: 'remind', sessionId: 's1', text: 'x' },
      { sendNotice: async () => false },
    );
    expect(missing).toEqual({
      status: 'fail', summary: '会话不存在或无法接收提醒', sessionId: 's1',
    });

    const warn = vi.fn();
    const deliver = vi.fn(async () => { throw new Error('断开'); });
    const failed = await executeReminder(
      { kind: 'remind', sessionId: 's2', text: 'y' },
      createNotice({ deliver, warn }),
    );
    expect(failed.status).toBe('fail');
    expect(failed.summary).toBe('会话不存在或无法接收提醒');
    expect(warn).toHaveBeenCalledTimes(1);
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

describe('notify：定时任务通知', () => {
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
      taskOf(
        { on: [event], channels: ['app'] },
        { stoppedReason: '手动暂停' },
      ),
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
    notifyRun(
      taskOf({ on: ['stopped'], channels: ['app'] }),
      notifyRunOf('ok'),
      true,
      send,
      broadcast,
    );
    expect(broadcast).toHaveBeenCalledWith({
      t: 'schedule.notify', taskId: 'task-1', title: '巡检', body: '任务已停止',
      level: 'info', channels: ['app'],
    });
    broadcast.mockClear();
    notifyRun(
      taskOf({ on: ['failure'], channels: ['app'] }),
      notifyRunOf('fail'),
      false,
      send,
      broadcast,
    );
    expect(broadcast).toHaveBeenCalledWith({
      t: 'schedule.notify', taskId: 'task-1', title: '巡检', body: 'fail',
      level: 'error', channels: ['app'],
    });
  });

  it('未订阅事件、changed=false、仅 app / 仅 session 与 sessionId 优先级', () => {
    const broadcast = vi.fn();
    const send = vi.fn(async () => true);
    const notice = { sendNotice: send };

    notifyRun(
      taskOf({ on: ['success'], channels: ['app', 'session'] }),
      notifyRunOf('ok', { changed: false, summary: '无变化' }),
      false, notice, broadcast,
    );
    notifyRun(
      taskOf({ on: ['success'], channels: ['app'] }),
      notifyRunOf('fail', { summary: '失败' }),
      false, notice, broadcast,
    );
    expect(broadcast).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    notifyRun(
      taskOf({ on: ['success'], channels: ['session'] }),
      notifyRunOf('ok', { summary: '仅会话' }),
      false, notice, broadcast,
    );
    expect(broadcast).not.toHaveBeenCalled();
    expect(send).toHaveBeenLastCalledWith('origin-1', '定时任务「巡检」：仅会话');

    send.mockClear();
    notifyRun(
      taskOf({ on: ['success'], channels: ['session'], sessionId: 'explicit-session' }),
      notifyRunOf('ok', { summary: '指定会话' }),
      false, notice, broadcast,
    );
    expect(send).toHaveBeenCalledWith('explicit-session', '定时任务「巡检」：指定会话');

    // 没有可用会话 ID 时只广播 app，不发送会话通知
    broadcast.mockClear();
    send.mockClear();
    notifyRun(
      taskOf({ on: ['success'], channels: ['app', 'session'] }, { originSessionId: undefined }),
      notifyRunOf('ok', { summary: '无来源' }),
      false, notice, broadcast,
    );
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
