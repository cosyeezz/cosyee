import type { ScheduleTaskPayload } from '@cosyee/shared';
import type { ExecutionResult } from '../../scheduler/judge.js';
import type { NoticeSender } from './notice.js';

/** 旧 scheduler/executors/remind.ts 的新版：改走注入的 NoticeSender，结果契约不变。 */
export async function executeReminder(
  payload: Extract<ScheduleTaskPayload, { kind: 'remind' }>,
  notice: NoticeSender,
): Promise<ExecutionResult> {
  const sent = await notice.sendNotice(payload.sessionId, payload.text);
  return sent
    ? { status: 'ok', summary: '已发送提醒', sessionId: payload.sessionId }
    : { status: 'fail', summary: '会话不存在或无法接收提醒', sessionId: payload.sessionId };
}
