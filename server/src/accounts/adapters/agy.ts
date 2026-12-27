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
import { kindOfRecord } from '../record-kind.js';
import { fault } from '../../engine/contract.js';
import { createAgyAdapter as createEngineAdapter } from '../../engine/adapters/agy/index.js';
import { agyLoginArgs, agyLoginEnv } from '../../engine/adapters/codex/common/host.js';
import { agyAccountsRoot } from '../../paths.js';
import { vmAccountRoot } from '../isolated.js';
import {
  resolveSupportedPlaces,
  type AccountAdapter,
  type AdapterInspection,
  type AdapterLoginContext,
  type AdapterLoginHandle,
} from '../types.js';

export interface AgyAdapterDeps {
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
  setResetProbe: (id: string, enabled: boolean) => void;
  resetProbe: (accountId: string) => Promise<unknown> | unknown;
}

export function createAgyAdapter(deps: AgyAdapterDeps): AccountAdapter {
  const kind = 'agy' as const;
  const family: AccountFamily = familyOfKind(kind);

  return {
    kind,
    vmLogin: () => ({
      command: kind, browser: 'vm', port: null,
      async site(t) {
        const engine = createEngineAdapter({ machine: t.machine, accounts: { list: () => ({ list: [] }),
          accountFor: id => id === t.accountId ? { dir: t.dir, generation: t.generation } : null } });
        const site = await engine.site(t.accountId, 'sandbox');
        Object.assign(site.env, agyLoginEnv);
        return site;
      },
      args: site => agyLoginArgs(site.home),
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
            label: '浏览器登录',
            places,
            authCode: 'required',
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
      return place === 'vm' ? vmAccountRoot(kind) : agyAccountsRoot();
    },
    defaultAccountDir() {
      throw fault('UNSUPPORTED', 'Antigravity 账号不支持本机默认账号目录');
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
      throw new Error(`Antigravity 账号不支持动作: ${action}`);
    },
  };
}
