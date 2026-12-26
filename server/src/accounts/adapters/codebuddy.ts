import type { AccountFamily, AccountTestResult, CliModel } from '@cosyee/shared';
import { codebuddyAccountsRoot } from '../../paths.js';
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

export interface CodebuddyAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir?: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin?: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  test?: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota?: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models?: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  createMain?: (accountId: string, payload: unknown) => Promise<unknown> | unknown;
}

export function createCodebuddyAdapter(deps: CodebuddyAdapterDeps = {}): AccountAdapter {
  const kind = 'codebuddy' as const;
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
          { id: 'oauth', label: '浏览器登录', places },
        ],
        needsAuthCode: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'create-main', label: '绑定到主账号' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? isolatedAccountsRoot(family) : codebuddyAccountsRoot();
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
      return Promise.reject(new Error('CodeBuddy 登录驱动尚未装配'));
    },
    ...(deps.test ? { test: deps.test } : {}),
    ...(deps.fetchRawQuota ? { fetchRawQuota: deps.fetchRawQuota } : {}),
    ...(deps.models ? { models: deps.models } : {}),
    async runAction(accountId, action, payload) {
      if (action === 'create-main') {
        if (!deps.createMain) throw new Error('CodeBuddy 绑定主账号尚未装配');
        return deps.createMain(accountId, payload);
      }
      throw new Error(`CodeBuddy 账号不支持动作: ${action}`);
    },
  };
}
