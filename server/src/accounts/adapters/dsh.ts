import type { AccountFamily, AccountTestResult, CliModel } from '@cosyee/shared';
import { dshAccountsRoot } from '../../paths.js';
import { isolatedAccountsRoot } from '../isolated.js';
import type { AccountPlace } from '../route.js';
import {
  familyOfKind,
  resolveSupportedPlaces,
  type AccountActionName,
  type AccountActionPayloadMap,
  type AccountAdapter,
  type AccountCapabilities,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
  type RawQuotaResult,
} from '../types.js';

export interface DshAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  remove: (accountId: string) => Promise<void> | void;
  setActive: (accountId: string | null) => Promise<void> | void;
  setLabel: (accountId: string, label: string) => Promise<void> | void;
  test: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
}

export function createDshAdapter(deps: DshAdapterDeps): AccountAdapter {
  const kind = 'dsh' as const;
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
        canMoveLocalDefault: false,
        loginMethods: [
          {
            id: 'account',
            label: '浏览器登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'apiKey',
            label: 'API Key',
            places,
            needsApiKey: true,
            fields: [
              { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
              { name: 'baseUrl', label: '接口地址', type: 'url', required: false },
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
        ],
        needsAuthCode: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? isolatedAccountsRoot(family) : dshAccountsRoot();
    },
    ownsRecord(record) {
      return record.family === family;
    },
    inspectDir: deps.inspectDir,
    beginLogin: deps.beginLogin,
    remove: deps.remove,
    setActive: deps.setActive,
    setLabel: deps.setLabel,
    test: deps.test,
    fetchRawQuota: deps.fetchRawQuota,
    models: deps.models,
    async runAction<A extends AccountActionName>(_accountId: string, action: A, _payload: AccountActionPayloadMap[A]) {
      throw new Error(`DSH 账号不支持动作: ${action}`);
    },
  };
}
