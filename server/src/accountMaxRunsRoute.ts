// POST /api/account-max-runs：设置某账号的委派同时运行上限。
// maxRuns 为 null 或默认 12 时删键恢复默认；调大上限时立即唤醒正在该账号排队等待名额的委派任务。
import {
  DEFAULT_DELEGATE_MAX_RUNS,
  DELEGATE_MAX_RUNS_LIMIT,
  isAccountFamily,
  type AccountFamily,
  type DelegateAccountGroup,
} from '@cosyee/shared';
import { accountLimiterKey, delegateLimiter } from './delegate/limiter.js';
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

/** 校验 body 并写入；非法参数抛 400，账号不存在抛 404；调用方负责回 `{ ok: true }` */
export function setAccountMaxRuns(deps: HttpDeps, body: Record<string, unknown>): void {
  if (!isAccountFamily(body.family)) throw new HttpError(400, 'family 不合法');
  if (typeof body.id !== 'string' || !(body.id === 'default' || ACCOUNT_ID_RE.test(body.id))) throw new HttpError(400, 'id 不合法');
  const raw = body.maxRuns;
  if (raw !== null && (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > DELEGATE_MAX_RUNS_LIMIT)) {
    throw new HttpError(400, `maxRuns 需为 1..${DELEGATE_MAX_RUNS_LIMIT} 整数或 null`);
  }
  const family = body.family;
  const id = body.id;
  const rows = familyRows(deps, family);
  if (!rows?.some((a) => a.id === id)) throw new HttpError(404, '账号不存在');
  deps.store.setAccountMaxRuns(family, id, raw);
  delegateLimiter.updateLimit(accountLimiterKey(family, id), raw ?? DEFAULT_DELEGATE_MAX_RUNS);
  const group: DelegateAccountGroup = family;
  if (deps.onDelegateDefaultChanged) deps.onDelegateDefaultChanged(group);
  else deps.manager.notifySubagents();
}
