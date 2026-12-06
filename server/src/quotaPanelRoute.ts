// POST /api/quota-panel-account：设置某账号是否在额度面板显示。
// 名单（quotaPanelAccounts）未设置 = 全部显示；首次设置时先用「当前全部账号」初始化成显式列表，此后新增账号默认不显示。
import { ACCOUNT_FAMILIES, isAccountFamily, type AccountFamily, type DelegateAccountGroup } from '@cosyee/shared';
import type { HttpDeps } from './http.js';
import { ACCOUNT_ID_RE, HttpError } from './workspaces.js';

type Rows = { id: string }[] | null | undefined;

function familyRows(deps: HttpDeps, family: AccountFamily): Rows {
  switch (family) {
    case 'claude': return deps.accounts?.list().list;
    case 'agy': return deps.agyAccounts?.list({ probe: false }).list;
    case 'codex': return deps.codexAccounts?.list({ probe: false }).list;
    case 'codebuddy': return deps.codebuddyAccounts?.list().list;
    case 'dsh': return deps.dshAccounts?.list({ probe: false }).list;
    case 'pi': return deps.piAccounts?.list().list;
  }
}

/** 当前全部账号（所有 family）的 `${family}:${id}` */
export function allQuotaAccountKeys(deps: HttpDeps): string[] {
  const keys: string[] = [];
  for (const family of ACCOUNT_FAMILIES) for (const a of familyRows(deps, family) ?? []) keys.push(`${family}:${a.id}`);
  return keys;
}

/** 校验 body 并写入；非法参数抛 400，账号不存在抛 404；调用方负责回 `{ ok: true }` */
export function setQuotaPanelAccount(deps: HttpDeps, body: Record<string, unknown>): void {
  if (!isAccountFamily(body.family)) throw new HttpError(400, 'family 不合法');
  if (typeof body.id !== 'string' || !(body.id === 'default' || ACCOUNT_ID_RE.test(body.id))) throw new HttpError(400, 'id 不合法');
  if (typeof body.shown !== 'boolean') throw new HttpError(400, 'shown 需为布尔值');
  const family = body.family;
  const id = body.id;
  const rows = familyRows(deps, family);
  if (!rows?.some((a) => a.id === id)) throw new HttpError(404, '账号不存在');
  deps.store.setShownInQuota(family, id, body.shown, allQuotaAccountKeys(deps));
  const group: DelegateAccountGroup = family;
  if (deps.onDelegateDefaultChanged) deps.onDelegateDefaultChanged(group);
  else deps.manager.notifySubagents();
}
