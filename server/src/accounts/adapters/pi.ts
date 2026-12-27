import {
  familyOfKind,
  type AccountActionName,
  type AccountActionPayloadMap,
  type AccountCapabilities,
  type AccountFamily,
  type AccountPlace,
  type AccountTestResult,
  type CliModel,
} from '@cosyee/shared';
import { piSite } from '../../engine/adapters/pi/index.js';
import { kindOfRecord } from '../record-kind.js';
import { fault } from '../../engine/contract.js';
import { piAccountsRoot } from '../../paths.js';
import { vmAccountRoot } from '../isolated.js';
import {
  resolveSupportedPlaces,
  type AccountAdapter,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
} from '../types.js';

export interface PiAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  inspectDir: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  isDirProtected: AccountAdapter['isDirProtected'];
  reloginProblem: AccountAdapter['reloginProblem'];
  beginLogin: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  remove: (accountId: string) => Promise<void> | void;
  setActive: (accountId: string | null) => Promise<void> | void;
  setLabel: (accountId: string, label: string) => Promise<void> | void;
  test: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  models: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  modelsView: (id: string, preview: boolean, signal?: AbortSignal) => Promise<unknown>;
  manageModels: (accountId: string, payload: AccountActionPayloadMap['manage-models']) => Promise<unknown> | unknown;
}

export function createPiAdapter(deps: PiAdapterDeps): AccountAdapter {
  const kind = 'pi' as const;
  const family: AccountFamily = familyOfKind(kind);

  return {
    kind,
    vmLogin: method => ({
      stageRelogin: true, command: 'node', browser: method === 'oauth' ? 'vm' : 'none', port: null,
      site: t => piSite({ id: t.accountId, label: '', home: t.dir, state: 'ready' }, true),
      args: (_, input) => input,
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
            id: 'oauth',
            authCode: 'none',
            label: 'OAuth 登录',
            places,
            fields: [
              { name: 'provider', label: '服务商', type: 'text', required: true },
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'apiKey',
            authCode: 'none',
            label: '接口密钥',
            places,
            needsApiKey: true,
            fields: [
              { name: 'provider', label: '服务商', type: 'text', required: true },
              { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'custom',
            authCode: 'none',
            description: '模型留空时，新增会自动读取模型列表，重登会沿用原范围。',
            label: '自定义兼容接口',
            places,
            needsApiKey: true,
            fields: [
              { name: 'baseUrl', label: '接口地址', type: 'url', required: true },
              { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
              { name: 'models', label: '模型列表', type: 'json', required: false },
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
        ],
        supportsQuota: false,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'manage-models', label: '管理模型列表' },
          { name: 'models-view', label: '查看模型列表' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? vmAccountRoot(kind) : piAccountsRoot();
    },
    defaultAccountDir() {
      throw fault('UNSUPPORTED', 'Pi 账号不支持本机默认账号目录');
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
    models: deps.models,
    async runAction<A extends AccountActionName>(accountId: string, action: A, payload: AccountActionPayloadMap[A], signal?: AbortSignal) {
      if (action === 'models-view') return deps.modelsView(accountId, !!(payload as AccountActionPayloadMap['models-view']).preview, signal);
      if (action === 'manage-models') {
        return deps.manageModels(accountId, payload as AccountActionPayloadMap['manage-models']);
      }
      throw new Error(`Pi 账号不支持动作: ${action}`);
    },
  };
}
