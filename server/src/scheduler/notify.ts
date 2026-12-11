import type { ScheduleNotifyEvent, ScheduleTask, ScheduleTaskRun, ServerMsg } from '@cosyee/shared';
import type { Manager } from '../claude/manager.js';

const levels = { success: 'ok', attention: 'warn', failure: 'error', stopped: 'info' } as const;

export function notifyRun(
  task: ScheduleTask,
  run: ScheduleTaskRun,
  stopped: boolean,
  manager: Pick<Manager, 'sendNotice'>,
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
      void manager.sendNotice(sessionId, '定时任务「' + title + '」：' + body).catch(() => {});
    }
  }
}
