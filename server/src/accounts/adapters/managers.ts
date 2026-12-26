import { ACCOUNT_KIND_FAMILY, type AccountKind, type CliModel, type CliModelList } from '@cosyee/shared';
import { DEFAULT_CODEBUDDY_MODEL_MAP } from '../../codebuddy/anthropic.js';
import { newGatewayKey } from '../../codebuddy/keys.js';
import { fault } from '../../engine/contract.js';
import type { KiroService } from '../../kiro/index.js';
import type { AccountService } from '../account-service.js';
import type { AgyAccounts } from '../agy.js';
import type { CodeBuddyAccounts } from '../codebuddy.js';
import type { CodexAccounts } from '../codex.js';
import type { AccountDatabase } from '../database.js';
import type { DshAccounts } from '../dsh.js';
import type { Accounts } from '../index.js';
import type { PiAccounts } from '../pi.js';
import { waitForProbe } from '../shared-probe.js';
import type { ManagementSources } from '../facade.js';
import { probeOutput } from '../../accountProbeOutput.js';
import type { DefaultAdaptersDeps } from './index.js';

interface ManagerSources {
  accounts: Accounts;
  kiro: KiroService;
  agy: AgyAccounts;
  codex: CodexAccounts;
  pi: PiAccounts;
  codebuddy: CodeBuddyAccounts;
  dsh: DshAccounts;
  accountDb: Pick<AccountDatabase, 'get' | 'snapshot'>;
  accountSnapshots: Pick<AccountService, 'refresh'>;
  cliModels: { get(refresh: boolean, session: null, accountId: string): Promise<CliModelList | null> };
  engineModels(type: string, accountId: string, refresh?: boolean, signal?: AbortSignal): Promise<readonly ({ id: string; name: string } & Omit<CliModel, 'value' | 'displayName'>)[]>;
}

export function createManagementSources(sources: ManagerSources): ManagementSources {
  const { accounts, kiro, accountDb, codebuddy } = sources;
  const managers = { ...sources, claude: accounts };
  const imports: Partial<Record<AccountKind, () => ReturnType<ManagementSources['localImports']>>> = {
    codebuddy() {
      const { available, added } = codebuddy.localImportStatus();
      return [{ method: 'importLocal', available, added }];
    },
    kiro() {
      const availability = kiro.importAvailability();
      // 本机源只探测文件，不解析凭据；已添加按账号库记录的导入方式判断。
      const rows = accountDb.snapshot().accounts;
      return Object.entries(availability).map(([method, available]) => ({
        method, available, added: rows.some(row => row.removedAt === null && !row.hiddenIdentity && row.api?.kiroMethod === method),
      }));
    },
  };
  return {
    dedupe: family => managers[family].dedupe(),
    previewApiModels: (input, signal) => accounts.modelList(input, signal),
    modelMapOptions: (query, signal) => 'tag' in query ? accounts.apiGroupModelMap(query.tag, signal) : accounts.modelMapOptions(query.id, signal),
    saveGroupModelMap: (tag, models) => accounts.saveApiGroupModelMap(tag, models),
    localImports: kind => imports[kind]?.() ?? [],
  };
}

/** 只连接现有管理器和查询入口，不在适配器里重做登录、额度采集或模型探测。 */
export function createManagerAdapterDeps(sources: ManagerSources): DefaultAdaptersDeps {
  const { accounts, kiro, agy, codex, pi, codebuddy, dsh, accountDb, accountSnapshots, cliModels, engineModels } = sources;
  const quota = (kind: AccountKind): DefaultAdaptersDeps['codex']['fetchRawQuota'] => async (accountId, opts) => {
    const key = { family: ACCOUNT_KIND_FAMILY[kind], id: accountId };
    opts.signal?.throwIfAborted();
    if (opts.refresh) await accountSnapshots.refresh(key);
    opts.signal?.throwIfAborted();
    const sample = accountDb.get(key)?.observation?.quota;
    if (!sample || sample.fetchedAt === null) throw fault('UNSUPPORTED', '这个账号还没有额度数据');
    return { kind, accountId, sampledAt: sample.fetchedAt, raw: sample.value };
  };
  const main = {
    remove: (id: string) => accounts.remove(id),
    setActive: (id: string | null) => accounts.setDefaultAccount(id ?? 'default'),
    setLabel: (id: string, label: string) => accounts.setLabel(id, label),
    test: (id: string, opts?: { signal?: AbortSignal }) => accounts.testAccount(id, opts?.signal),
    models: async (id: string, opts?: { fresh?: boolean; signal?: AbortSignal }) => {
      opts?.signal?.throwIfAborted();
      // 模型表是共用缓存：请求断开只结束等待，在途刷新照常写回缓存（自带超时）
      const list = await waitForProbe(cliModels.get(!!opts?.fresh, null, id), opts?.signal);
      if (!list) throw fault('UNSUPPORTED', '当前无法读取这个账号的模型');
      return list.models;
    },
  };
  function delegate(kind: 'agy' | 'codex' | 'pi' | 'codebuddy' | 'dsh', clear: () => Promise<void>) {
    const manager = sources[kind];
    return {
      remove: (id: string) => manager.remove(id),
      setActive: (id: string | null) => id === null ? clear() : manager.switchTo(id),
      setLabel: (id: string, label: string) => manager.setLabel(id, label),
      test: (id: string, opts?: { signal?: AbortSignal }) => manager.testAccount(id, opts?.signal),
      models: async (id: string, opts?: { fresh?: boolean; signal?: AbortSignal }) =>
        (await engineModels(kind, id, opts?.fresh, opts?.signal)).map(({ id: value, name: displayName, ...meta }) => ({ value, displayName, ...meta })),
    };
  }
  return {
    claude: {
      ...main, fetchRawQuota: quota('claude'),
      beginLogin: ctx => accounts.beginClaudeLogin(ctx),
      inspectDir: (dir, place) => accounts.inspectClaudeDir(dir, place),
      isDirProtected: id => accounts.isDirProtected(id),
      reloginProblem: id => accounts.reloginProblem(id),
      resetProbe: async id => probeOutput(await accounts.runResetProbe(id)),
      setResetProbe: (id, enabled) => { accounts.setResetProbe(id, enabled); },
    },
    api: {
      ...main,
      beginLogin: ctx => accounts.beginApiLogin(ctx),
      inspectDir: dir => accounts.inspectApiDir(dir),
      isDirProtected: id => accounts.isDirProtected(id),
      reloginProblem: id => accounts.reloginProblem(id),
      setApiTag: (id, tag) => accounts.setApiTag(id, tag),
      updateModelMap: (id, { models }) => accounts.saveModelMap(id, models),
    },
    kiro: {
      ...main, fetchRawQuota: quota('kiro'),
      beginLogin: ctx => kiro.beginAccountLogin(ctx),
      inspectDir: (dir, place) => kiro.inspectAccountDir(dir, place),
      isDirProtected: id => accounts.isDirProtected(id),
      reloginProblem: id => kiro.reloginProblem(id),
      updateModelMap: (id, { models }) => accounts.saveModelMap(id, models),
      serviceStatus: () => kiro.serviceStatus(),
      serviceStart: () => kiro.startService(),
      serviceStop: () => kiro.stopService(false),
    },
    agy: {
      ...delegate('agy', () => agy.clearActive()), fetchRawQuota: quota('agy'),
      beginLogin: ctx => agy.beginAccountLogin(ctx),
      inspectDir: (dir, place) => agy.inspectAccountDir(dir, place),
      isDirProtected: id => agy.isDirProtected(id),
      reloginProblem: id => agy.reloginProblem(id),
      resetProbe: async id => probeOutput(await agy.runResetProbe(id)),
      setResetProbe: (id, enabled) => { agy.setResetProbe(id, enabled); },
    },
    codex: {
      ...delegate('codex', () => codex.switchTo('default')), fetchRawQuota: quota('codex'),
      defaultAccountDir: () => codex.accountFor('default')!.dir!,
      beginLogin: ctx => codex.beginAccountLogin(ctx),
      inspectDir: (dir, place) => codex.inspectAccountDir(dir, place),
      isDirProtected: id => codex.isDirProtected(id),
      reloginProblem: id => codex.reloginProblem(id),
      resetProbe: async id => probeOutput(await codex.runResetProbe(id)),
      setResetProbe: (id, enabled) => { codex.setResetProbe(id, enabled); },
    },
    pi: {
      ...delegate('pi', () => pi.clearActive()),
      beginLogin: ctx => pi.beginAccountLogin(ctx),
      inspectDir: (dir, place) => pi.inspectAccountDir(dir, place),
      isDirProtected: id => pi.isDirProtected(id),
      reloginProblem: id => pi.reloginProblem(id),
      modelsView: (id, preview, signal) => pi.manageModels(id, { action: preview ? 'preview' : 'read', signal }),
      manageModels: (id, input) => pi.manageModels(id, input.mode === 'auto'
        ? { action: 'save', range: 'auto' } : { action: 'save', range: 'specified', models: input.models }),
    },
    codebuddy: {
      ...delegate('codebuddy', () => codebuddy.clearActive()), fetchRawQuota: quota('codebuddy'),
      beginLogin: ctx => codebuddy.beginAccountLogin(ctx),
      inspectDir: (dir, place) => codebuddy.inspectAccountDir(dir, place),
      isDirProtected: id => codebuddy.isDirProtected(id),
      reloginProblem: id => codebuddy.reloginProblem(id),
      createMain: (id, payload) => accounts.addCodeBuddyMain(id, payload.label ?? '', newGatewayKey(), DEFAULT_CODEBUDDY_MODEL_MAP),
    },
    dsh: {
      ...delegate('dsh', () => dsh.clearActive()), fetchRawQuota: quota('dsh'),
      beginLogin: ctx => dsh.beginAccountLogin(ctx),
      inspectDir: (dir, place) => dsh.inspectAccountDir(dir, place),
      isDirProtected: id => dsh.isDirProtected(id),
      reloginProblem: id => dsh.reloginProblem(id),
    },
  };
}
