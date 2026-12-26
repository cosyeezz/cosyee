import type { AccountFamily, AccountTestResult, CliModel } from '@cosyee/shared';
import { agyAccountsRoot } from '../../paths.js';
import { isolatedAccountsRoot } from '../isolated.js';
import type { AccountPlace } from '../route.js';
import {
  familyOfKind,
  resolveSupportedPlaces,
  type AccountAdapter,
  type AccountCapabilities,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
  type RawQuotaResult,
} from '../types.js';

export interface AgyAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir?: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin?: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  test?: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota?: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models?: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  resetProbe?: (accountId: string) => Promise<unknown> | unknown;
}

export function createAgyAdapter(deps: AgyAdapterDeps = {}): AccountAdapter {
  const kind = 'agy' as const;
  const family: AccountFamily = familyOfKind(kind);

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
          { id: 'oauth', label: '浏览器登录', places, needsAuthCode: true },
        ],
        needsAuthCode: true,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'reset-probe', label: '重置探测缓存' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? isolatedAccountsRoot(family) : agyAccountsRoot();
    },
    ownsRecord(record) {
      return record.family === family;
    },
    async inspectDir(dir, place, accountId) {
      if (deps.inspectDir) return deps.inspectDir(dir, place, accountId);
      return { loggedIn: false, identityHash: null };
    },
    beginLogin(ctx) {
      if (deps.beginLogin) return deps.beginLogin(ctx);
      return Promise.reject(new Error('Antigravity 登录驱动尚未装配'));
    },
    ...(deps.test ? { test: deps.test } : {}),
    ...(deps.fetchRawQuota ? { fetchRawQuota: deps.fetchRawQuota } : {}),
    ...(deps.models ? { models: deps.models } : {}),
    async runAction(accountId, action) {
      if (action === 'reset-probe') {
        if (!deps.resetProbe) throw new Error('重置探测缓存尚未装配');
        return deps.resetProbe(accountId);
      }
      throw new Error(`Antigravity 账号不支持动作: ${action}`);
    },
  };
}
