import { isMainEngineId, type MainEngineId } from '@cosyee/shared';
import type { AccountBatch } from './index.js';

type Sources = {
  claude: { activeId(): string | null; sessionAccountState(id: string): { missing: boolean } } | null;
} & Record<Exclude<MainEngineId, 'claude'>, { accountFor(id: string): unknown } | null>;

/** 账号源在启动过程中陆续就绪；每次读取使用当前实例。 */
export function summaryAccounts(accountBinding: (id: string) => { engine: string; accountId?: string }, sources: Sources) {
  const missing = (engine: Exclude<MainEngineId, 'claude'>) => (_id: string, accountId?: string) =>
    !accountId || !sources[engine]?.accountFor(accountId);
  const checks: Record<MainEngineId, (id: string, accountId?: string) => boolean> = {
    claude: (id, accountId) => accountId && sources.claude ? sources.claude.sessionAccountState(id).missing : false,
    agy: missing('agy'), codex: missing('codex'), pi: missing('pi'), codebuddy: missing('codebuddy'),
    dsh: missing('dsh'), kirocli: missing('kirocli'),
  };
  return {
    accountBinding,
    accountOf(id: string, batch?: AccountBatch) {
      const b = accountBinding(id);
      if (b.accountId || !isMainEngineId(b.engine)) return b.accountId ?? null;
      if (!batch) return sources.claude?.activeId() ?? null;
      if (batch.active === undefined) batch.active = sources.claude?.activeId() ?? null;
      return batch.active;
    },
    accountMissingOf(id: string) {
      const b = accountBinding(id);
      if (!isMainEngineId(b.engine)) return false;
      return checks[b.engine](id, b.accountId);
    },
  };
}
