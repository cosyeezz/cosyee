import type { ScheduleTaskPayload } from '@cosyee/shared';
import type { ExecutionResult } from '../judge.js';
import type { NoticeSender } from '../notify.js';

export async function executeReminder(
  payload: Extract<ScheduleTaskPayload, { kind: 'remind' }>,
  notice: NoticeSender,
  runId: string,
): Promise<ExecutionResult> {
  const sent = await notice.sendNotice(payload.sessionId, payload.text, `schedule:${runId}:remind`);
  return sent
    ? { status: 'ok', summary: '已发送提醒', sessionId: payload.sessionId }
    : { status: 'fail', summary: '会话不存在或无法接收提醒', sessionId: payload.sessionId };
}
