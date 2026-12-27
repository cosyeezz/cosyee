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
import { baseCodexHome, codexAccountsRoot } from '../../paths.js';
import { createCodexAdapter as createEngineAdapter } from '../../engine/adapters/codex/index.js';
import { codexLogin } from '../../engine/adapters/codex/common/host.js';
import { kindOfRecord } from '../record-kind.js';
import { vmAccountRoot } from '../isolated.js';
import {
  resolveSupportedPlaces,
  type AccountAdapter,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
} from '../types.js';

export interface CodexAdapterDeps {
  rootDir?: (place: AccountPlace) => string;
  defaultAccountDir?: () => string;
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
  setResetProbe: (id: string, enabled: boolean) => void;
  resetProbe: (accountId: string) => Promise<unknown> | unknown;
}

export function createCodexAdapter(deps: CodexAdapterDeps): AccountAdapter {
  const kind = 'codex' as const;
  const family: AccountFamily = familyOfKind(kind);

  return {
    kind,
    vmLogin(method = 'chatgpt') {
      const { args, port } = codexLogin(method);
      return {
        stageRelogin: true, command: kind, browser: port ? 'host' : method === 'apiKey' ? 'none' : 'vm', port,
        site(t) {
          const engine = createEngineAdapter({ machine: t.machine, accounts: { list: () => ({ list: [] }),
            accountFor: id => id === t.accountId ? { dir: t.dir, generation: t.generation } : null } });
          return engine.site(t.accountId, 'sandbox');
        },
        args: () => args,
      };
    },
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
            id: 'chatgpt',
            authCode: 'none',
            description: '请在运行服务的电脑上打开浏览器，远程访问建议用设备码。',
            label: 'ChatGPT 浏览器登录',
            places,
            fields: [
              { name: 'label', label: '备注名', type: 'text', required: false },
            ],
          },
          {
            id: 'deviceAuth',
            authCode: 'none',
            description: '若未开启设备码登录，请在 ChatGPT 设置 → 安全 中开启。',
            label: '设备码登录',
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
      return place === 'vm' ? vmAccountRoot(kind) : codexAccountsRoot();
    },
    defaultAccountDir() {
      return deps.defaultAccountDir ? deps.defaultAccountDir() : baseCodexHome();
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
      throw new Error(`Codex 账号不支持动作: ${action}`);
    },
  };
}
