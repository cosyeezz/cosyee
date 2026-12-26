import type { AccountFamily, AccountTestResult, CliModel } from '@cosyee/shared';
import { piAccountsRoot } from '../../paths.js';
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

export interface PiAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir?: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin?: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  test?: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota?: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models?: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  manageModels?: (accountId: string, payload: unknown) => Promise<unknown> | unknown;
}

export function createPiAdapter(deps: PiAdapterDeps = {}): AccountAdapter {
  const kind = 'pi' as const;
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
          { id: 'api-key', label: '接口密钥', places, needsApiKey: true },
        ],
        needsAuthCode: false,
        supportsQuota: false,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'manage-models', label: '管理模型列表' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? isolatedAccountsRoot(family) : piAccountsRoot();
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
      return Promise.reject(new Error('Pi 登录驱动尚未装配'));
    },
    ...(deps.test ? { test: deps.test } : {}),
    ...(deps.fetchRawQuota ? { fetchRawQuota: deps.fetchRawQuota } : {}),
    ...(deps.models ? { models: deps.models } : {}),
    async runAction(accountId, action, payload) {
      if (action === 'manage-models') {
        if (!deps.manageModels) throw new Error('Pi 模型管理尚未装配');
        return deps.manageModels(accountId, payload);
      }
      throw new Error(`Pi 账号不支持动作: ${action}`);
    },
  };
}
