// POST /api/account-max-runs：设置某账号的委派同时运行上限。
// maxRuns 为 null 或默认 12 时删键恢复默认；调大上限时立即唤醒正在该账号排队等待名额的委派任务。
import {
  DEFAULT_DELEGATE_MAX_RUNS,
  DELEGATE_MAX_RUNS_LIMIT,
} from '@cosyee/shared';
import { accountKey, requireAccount } from './accountSnapshotRoute.js';
import { accountLimiterKey, delegateLimiter } from './delegate/limiter.js';
import type { HttpDeps } from './http.js';
import { HttpError } from './workspaces.js';

/** 校验 body 并写入；非法参数抛 400，账号不存在抛 404；调用方负责回 `{ ok: true }` */
export function setAccountMaxRuns(deps: HttpDeps, body: Record<string, unknown>): void {
  const key = accountKey(body);
  const raw = body.maxRuns;
  if (raw !== null && (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > DELEGATE_MAX_RUNS_LIMIT)) {
    throw new HttpError(400, `maxRuns 需为 1..${DELEGATE_MAX_RUNS_LIMIT} 整数或 null`);
  }
  const db = deps.store.accountDb;
  requireAccount(db, key);
  db.write([{ op: 'patch', key, patch: { maxRuns: raw } }]);
  try {
    delegateLimiter.updateLimit(accountLimiterKey(key.family, key.id), raw ?? DEFAULT_DELEGATE_MAX_RUNS);
  } catch { /* 上限已提交，仍需通知订阅者 */ }
  try {
    if (deps.onDelegateDefaultChanged) deps.onDelegateDefaultChanged(key.family);
    else deps.manager.notifySubagents();
  } catch { /* 上限已提交 */ }
}
