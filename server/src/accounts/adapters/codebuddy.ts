import type { AccountFamily, AccountTestResult, CliModel } from '@cosyee/shared';
import { codebuddyAccountsRoot } from '../../paths.js';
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

export interface CodebuddyAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  remove: (accountId: string) => Promise<void> | void;
  setActive: (accountId: string | null) => Promise<void> | void;
  setLabel: (accountId: string, label: string) => Promise<void> | void;
  test: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  createMain: (accountId: string, payload: AccountActionPayloadMap['create-main']) => Promise<unknown> | unknown;
}

export function createCodebuddyAdapter(deps: CodebuddyAdapterDeps): AccountAdapter {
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
        canMoveLocalDefault: false,
        loginMethods: [
          {
            id: 'browser',
            label: '浏览器登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'importLocal',
            label: '导入本机登录',
            places: ['host'],
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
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
    inspectDir: deps.inspectDir,
    beginLogin: deps.beginLogin,
    remove: deps.remove,
    setActive: deps.setActive,
    setLabel: deps.setLabel,
    test: deps.test,
    fetchRawQuota: deps.fetchRawQuota,
    models: deps.models,
    async runAction<A extends AccountActionName>(accountId: string, action: A, payload: AccountActionPayloadMap[A]) {
      if (action === 'create-main') {
        return deps.createMain(accountId, payload as AccountActionPayloadMap['create-main']);
      }
      throw new Error(`CodeBuddy 账号不支持动作: ${action}`);
    },
  };
}
