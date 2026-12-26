import type { AccountKey, AccountUsage } from '@cosyee/shared';
import { accountUseCount } from './accounts/account-purge.js';
import type { AccountDatabase } from './accounts/database.js';
import { snapshotRead } from './accounts/manageMutations.js';
import type { AccountSnapshots } from './accountSnapshotRoute.js';

type Pool = { runningCount(id: string): number };
type UsageSources = {
  accounts: Pool;
  agyAccounts: Pool;
  codexAccounts: Pool;
  codebuddyAccounts: Pool;
  dshAccounts: Pool;
  piAccounts: { running(id: string): number };
  accountSnapshots: Pick<AccountSnapshots, 'accountUsage'>;
};

export function readAccountUsage(sources: UsageSources, db: AccountDatabase, key: AccountKey,
  boundSessionCount: (id: string) => number, visible = true): AccountUsage {
  return snapshotRead(() => {
    const { family, id } = key;
    const view = visible ? sources.accountSnapshots?.accountUsage?.(key) : undefined;
    const pools = {
      claude: () => sources.accounts?.runningCount(id), agy: () => sources.agyAccounts?.runningCount(id),
      pi: () => sources.piAccounts?.running(id), codex: () => sources.codexAccounts?.runningCount(id),
      codebuddy: () => sources.codebuddyAccounts?.runningCount(id), dsh: () => sources.dshAccounts?.runningCount(id),
    };
    const running = pools[family]();
    const bindings: Partial<Record<AccountKey['family'], (id: string) => number>> = { claude: boundSessionCount };
    const boundSessions = bindings[family] ? bindings[family](id) : 0;
    const operations = accountUseCount(db, key, 'operation');
    if (visible && (!view || typeof view.isDefault !== 'boolean' || !Array.isArray(view.delegateDefault) ||
      ![view.running, running, operations, boundSessions].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0))) {
      throw new Error('无法确认账号占用');
    }
    // 同一任务可同时持有租约、计入运行池；普通后台采集不属于运行任务。
    return {
      running: Math.max(view?.running ?? 0, running ?? 0, operations), boundSessions,
      isDefault: view?.isDefault ?? false,
      ...(view?.isDefault ? { nextDefault: view.nextDefault ?? null } : {}),
      delegateDefault: view?.delegateDefault ?? [],
    };
  });
}
