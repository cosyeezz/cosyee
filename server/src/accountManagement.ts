import type { AccountKey, ServerMsg } from '@cosyee/shared';
import { beginAccountMutation } from './accountMutation.js';
import { readAccountUsage } from './accountUsage.js';
import { createManagementSources, createManagerAdapterDeps } from './accounts/adapters/managers.js';
import { createAccountFacade, type AccountFacadeBaseDeps } from './accounts/facade.js';
import { createManageRoutes, loginPush, type ManageRouteDeps } from './accounts/manageRoutes.js';
import type { AccountService } from './accounts/account-service.js';
import { accountLimiterKey, delegateLimiter } from './delegate/limiter.js';
import { accountNetwork } from './egress/accountNetwork.js';
import type { TopologyService } from './egress/topology.js';

type Sources = Parameters<typeof createManagerAdapterDeps>[0] & {
  accountDb: AccountFacadeBaseDeps['db'];
  accountSnapshots: Pick<AccountService, 'revision' | 'result' | 'accountUsage' | 'purge'>;
};

export function assembleAccountManagement(o: Pick<AccountFacadeBaseDeps, 'routeResolver' | 'vmLifecycle' | 'onDelegateDefaultChanged' | 'guest'> & {
  topology: TopologyService | undefined;
  forceRemove?(ref: import('@cosyee/shared').AccountRef): Promise<void>;
  sources: Sources;
  boundSessionCount(id: string): number;
  broadcast(msg: ServerMsg): void;
  openLogin: NonNullable<ManageRouteDeps['openLogin']>;
}) {
  const { sources, routeResolver, vmLifecycle, onDelegateDefaultChanged } = o;
  const { accountDb: db, accountSnapshots, accounts, agy, codex, codebuddy, pi, dsh } = sources;
  const usage = { accounts, accountSnapshots, agyAccounts: agy, codexAccounts: codex,
    codebuddyAccounts: codebuddy, piAccounts: pi, dshAccounts: dsh };
  const facade = createAccountFacade({
    ...accountNetwork(o.topology), db, routeResolver, vmLifecycle, onDelegateDefaultChanged,
    adapterDeps: createManagerAdapterDeps(sources), management: createManagementSources(sources),
    checkUsage: key => readAccountUsage(usage, db, key, o.boundSessionCount),
    updateLimit: (key, limit) => delegateLimiter.updateLimit(accountLimiterKey(key.family, key.id), limit),
    forceRemove: o.forceRemove, guest: o.guest,
    purgeAccount: request => accountSnapshots.purge(request),
    onLoginEvent: event => o.broadcast(loginPush(event)),
  });
  const manageRoutes = createManageRoutes({ facade, openLogin: o.openLogin,
    beginAccountMutation: () => beginAccountMutation(accountSnapshots, () => db.revision),
  });
  return { facade, manageRoutes };
}

export function canReceiveGlobal(msg: ServerMsg, agent: boolean) {
  return !agent || (msg.t !== 'engine.topology' && msg.t !== 'accounts.login');
}

export function kiroLoginCommitted(o: {
  project(): void;
  invalidate(id: string): void;
  resetProviders(key: AccountKey): void;
  reset(type: 'kirocli' | 'claude', id: string): void;
  notifyAccount(reload: boolean): void;
  notifySubagentAccounts(): void;
}) {
  return (id: string, relogin: boolean) => {
    o.project();
    o.invalidate(id);
    // 重登的代次变更已由 AccountService 同步作废令牌、重置提供方。
    if (!relogin) o.resetProviders({ family: 'claude', id });
    else {
      o.reset('kirocli', id);
      o.reset('claude', id);
    }
    o.notifyAccount(false);
    o.notifySubagentAccounts();
  };
}
