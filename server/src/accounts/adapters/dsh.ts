import {
  familyOfKind,
  type AccountActionName,
  type AccountActionPayloadMap,
  type AccountCapabilities,
  type AccountFamily,
  type AccountPlace,
  type AccountTestResult,
  type CliModel,
  type RawQuotaResult,
} from '@cosyee/shared';
import { dshSite } from '../../engine/adapters/dsh/index.js';
import { kindOfRecord } from '../record-kind.js';
import { fault } from '../../engine/contract.js';
import { dshAccountsRoot } from '../../paths.js';
import { DSH_CALLBACK_PORT, DSH_LOGIN_SCRIPT } from '../dsh-vm-login.js';
import { vmAccountRoot } from '../isolated.js';
import {
  resolveSupportedPlaces,
  type AccountAdapter,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
} from '../types.js';

export interface DshAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  isDirProtected: AccountAdapter['isDirProtected'];
  reloginProblem: AccountAdapter['reloginProblem'];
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
    vmLogin: method => ({
      command: 'node', browser: method === 'apiKey' ? 'none' : 'host', port: method === 'apiKey' ? null : DSH_CALLBACK_PORT, stageRelogin: true,
      site: t => dshSite({ id: t.accountId, label: '', home: t.dir, state: 'ready' }, true),
      args: () => ['-e', DSH_LOGIN_SCRIPT],
    }),
    family,
    capabilities(): AccountCapabilities {
      const { places, vmUnavailableReason } = resolveSupportedPlaces(kind);
      return {
        kind,
        family,
        places,
        ...(vmUnavailableReason ? { vmUnavailableReason } : {}),
        canMoveLocalDefault: false,
        loginMethods: [
          {
            id: 'account',
            authCode: 'none',
            label: '浏览器登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'apiKey',
            authCode: 'none',
            label: 'API Key',
            places,
            needsApiKey: true,
            fields: [
              { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
              { name: 'baseUrl', label: '接口地址', type: 'url', required: false, advanced: true, hint: '自定义地址不校验密钥，也不查询余额。' },
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
        ],
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? vmAccountRoot(kind) : dshAccountsRoot();
    },
    defaultAccountDir() {
      throw fault('UNSUPPORTED', 'DSH 账号不支持本机默认账号目录');
    },
    ownsRecord(record) {
      return kindOfRecord(record) === kind;
    },
    inspectDir: deps.inspectDir,
    reloginProblem: deps.reloginProblem,
    isDirProtected: deps.isDirProtected,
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
