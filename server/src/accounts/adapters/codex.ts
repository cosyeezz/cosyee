import type { AccountFamily, AccountTestResult, CliModel } from '@cosyee/shared';
import { codexAccountsRoot } from '../../paths.js';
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

export interface CodexAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  remove: (accountId: string) => Promise<void> | void;
  setActive: (accountId: string | null) => Promise<void> | void;
  setLabel: (accountId: string, label: string) => Promise<void> | void;
  test: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  resetProbe: (accountId: string) => Promise<unknown> | unknown;
}

export function createCodexAdapter(deps: CodexAdapterDeps): AccountAdapter {
  const kind = 'codex' as const;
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
        canMoveLocalDefault: true,
        loginMethods: [
          {
            id: 'chatgpt',
            label: 'ChatGPT 浏览器登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'deviceAuth',
            label: '设备码登录',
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
          { name: 'reset-probe', label: '重置探测缓存' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? isolatedAccountsRoot(family) : codexAccountsRoot();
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
    async runAction<A extends AccountActionName>(accountId: string, action: A, _payload: AccountActionPayloadMap[A]) {
      if (action === 'reset-probe') {
        return deps.resetProbe(accountId);
      }
      throw new Error(`Codex 账号不支持动作: ${action}`);
    },
  };
}
