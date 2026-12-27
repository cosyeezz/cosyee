import { kindOfRecord } from '../record-kind.js';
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
import { fault } from '../../engine/contract.js';
import { accountsRoot } from '../../paths.js';
import { kiroSite } from '../../engine/adapters/kirocli/index.js';
import { vmAccountRoot } from '../isolated.js';
import {
  resolveSupportedPlaces,
  type AccountAdapter,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
} from '../types.js';

export interface KiroAdapterDeps {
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
  updateModelMap: (id: string, payload: AccountActionPayloadMap['model-map']) => Promise<void>;
  serviceStatus: (accountId: string) => Promise<unknown> | unknown;
  serviceStart: (accountId: string) => Promise<unknown> | unknown;
  serviceStop: (accountId: string) => Promise<unknown> | unknown;
}

export function createKiroAdapter(deps: KiroAdapterDeps): AccountAdapter {
  const kind = 'kiro' as const;
  const family: AccountFamily = familyOfKind(kind);

  return {
    kind,
    vmLogin: () => ({
      command: '/cli/bin/kiro-cli', browser: 'vm', port: null,
      site: t => kiroSite({ id: t.accountId, label: '', home: t.dir, state: 'ready', vm: true }, true),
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
            id: 'google',
            authCode: 'none',
            description: '不同登录方式的身份与套餐不共享。',
            label: 'Google 登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'github',
            authCode: 'none',
            description: '不同登录方式的身份与套餐不共享。',
            label: 'GitHub 登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'builderId',
            authCode: 'none',
            label: 'AWS Builder ID',
            places,
            fields: [
              { name: 'region', label: '区域', type: 'text', required: false, defaultValue: 'us-east-1', places: ['host'] },
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'idc',
            authCode: 'none',
            label: 'AWS IAM Identity Center',
            places,
            fields: [
              { name: 'startUrl', label: 'Start URL', type: 'url', required: true },
              { name: 'region', label: '区域', type: 'text', required: false, defaultValue: 'us-east-1' },
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'kiroIde',
            authCode: 'none',
            label: '导入 Kiro IDE 本机登录',
            places: ['host'],
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'kiroCli',
            authCode: 'none',
            label: '导入 Kiro CLI 本机登录',
            places: ['host'],
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'apiKey',
            authCode: 'none',
            label: 'API Key',
            places: ['host'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
        ],
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'model-map', label: '模型映射配置' },
          { name: 'service-status', label: '查看代理服务状态' },
          { name: 'service-start', label: '启动代理服务' },
          { name: 'service-stop', label: '停止代理服务' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? vmAccountRoot(kind) : accountsRoot();
    },
    defaultAccountDir() {
      throw fault('UNSUPPORTED', 'Kiro 账号不支持本机默认账号目录');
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
    async runAction<A extends AccountActionName>(accountId: string, action: A, _payload: AccountActionPayloadMap[A]) {
      if (action === 'model-map') return deps.updateModelMap(accountId, _payload as AccountActionPayloadMap['model-map']);
      if (action === 'service-status') {
        return deps.serviceStatus(accountId);
      }
      if (action === 'service-start') {
        return deps.serviceStart(accountId);
      }
      if (action === 'service-stop') {
        return deps.serviceStop(accountId);
      }
      throw new Error(`Kiro 账号不支持动作: ${action}`);
    },
  };
}
