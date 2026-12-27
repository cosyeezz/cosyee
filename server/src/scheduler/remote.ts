import fs from 'node:fs';
import path from 'node:path';
import type { ScheduleJudge, ScheduleTaskPayload } from '@cosyee/shared';
import type { MailEnvelope, MailHandler, Mailbox } from '../collab/mailbox.js';
import { cosyeeHome } from '../paths.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import type { Workspaces } from '../workspaces.js';
import { outputTail } from './db.js';
import type { ExecutionResult } from './judge.js';
import { MAX_TIMEOUT_MS, normalizeStoredPayload, object, parseJudge, parsePayload, requiredText } from './spec.js';

export const REMOTE_GRACE_MS = 5 * 60_000;

export interface RemoteRequest {
  runId: string;
  taskName: string;
  payload: ScheduleTaskPayload;
  timeoutMs: number;
  judge: ScheduleJudge;
  number: number;
  deadline: number;
  backendAccount?: string;
}

// 信箱路由关心邮件类型；在调度模块内约束发送和接收的载荷。
type ScheduleMail = 'schedule.exec' | 'schedule.result';
type ScheduleEnvelope = Omit<MailEnvelope, 'type'> & { type: ScheduleMail };
export interface ScheduleMailbox {
  registerHandler(type: ScheduleMail, handler: MailHandler): void;
  enqueue(peer: string, type: ScheduleMail, taskId: string, turn: number, payload: Record<string, unknown>): void;
}

export function parseScheduleEnvelope(raw: Record<string, unknown>): ScheduleEnvelope | null {
  const { id, from, type, taskId, turn, payload, createdAt } = raw;
  if (type !== 'schedule.exec' && type !== 'schedule.result') return null;
  if (!isSafeId(id) || !isSafeId(taskId) || typeof from !== 'string' ||
    !/^[A-Za-z0-9_.-]{1,253}$/.test(from) || turn !== 1 ||
    !payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return { id, from, type, taskId, turn, payload: payload as Record<string, unknown>,
    createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : Date.now() };
}

// Mailbox 按邮件类型原样存储和分发。旧类型联合只用于协作模块自身的协议。
export function scheduleMailbox(mailbox: Mailbox): ScheduleMailbox {
  return mailbox as unknown as ScheduleMailbox;
}

export function receiveScheduleEnvelope(mailbox: Mailbox, envelope: ScheduleEnvelope): ReturnType<Mailbox['receive']> {
  return mailbox.receive(envelope as unknown as MailEnvelope);
}

export class RemoteSchedule {
  constructor(private readonly mailbox: ScheduleMailbox) {}

  start(
    accept: (peer: string, request: RemoteRequest) => void,
    finish: (peer: string, runId: string, result: ExecutionResult) => void,
  ): void {
    this.mailbox.registerHandler('schedule.exec', (mail, p) => {
      if (!isSafeId(p.runId) || p.runId !== mail.task_id) return;
      try {
        const { timeoutMs, number, deadline } = p;
        if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS
          || typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1
          || typeof deadline !== 'number' || !Number.isSafeInteger(deadline)) {
          throw new Error('跨机定时任务的超时、序号或截止时间不合法');
        }
        const payload = { ...object(p.payload, 'payload') };
        normalizeStoredPayload(payload);
        accept(mail.peer, {
          runId: p.runId, taskName: requiredText(p.taskName, '任务名称'), payload: parsePayload(payload),
          timeoutMs, judge: parseJudge(p.judge), number, deadline,
          backendAccount: isSafeId(p.backendAccount) ? p.backendAccount : undefined,
        });
      } catch (error) {
        this.result(mail.peer, p.runId, { status: 'fail', summary: error instanceof Error ? error.message : '跨机请求处理失败' });
      }
    });
    this.mailbox.registerHandler('schedule.result', (mail, p) => {
      if (!isSafeId(p.runId) || p.runId !== mail.task_id) return;
      const { status } = p;
      if (status !== 'ok' && status !== 'attention' && status !== 'fail' && status !== 'timeout' && status !== 'cancelled') return;
      finish(mail.peer, p.runId, {
        status, summary: typeof p.summary === 'string' ? p.summary.slice(0, 500) : undefined,
        output: typeof p.output === 'string' ? outputTail(p.output) : undefined,
        sessionId: isSafeId(p.sessionId) ? p.sessionId : undefined,
        accountId: isSafeId(p.accountId) ? p.accountId : undefined,
        exitCode: typeof p.exitCode === 'number' && Number.isSafeInteger(p.exitCode) ? p.exitCode : undefined,
      });
    });
  }

  send(peer: string, request: RemoteRequest): void {
    this.mailbox.enqueue(peer, 'schedule.exec', request.runId, 1, { ...request });
  }

  result(peer: string, runId: string, result: ExecutionResult): void {
    this.mailbox.enqueue(peer, 'schedule.result', runId, 1, { runId, ...result });
  }
}

export function remoteScriptCwd(cwd: string | undefined, workspaces: Pick<Workspaces, 'list'>): string {
  try {
    const real = fs.realpathSync(cwd ?? cosyeeHome());
    if (fs.statSync(real).isDirectory() && workspaces.list().list.some((workspace) => {
      try {
        const rel = path.relative(fs.realpathSync(workspace.path), real);
        return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
      } catch {
        return false;
      }
    })) return real;
  } catch { /* 目录无法访问 */ }
  throw new Error('跨机脚本工作目录必须在对端已登记的工作区内');
}

