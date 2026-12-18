import type { SendMode } from '@cosyee/shared';

export type NoticeDeliveryResult = 'ok' | 'not_found';

export interface NoticeMessage {
  sessionId: string;
  text: string;
  source: 'system';
  mode: SendMode;
  /** 旧 sendNotice 的可选回退目录；没有持久会话时由装配层决定是否据此创建会话。 */
  fallbackCwd?: string;
}

export type NoticeDeliver = (message: NoticeMessage) => Promise<NoticeDeliveryResult>;

export interface NoticeDeps {
  /** 投递实现由装配层注入：建议用 MainSessions.deliver / MainSessions.observe。 */
  deliver: NoticeDeliver;
  /** 缺省 'queue'：空闲启动回合，忙碌排队；旧引擎层的默认 next 与新层 queue 最接近。 */
  mode?: SendMode;
  /** 失败日志；缺省 console.warn，格式与旧 Manager.sendNotice 对齐。 */
  warn?: (message: string, error: unknown) => void;
}

export interface NoticeSender {
  sendNotice(sessionId: string, text: string, fallbackCwd?: string): Promise<boolean>;
}

function defaultWarn(message: string, error: unknown): void {
  console.warn(message, error instanceof Error ? error.message : error);
}

/** 向已有会话投递系统通知；会话不存在返回 false，投递异常记录日志后返回 false，不抛出。 */
export async function sendNotice(
  sessionId: string,
  text: string,
  deps: NoticeDeps,
  fallbackCwd?: string,
): Promise<boolean> {
  try {
    const message: NoticeMessage = {
      sessionId,
      text,
      source: 'system',
      mode: deps.mode ?? 'queue',
      ...(fallbackCwd !== undefined ? { fallbackCwd } : {}),
    };
    return await deps.deliver(message) === 'ok';
  } catch (error) {
    try {
      (deps.warn ?? defaultWarn)(`[notice] 补发内部通知失败 (${sessionId.slice(0, 8)}):`, error);
    } catch {
      /* 告警回调自身失败不应影响通知返回值 */
    }
    return false;
  }
}

export function createNotice(deps: NoticeDeps): NoticeSender {
  return {
    sendNotice: (sessionId, text, fallbackCwd) => sendNotice(sessionId, text, deps, fallbackCwd),
  };
}
