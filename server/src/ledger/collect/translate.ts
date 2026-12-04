// 选中翻译用量采集（translate/service.ts 的 onUsage 挂钩）：layer='translate'，记在翻译所在的会话名下。
// 所有函数内部 try/catch，绝不抛错、绝不阻塞。
import type { CachePoint, LedgerAccountKind, LedgerBackend } from '@cosyee/shared';
import { cachePointToRequest, emitLedgerRequest } from './common.js';

export interface TranslateUsageMeta {
  backend: LedgerBackend;
  account: string;
  accountKind: LedgerAccountKind;
  /** 发起翻译的会话 id */
  session: string;
  at: number;
}

/** 账本请求 id：带会话前缀，避免与同后端其它请求（如委派）的主键 (backend, id) 冲突 */
export function translateRequestId(session: string, pointId: string): string {
  return `translate:${session}:${pointId}`;
}

/** 将翻译上报的单个 CachePoint 写入账本（同 id 的点重发会覆盖，输出只增不减由账本 upsert 处理） */
export function recordTranslateUsage(point: CachePoint, meta: TranslateUsageMeta): void {
  try {
    if (!point.id) return;
    const req = cachePointToRequest(point, {
      backend: meta.backend,
      id: translateRequestId(meta.session, point.id),
      at: meta.at,
      account: meta.account,
      accountKind: meta.accountKind,
      session: meta.session,
      layer: 'translate',
      agent: null,
      toolUseId: null,
      effort: null,
    });
    emitLedgerRequest(req);
  } catch { /* 绝不影响正常请求 */ }
}
