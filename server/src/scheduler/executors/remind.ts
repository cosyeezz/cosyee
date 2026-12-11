import type { ScheduleTaskPayload } from '@cosyee/shared';
import type { Manager } from '../../claude/manager.js';
import type { ExecutionResult } from '../judge.js';

export async function executeReminder(
  payload: Extract<ScheduleTaskPayload, { kind: 'remind' }>,
  manager: Pick<Manager, 'sendNotice'>,
): Promise<ExecutionResult> {
  const sent = await manager.sendNotice(payload.sessionId, payload.text);
  return sent
    ? { status: 'ok', summary: '已发送提醒', sessionId: payload.sessionId }
    : { status: 'fail', summary: '会话不存在或无法接收提醒', sessionId: payload.sessionId };
}
