import type { ScheduleNotifyEvent, ScheduleTask, ScheduleTaskRun, ServerMsg } from '@cosyee/shared';

/** 向会话投递系统通知；会话不存在或无法投递返回 false */
export interface NoticeSender {
  sendNotice(sessionId: string, text: string, key: string): Promise<boolean>;
}

const levels = { success: 'ok', attention: 'warn', failure: 'error', stopped: 'info' } as const;

export function notifyRun(
  task: ScheduleTask,
  run: ScheduleTaskRun,
  stopped: boolean,
  notice: NoticeSender,
  broadcast: (msg: ServerMsg) => void,
): void {
  const events: ScheduleNotifyEvent[] = [];
  if (run.status === 'ok' && run.changed !== false) events.push('success');
  if (run.status === 'attention') events.push('attention');
  if (run.status === 'fail' || run.status === 'timeout') events.push('failure');
  if (stopped) events.push('stopped');
  const { notify, originSessionId } = task.spec;
  for (const event of events) {
    if (!notify.on.includes(event)) continue;
    const body = event === 'stopped' ? task.state.stoppedReason ?? '任务已停止' : run.summary ?? run.status;
    const title = task.spec.name;
    const channels = notify.channels.filter((channel) => channel !== 'session');
    if (channels.length) broadcast({ t: 'schedule.notify', taskId: task.id, title, body, level: levels[event], channels });
    const sessionId = notify.sessionId ?? originSessionId;
    if (sessionId && notify.channels.includes('session')) {
      void notice.sendNotice(sessionId, '定时任务「' + title + '」：' + body, `schedule:${run.id}:${event}`).catch(() => {});
    }
  }
}
