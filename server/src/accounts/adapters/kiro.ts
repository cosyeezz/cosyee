import type { AccountFamily, AccountTestResult, CliModel } from '@cosyee/shared';
import { kirocliHomeRoot } from '../../paths.js';
import { isolatedAccountsRoot } from '../isolated.js';
import type { AccountPlace } from '../route.js';
import {
  ACCOUNT_KIND_ENGINE,
  familyOfKind,
  resolveSupportedPlaces,
  type AccountAdapter,
  type AccountCapabilities,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
  type RawQuotaResult,
} from '../types.js';

export interface KiroAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir?: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin?: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  test?: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota?: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models?: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  serviceStatus?: (accountId: string) => Promise<unknown> | unknown;
  serviceStart?: (accountId: string) => Promise<unknown> | unknown;
  serviceStop?: (accountId: string) => Promise<unknown> | unknown;
}

export function createKiroAdapter(deps: KiroAdapterDeps = {}): AccountAdapter {
  const kind = 'kiro' as const;
  const family: AccountFamily = familyOfKind(kind);
  const isolatedType = ACCOUNT_KIND_ENGINE[kind];

  return {
    kind,
    family,
    capabilities(hostOnlyEngines): AccountCapabilities {
      const { places, vmUnavailableReason } = resolveSupportedPlaces(kind, hostOnlyEngines);
      return {
        kind,
        family,
        places,
        ...(vmUnavailableReason ? { vmUnavailableReason } : {}),
        loginMethods: [
          { id: 'oauth', label: 'Kiro 登录', places },
        ],
        needsAuthCode: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'service-status', label: '查看代理服务状态' },
          { name: 'service-start', label: '启动代理服务' },
          { name: 'service-stop', label: '停止代理服务' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? isolatedAccountsRoot(isolatedType) : kirocliHomeRoot();
    },
    ownsRecord(record) {
      return record.family === family && record.api?.kind === 'kiro';
    },
    async inspectDir(dir, place, accountId) {
      if (deps.inspectDir) return deps.inspectDir(dir, place, accountId);
      return { loggedIn: false, identityHash: null };
    },
    beginLogin(ctx) {
      if (deps.beginLogin) return deps.beginLogin(ctx);
      return Promise.reject(new Error('Kiro 登录驱动尚未装配'));
    },
    ...(deps.test ? { test: deps.test } : {}),
    ...(deps.fetchRawQuota ? { fetchRawQuota: deps.fetchRawQuota } : {}),
    ...(deps.models ? { models: deps.models } : {}),
    async runAction(accountId, action) {
      if (action === 'service-status') {
        if (!deps.serviceStatus) throw new Error('Kiro 服务状态查询尚未装配');
        return deps.serviceStatus(accountId);
      }
      if (action === 'service-start') {
        if (!deps.serviceStart) throw new Error('Kiro 服务启动尚未装配');
        return deps.serviceStart(accountId);
      }
      if (action === 'service-stop') {
        if (!deps.serviceStop) throw new Error('Kiro 服务停止尚未装配');
        return deps.serviceStop(accountId);
      }
      throw new Error(`Kiro 账号不支持动作: ${action}`);
    },
  };
}
