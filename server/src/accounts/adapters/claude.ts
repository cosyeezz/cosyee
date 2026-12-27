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
import { accountsRoot, baseClaudeHome } from '../../paths.js';
import { vmAccountRoot } from '../isolated.js';
import {
  resolveSupportedPlaces,
  type AccountAdapter,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
} from '../types.js';

export interface ClaudeAdapterDeps {
  isDirProtected: AccountAdapter['isDirProtected'];
  reloginProblem: AccountAdapter['reloginProblem'];
  rootDir?: (place: AccountPlace) => string;
  defaultAccountDir?: () => string;
  inspectDir: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  remove: (accountId: string) => Promise<void> | void;
  setActive: (accountId: string | null) => Promise<void> | void;
  setLabel: (accountId: string, label: string) => Promise<void> | void;
  test: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  fetchRawQuota: (accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }) => Promise<RawQuotaResult>;
  models: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  setResetProbe: (id: string, enabled: boolean) => void;
  resetProbe: (accountId: string) => Promise<unknown> | unknown;
}

export interface ApiAdapterDeps {
  isDirProtected: AccountAdapter['isDirProtected'];
  reloginProblem: AccountAdapter['reloginProblem'];
  rootDir?: (place: AccountPlace) => string;
  inspectDir: (dir: string, place: AccountPlace, accountId?: string) => Promise<AdapterInspection>;
  beginLogin: (ctx: AdapterLoginContext) => Promise<AdapterLoginHandle>;
  remove: (accountId: string) => Promise<void> | void;
  setActive: (accountId: string | null) => Promise<void> | void;
  setLabel: (accountId: string, label: string) => Promise<void> | void;
  test: (accountId: string, opts?: { signal?: AbortSignal }) => Promise<AccountTestResult>;
  models: (accountId: string, opts?: { fresh?: boolean }) => Promise<CliModel[]>;
  setApiTag: (id: string, tag: string | null) => void;
  updateModelMap: (accountId: string, payload: AccountActionPayloadMap['model-map']) => Promise<unknown> | unknown;
}

export function createClaudeAdapter(deps: ClaudeAdapterDeps): AccountAdapter {
  const kind = 'claude' as const;
  const family: AccountFamily = familyOfKind(kind);

  return {
    kind,
    vmLogin: () => ({
      command: '/cli/bin/claude', browser: 'vm', port: null,
      site: (t, sites) => sites.loginSite(t.accountId, t.dir),
      args: () => ['auth', 'login', '--claudeai'],
      profile: (id, sites, place) => sites.loginProfile(id, place),
    }),
    family,
    capabilities(): AccountCapabilities {
      const { places, vmUnavailableReason } = resolveSupportedPlaces(kind);
      return {
        kind,
        family,
        places,
        ...(vmUnavailableReason ? { vmUnavailableReason } : {}),
        canMoveLocalDefault: true,
        loginMethods: [
          {
            id: 'oauth',
            authCode: 'optional',
            label: '浏览器登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
        ],
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'reset-probe', label: '立即探测' },
          { name: 'reset-probe-enabled', label: '开关探测' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? vmAccountRoot(kind) : accountsRoot();
    },
    defaultAccountDir() {
      return deps.defaultAccountDir ? deps.defaultAccountDir() : baseClaudeHome();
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
      if (action === 'reset-probe-enabled') return deps.setResetProbe(accountId, (_payload as AccountActionPayloadMap['reset-probe-enabled']).enabled);
      if (action === 'reset-probe') {
        return deps.resetProbe(accountId);
      }
      throw new Error(`Claude 账号不支持动作: ${action}`);
    },
  };
}

export function createApiAdapter(deps: ApiAdapterDeps): AccountAdapter {
  const kind = 'api' as const;
  const family: AccountFamily = familyOfKind(kind);

  return {
    kind,
    vmLogin: () => null,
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
            id: 'apiKey',
            authCode: 'none',
            label: '接口密钥',
            places,
            needsApiKey: true,
            fields: [
              { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
              { name: 'baseUrl', label: '接口地址', type: 'url', required: false },
              { name: 'authType', label: '认证头类型', type: 'select', required: false, defaultValue: 'apiKey', options: [
                { value: 'apiKey', label: 'x-api-key（官方接口）' },
                { value: 'authToken', label: 'Bearer（多数兼容服务）' },
              ] },
              { name: 'label', label: '备注名', type: 'text', required: false },
              { name: 'tag', label: '分组标签', type: 'text', required: false },
              { name: 'models', label: '模型映射', type: 'json', required: false },
            ],
          },
        ],
        supportsQuota: false,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [
          { name: 'model-map', label: '模型映射配置' },
          { name: 'api-tag', label: '设置类型' },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? vmAccountRoot(kind) : accountsRoot();
    },
    defaultAccountDir() {
      throw fault('UNSUPPORTED', 'API 账号不支持本机默认账号目录');
    },
    ownsRecord(record) {
      return kindOfRecord(record) === kind;
    },
    inspectDir: deps.inspectDir,
    reloginProblem: deps.reloginProblem,
    isDirProtected: deps.isDirProtected,
    beginLogin(ctx) {
      const normalized = ctx.mode !== 'relogin' && ctx.baseUrl === undefined ? { ...ctx, baseUrl: '' } : ctx;
      return deps.beginLogin(normalized);
    },
    remove: deps.remove,
    setActive: deps.setActive,
    setLabel: deps.setLabel,
    test: deps.test,
    models: deps.models,
    async runAction<A extends AccountActionName>(accountId: string, action: A, payload: AccountActionPayloadMap[A]) {
      if (action === 'api-tag') return deps.setApiTag(accountId, (payload as AccountActionPayloadMap['api-tag']).tag);
      if (action === 'model-map') {
        return deps.updateModelMap(accountId, payload as AccountActionPayloadMap['model-map']);
      }
      throw new Error(`API 账号不支持动作: ${action}`);
    },
  };
}
