// POST /api/quota-panel-account：设置某账号是否在额度面板显示。
// 名单（quotaPanelAccounts）未设置 = 全部显示；首次设置时先用「当前全部账号」初始化成显式列表，此后新增账号默认不显示。
import { accountKey, requireAccount } from './accountSnapshotRoute.js';
import type { HttpDeps } from './http.js';
import { HttpError } from './workspaces.js';

/** 校验 body 并写入；非法参数抛 400，账号不存在抛 404；调用方负责回 `{ ok: true }` */
export function setQuotaPanelAccount(deps: HttpDeps, body: Record<string, unknown>): void {
  const key = accountKey(body);
  if (typeof body.shown !== 'boolean') throw new HttpError(400, 'shown 需为布尔值');
  const db = deps.store.accountDb;
  requireAccount(db, key);
  db.write([{ op: 'shown', key, shown: body.shown }]);
  try {
    if (deps.onDelegateDefaultChanged) deps.onDelegateDefaultChanged(key.family);
    else deps.manager.notifySubagents();
  } catch { /* 显示偏好已提交 */ }
}
