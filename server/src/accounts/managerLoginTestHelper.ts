import type { AccountKind, LoginFlowStatus, LoginFlowView, StartLoginInput } from '@cosyee/shared';
import { vi } from 'vitest';
import { createAgyAdapter } from './adapters/agy.js';
import { createClaudeAdapter } from './adapters/claude.js';
import { createCodebuddyAdapter } from './adapters/codebuddy.js';
import { createCodexAdapter } from './adapters/codex.js';
import { createDshAdapter } from './adapters/dsh.js';
import { createKiroAdapter } from './adapters/kiro.js';
import { createManagerAdapterDeps } from './adapters/managers.js';
import { createPiAdapter } from './adapters/pi.js';
import type { AccountDatabase, AccountKey } from './database.js';
import { createAccountFacade, type AccountFacadeBaseDeps } from './facade.js';
import { LoginTargets } from './loginTargets.js';
import { createRouteResolver } from './route.js';
import type { AccountAdapter } from './types.js';

// 每个协议用真实管理器，其他类型不启动；任何误调都会因缺少依赖立即失败。
type Sources = Parameters<typeof createManagerAdapterDeps>[0];
export function loginDeps<K extends Exclude<AccountKind, 'api'>>(kind: K, manager: Sources[K extends 'claude' ? 'accounts' : K], accountDb: AccountDatabase) {
  return createManagerAdapterDeps({ [kind === 'claude' ? 'accounts' : kind]: manager, accountDb } as unknown as Sources)[kind];
}

/** 模拟迁移遗留的重复账号，使身份一致性检查无法替代查重。 */
export function occupyIdentity(db: AccountDatabase, key: AccountKey) {
  const row = db.get(key)!;
  const id = 'occupied1';
  db.write([{ op: 'add', family: key.family, place: 'vm', vmId: 'legacy', directoryPlace: 'vm', api: row.api, account: {
    id, dir: row.dir + '-occupied', label: 'other', createdAt: 1, identityHash: row.identityHash,
    ...(row.provider && { provider: row.provider, authType: row.authType }),
  } }]);
  return () => db.write([{ op: 'remove', at: 2, key: { family: key.family, id } }]);
}

const adapters = {
  claude: createClaudeAdapter, kiro: createKiroAdapter, agy: createAgyAdapter, codex: createCodexAdapter,
  pi: createPiAdapter, codebuddy: createCodebuddyAdapter, dsh: createDshAdapter,
} as { [K in Exclude<AccountKind, 'api'>]: (deps: never) => AccountAdapter };

/** 管理器业务用例通过真实门面登录，超时、提交和清理与生产走同一条路。用完要 dispose。 */
export function loginFacade<K extends Exclude<AccountKind, 'api'>>(
  kind: K, manager: Parameters<typeof loginDeps<K>>[1], db: AccountDatabase, over: Partial<AccountFacadeBaseDeps> = {},
) {
  const adapter = adapters[kind](loginDeps(kind, manager, db) as never);
  const facade = createAccountFacade({
    db, loginTargets: new LoginTargets(() => {}), adapters: { [kind]: adapter } as Record<AccountKind, AccountAdapter>,
    routeResolver: createRouteResolver({ placeOf: ref => db.placeOf({ family: adapter.family, id: ref.accountId }), vmIdOf: ref => db.vmIdOf({ family: adapter.family, id: ref.accountId }), nodeIdOfNamespace: () => null }),
    vmLifecycle: { acquire: async () => { throw new Error('本机登录不应占用虚拟机'); } } as never,
    checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
    management: {} as never, updateLimit: vi.fn(), onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: () => ({ ok: true }),
    readNetworkBinding: () => ({ status: 'none' }), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn(), ...over,
  });
  const start = (input: Partial<StartLoginInput> = {}) =>
    facade.startLogin({ kind, route: { place: 'host' }, ...input } as StartLoginInput).flowId;
  async function wait(flowId: string, status: LoginFlowStatus): Promise<LoginFlowView> {
    await vi.waitFor(() => {
      const view = facade.getLogin(flowId);
      if (view?.status !== status) throw new Error(`登录状态 ${view?.status}，应为 ${status}：${view?.error ?? ''}`);
    }, { interval: 5, timeout: 3000 });
    return facade.getLogin(flowId)!;
  }
  /** 不需要浏览器的登录，直接等到完成并返回账号编号。 */
  const add = async (input: Partial<StartLoginInput> = {}) => (await wait(start(input), 'done')).accountId!;
  return { facade, start, wait, add };
}
