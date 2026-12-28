// Kiro CLI 适配器的账号宿主接线：端点/凭据来自新 egress KiroPool，令牌与余额复用旧 KiroTokenSource/KiroService，
// 账号列表、登录态与 loginId 复用旧 KirocliAccountSource（不另建「Kiro 当前账号」状态）。
import { backendForGroup, type AccountRef, type EngineAccountInfo, type KiroBalance, type QuotaWindow } from '@cosyee/shared';
import { hasKiroCredential, isVmKiro, readApiConfig } from '../../accounts/api-config.js';
import type { KirocliAccountSource } from '../../accounts/kirocli-env.js';
import { resolveKiroCliInfo } from '../../delegate/kirocli.js';
import type { KiroAccessToken } from '../../kiro/accessToken.js';
import type { GuestInstall, KiroEndpoint, KiroEndpoints } from '../contract.js';
import { EngineFault, fault } from '../contract.js';
import type { Account, AdapterOptions } from '../adapters/acp/adapter.js';
import type { KiroAccess, KiroAccessProvider } from '../adapters/kirocli/index.js';

/** 旧 KiroTokenSource 的只读调用面（按账号 id 读取账号配置里的 credentialId，内部有短缓存与 single-flight）。 */
export interface KiroTokenReader {
  apiKey(accountId: string): string | null;
  accessToken(accountId: string): Promise<KiroAccessToken>;
}

/** 旧 KiroService.balance/cachedBalance 的只读调用面；balance 内部会写余额缓存。 */
export interface KiroBalanceSource {
  balance(accountId: string): Promise<KiroBalance>;
  cachedBalance(accountId: string): KiroBalance | null;
}

/** 旧 KirocliAccountSource 的公开调用面。 */
export type KiroAccountSource = Pick<KirocliAccountSource, 'check' | 'accountFor' | 'activeAccount'>
  & Partial<Pick<KirocliAccountSource, 'displayHome'>>;

export interface KiroHostOptions {
  /** 账号列表（旧账号服务 listKiroAccounts）；用于列表投影与校验凭据归属。 */
  listKiroAccounts(): Array<{ id: string; dir: string; label: string }>;
  accountSource: KiroAccountSource;
  pool: Pick<KiroEndpoints, 'resolve'>;
  tokens: KiroTokenReader;
  service: KiroBalanceSource;
  /** 测试替换：读账号当前 cosyee-api.json 里的 Kiro credentialId；默认按 listKiroAccounts 的目录读文件。 */
  credentialIdOf?(accountId: string): number | null;
  /** 旧账号服务没有订阅接口，由宿主转成可订阅的形式 */
  watch?(cb: () => void): () => void;
  /** 旧委派会话的绑定，没有记录返回空 */
  legacy?(sessionId: string): { accountId: string; cwd: string; nativeId: string; parent?: { sessionId?: string; taskId?: string } } | null | undefined;
  /** 沙箱安装信息；没有来源时不传 */
  install?(): Promise<GuestInstall>;
  env?: NodeJS.ProcessEnv;
  now?(): number;
  /** 虚拟机账号不使用本机 Kiro 命令行 */
  vm?: boolean;
}

export interface KiroHost {
  instances: KiroAccessProvider;
  accounts(): Promise<Account[]>;
  defaultAccount(): Promise<string | null>;
  /** 只查文件，不起进程 */
  locate: NonNullable<AdapterOptions['locate']>;
  install: AdapterOptions['install'];
  legacy: NonNullable<AdapterOptions['legacy']>;
  watchAccounts?: AdapterOptions['watchAccounts'];
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function quotaWindows(bal: KiroBalance | null | undefined, now: number): QuotaWindow[] | null {
  if (!bal || !Number.isFinite(bal.limit) || bal.limit <= 0 || !Number.isFinite(bal.used)) return null;
  const resetsAt = bal.resetsAt ?? null;
  if (resetsAt !== null && (!Number.isFinite(resetsAt) || resetsAt <= now)) return null;
  const usedPercent = Math.max(0, Math.min(100, Math.round((bal.used / bal.limit) * 100)));
  return [{
    id: 'monthly',
    label: '本月',
    usedPercent,
    ...(resetsAt !== null ? { resetsAt } : {}),
  }];
}

export function createKiroHost(o: KiroHostOptions): KiroHost {
  const now = o.now ?? Date.now;

  function credentialIdOf(accountId: string): number | null {
    if (o.credentialIdOf) return o.credentialIdOf(accountId);
    const dir = o.listKiroAccounts().find(a => a.id === accountId)?.dir;
    const api = readApiConfig(dir);
    if (!api?.kiro || !hasKiroCredential(api.kiro)) return null;
    return api.kiro.credentialId;
  }

  function assertCredential(accountId: string, credentialId: number) {
    if (credentialIdOf(accountId) !== credentialId)
      throw fault('ACCOUNT_UNAVAILABLE', 'Kiro 账号凭据与当前实例不一致，请刷新或重新登录');
  }

  const instances: KiroAccessProvider = {
    async forAccount(account: AccountRef): Promise<KiroAccess> {
      const id = account.accountId;
      if (!SAFE_ID.test(id)) throw fault('ACCOUNT_NOT_FOUND', 'Kiro 账号不存在');
      let check: ReturnType<KiroAccountSource['check']>;
      try {
        check = o.accountSource.check(id);
      } catch (e) {
        if (e instanceof EngineFault) throw e;
        throw fault('ENGINE_UNAVAILABLE', 'Kiro 账号状态不可用');
      }
      if (check.reason === 'Kiro 账号不存在') throw fault('ACCOUNT_NOT_FOUND', 'Kiro 账号不存在');
      if (check.usable === false) throw fault('ACCOUNT_UNAVAILABLE', check.reason || 'Kiro 账号不可用');
      if (!o.accountSource.accountFor(id)) throw fault('ACCOUNT_UNAVAILABLE', check.reason || 'Kiro 账号不可用');

      let ep: KiroEndpoint;
      try {
        ep = await o.pool.resolve(account);
      } catch (e) {
        if (e instanceof EngineFault) throw e;
        throw fault('ENGINE_UNAVAILABLE', 'Kiro 服务无法解析账号实例');
      }
      if (!ep || typeof ep.baseUrl !== 'string' || !ep.baseUrl || typeof ep.group !== 'string' || !ep.group ||
          !Number.isSafeInteger(ep.credentialId) || ep.credentialId < 0)
        throw fault('ENGINE_UNAVAILABLE', 'Kiro 实例地址无效');

      // 解析结果（端点与 credentialId）只在本次 AccountGate 占用期内有效；每次 forAccount 都重新 resolve，
      // 不在对象里保存任何密钥或令牌。
      const credentialId = ep.credentialId;
      return {
        url: ep.baseUrl,
        credentialId,
        async apiKey() {
          assertCredential(id, credentialId);
          try {
            return await o.tokens.apiKey(id);
          } catch (e) {
            if (e instanceof EngineFault) throw e;
            throw fault('ACCOUNT_UNAVAILABLE', 'Kiro 账号凭据不可用');
          }
        },
        async accessToken(opts) {
          void opts;
          assertCredential(id, credentialId);
          try {
            return await o.tokens.accessToken(id);
          } catch (e) {
            if (e instanceof EngineFault) throw e;
            throw fault('AUTH_REQUIRED', 'Kiro 登录已过期或凭据不可用');
          }
        },
        async quota() {
          assertCredential(id, credentialId);
          try {
            const cached = o.service.cachedBalance(id);
            const bal = cached ?? await o.service.balance(id);
            return quotaWindows(bal, now());
          } catch (e) {
            if (e instanceof EngineFault) throw e;
            throw fault('ACCOUNT_UNAVAILABLE', 'Kiro 余额不可用');
          }
        },
      };
    },
  };

  async function accounts(): Promise<Account[]> {
    const activeId = o.accountSource.activeAccount()?.id ?? null;
    const out: Account[] = [];
    for (const a of o.listKiroAccounts()) {
      const home = o.accountSource.displayHome
        ? o.accountSource.displayHome(a) : o.accountSource.accountFor(a.id)?.dir;
      if (!home) continue;
      const check = o.accountSource.check(a.id);
      const kiro = readApiConfig(a.dir)?.kiro;
      const state: EngineAccountInfo['state'] = check.usable === true ? 'ready'
        : check.usable === null ? 'unknown'
          : check.reason === '凭据已被 kiro.rs 停用' ? 'disabled' : 'auth-required';
      out.push({
        id: a.id,
        label: a.label,
        home,
        state,
        isDefault: activeId === a.id,
        groupLabel: 'Kiro CLI',
        icon: 'kiro',
        loginId: 'kiro:' + a.id,
        kiroId: a.id,
        ...(kiro && isVmKiro(kiro) && { vm: true as const }),
      });
    }
    return out;
  }

  async function defaultAccount(): Promise<string | null> {
    const list = await accounts();
    const ready = list.filter(a => a.state === 'ready');
    return (ready.find(a => a.isDefault) ?? ready[0])?.id ?? null;
  }

  return {
    instances, accounts, defaultAccount,
    async locate() {
      if (o.vm) return undefined;
      const bin = resolveKiroCliInfo(o.env)?.execPath;
      return bin ? { command: bin } : undefined;
    },
    async install() {
      if (!o.install) throw fault('ENGINE_UNAVAILABLE', '没有 Kiro 的沙箱安装信息');
      return o.install();
    },
    async legacy(id) {
      const row = o.legacy?.(id);
      return row ? { native: { kind: 'acp', id: row.nativeId }, accountId: row.accountId, cwd: row.cwd, parent: row.parent, kind: 'delegate' } : null;
    },
    ...(o.watch && { watchAccounts: o.watch }),
  };
}

export { quotaWindows as kiroQuotaWindows };

export interface LocalKiroPoolDeps {
  namespaceOf?: (ref: AccountRef) => string | null | undefined;
  kiroTarget: (accountId: string) => { dir?: string | null } | null | undefined;
  resolveApi: (accountId: string, dir?: string | null) => { baseUrl: string; kiro?: Parameters<typeof hasKiroCredential>[0] } | null | undefined;
}

/** 本机实例按账号分组，隔离账号不得改走本机端点。 */
export function resolveLocalKiroEndpoint(ref: AccountRef, deps: LocalKiroPoolDeps) {
  if (ref.machine !== 'local' || ref.type !== backendForGroup('kirocli') || deps.namespaceOf?.(ref) != null)
    throw new Error('没有对应位置的 Kiro 实例');
  const target = deps.kiroTarget(ref.accountId);
  const api = target && deps.resolveApi(ref.accountId, target.dir);
  if (!api?.kiro || !hasKiroCredential(api.kiro)) throw new Error('Kiro 账号配置不可用');
  return { namespaceId: null, group: ref.accountId, credentialId: api.kiro.credentialId, baseUrl: api.baseUrl };
}
