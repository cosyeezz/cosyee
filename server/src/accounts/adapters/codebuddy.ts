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
import { codeBuddySite } from '../../engine/adapters/codebuddy/index.js';
import { kindOfRecord } from '../record-kind.js';
import { fault } from '../../engine/contract.js';
import { codebuddyAccountsRoot } from '../../paths.js';
import { vmAccountRoot } from '../isolated.js';
import {
  resolveSupportedPlaces,
  type AccountAdapter,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
} from '../types.js';

export interface CodebuddyAdapterDeps {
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
  createMain: (accountId: string, payload: AccountActionPayloadMap['create-main']) => Promise<unknown> | unknown;
}

export function createCodebuddyAdapter(deps: CodebuddyAdapterDeps): AccountAdapter {
  const kind = 'codebuddy' as const;
  const family: AccountFamily = familyOfKind(kind);

  return {
    kind,
    vmLogin: () => ({
      command: kind, browser: 'vm', port: null, stageRelogin: true,
      site: t => codeBuddySite({ id: t.accountId, label: '', home: t.dir, state: 'ready' }, true),
      args: () => ['--acp'],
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
            id: 'browser',
            authCode: 'none',
            label: '浏览器登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'importLocal',
            authCode: 'none',
            description: '复制本机登录状态，重新登录成功后会覆盖原凭据。',
            label: '导入本机登录',
            places: ['host'],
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
          { name: 'create-main', label: '绑定到主账号', places: ['host'] },
        ],
      };
    },
    rootDir(place) {
      if (deps.rootDir) return deps.rootDir(place);
      return place === 'vm' ? vmAccountRoot(kind) : codebuddyAccountsRoot();
    },
    defaultAccountDir() {
      throw fault('UNSUPPORTED', 'CodeBuddy 账号不支持本机默认账号目录');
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
    async runAction<A extends AccountActionName>(accountId: string, action: A, payload: AccountActionPayloadMap[A]) {
      if (action === 'create-main') {
        return deps.createMain(accountId, payload as AccountActionPayloadMap['create-main']);
      }
      throw new Error(`CodeBuddy 账号不支持动作: ${action}`);
    },
  };
}
