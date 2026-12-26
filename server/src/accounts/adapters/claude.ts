import type { AccountFamily, AccountTestResult, CliModel } from '@cosyee/shared';
import { accountsRoot } from '../../paths.js';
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

export interface ClaudeAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir?: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin?: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  test?: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota?: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models?: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  resetProbe?: (accountId: string) => Promise<unknown> | unknown;
  updateModelMap?: (accountId: string, payload: unknown) => Promise<unknown> | unknown;
}

function unconfiguredLogin(label: string): Promise<AdapterLoginHandle> {
  return Promise.reject(new Error(`${label} 登录驱动尚未装配`));
}

export function createClaudeAdapter(deps: ClaudeAdapterDeps = {}): AccountAdapter {
  const kind = 'claude' as const;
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
          { name: 'reset-probe', label: '重置探测缓存' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? isolatedAccountsRoot(family) : accountsRoot();
    },
    ownsRecord(record) {
      return record.family === family && !record.api;
    },
    async inspectDir(dir, place, accountId) {
      if (deps.inspectDir) return deps.inspectDir(dir, place, accountId);
      return { loggedIn: false, identityHash: null };
    },
    beginLogin(ctx) {
      if (deps.beginLogin) return deps.beginLogin(ctx);
      return unconfiguredLogin('Claude');
    },
    ...(deps.test ? { test: deps.test } : {}),
    ...(deps.fetchRawQuota ? { fetchRawQuota: deps.fetchRawQuota } : {}),
    ...(deps.models ? { models: deps.models } : {}),
    async runAction(accountId, action) {
      if (action === 'reset-probe') {
        if (!deps.resetProbe) throw new Error('重置探测缓存尚未装配');
        return deps.resetProbe(accountId);
      }
      throw new Error(`Claude 账号不支持动作: ${action}`);
    },
  };
}

export function createApiAdapter(deps: ClaudeAdapterDeps = {}): AccountAdapter {
  const kind = 'api' as const;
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
          { id: 'api-key', label: '接口密钥', places, needsApiKey: true },
        ],
        needsAuthCode: false,
        supportsQuota: false,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'model-map', label: '模型映射配置' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? isolatedAccountsRoot(family) : accountsRoot();
    },
    ownsRecord(record) {
      return record.family === family && record.api?.kind === 'api';
    },
    async inspectDir(dir, place, accountId) {
      if (deps.inspectDir) return deps.inspectDir(dir, place, accountId);
      return { loggedIn: false, identityHash: null };
    },
    beginLogin(ctx) {
      if (deps.beginLogin) return deps.beginLogin(ctx);
      return unconfiguredLogin('API');
    },
    ...(deps.test ? { test: deps.test } : {}),
    ...(deps.models ? { models: deps.models } : {}),
    async runAction(accountId, action, payload) {
      if (action === 'model-map') {
        if (!deps.updateModelMap) throw new Error('模型映射配置尚未装配');
        return deps.updateModelMap(accountId, payload);
      }
      throw new Error(`API 账号不支持动作: ${action}`);
    },
  };
}
