import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ADAPTER_DECLARATIONS } from '../../declarations.js';
import { ENGINE_LABELS, REQUIRED_CAPS, type EngineAccountInfo } from '@cosyee/shared';
import { fault, type AccountSite, type AdoptedSession, type DriverProcess, type EngineAdapter,
  type GuestInstall, type Placement } from '../../../contract.js';
import { isTesting } from '../../../runtime/diagnostic.js';
import { withLoginForward } from '../../../runtime/loginForward.js';
import { childEnv, siteEnv, type Cli } from './rpc.js';
import type { Family } from './resources.js';

interface Entry {
  id: string;
  label: string;
  loggedIn: boolean | null;
  active: boolean;
  delegateDefault?: boolean;
  disabled?: boolean;
  authMode?: string | null;
  plan?: string | null;
  groupLabel?: string;
  icon?: string;
  locked?: string;
}

export interface HostOptions {
  machine: string;
  accounts: {
    list(o?: { probe?: boolean }): { list: Entry[] };
    accountFor(id: string): { dir: string | null; generation?: number; guest?: GuestAccount; api?: boolean } | null;
  };
  watchAccounts?: EngineAdapter['watchAccounts'];
  // 旧绑定表没有 cwd 和模型，接线时与旧会话索引合并后传入。
  legacy?(id: string): Promise<(Omit<AdoptedSession, 'native'> & { engine: string; nativeId?: string }) | null>;
  /** Codex 运行期收到限额更新或主动查到原始限额时回写账号服务（带进程创建时代次） */
  onRateLimits?(accountId: string, raw: unknown, generation?: number): void;
  /** Codex 运行期检测到 CLI 协议不兼容时通知宿主 */
  onProtocolIncompatible?(accountId: string, reason: string): void;
  /** Agy 会话子进程握手就绪时上报 PID，供账号服务从存活进程读额度 */
  onProcReady?(accountId: string, pid: number): void;
  guest?: GuestInstall;
  cli?: Cli;
  /** 运行时注入的位置解析与宿主回环转发能力；缺省时 login 明确报不支持。 */
  placement?: (() => LoginPlacement) | LoginPlacement;
}

import type { GuestAccount } from '../../../../vm/accountProtocol.js';
import { guestRuntimeSite, guestSessionRoot } from '../../../../accounts/guestSessions.js';

type LoginMode = 'chatgpt' | 'apiKey' | 'deviceAuth' | 'agy';

export function agyLoginArgs(home: string) {
  return ['acp', '--login', '--gemini-dir', path.posix.dirname(home.replaceAll('\\', '/')), '--app-data-dir', path.basename(home)];
}

export const agyLoginEnv = { SSH_CONNECTION: '127.0.0.1 54321 127.0.0.1 22' };

export function codexLogin(mode: string) {
  if (!['chatgpt', 'apiKey', 'deviceAuth'].includes(mode)) throw fault('UNSUPPORTED', '不支持该登录方式');
  return { port: mode === 'chatgpt' ? 1455 : null,
    args: ['-c', 'cli_auth_credentials_store="file"', ...mode === 'chatgpt' ?
      ['app-server', '--listen', 'stdio://'] : ['login', mode === 'apiKey' ? '--with-api-key' : '--device-auth']] };
}
export type LoginPlacement = Pick<Placement, 'resolve' | 'spawn' | 'forwardLogin'>;

export interface CliAdapter extends EngineAdapter {
  /** 只读原生历史用的登记目录，不代表可在本机启动。 */
  directory(id: string): Promise<string>;
  // 保留账号服务现有的流式交互与登录状态机。登录数据只走 stdin/stdout。
  spawnLogin(placement: LoginPlacement, id: string, mode: LoginMode, signal?: AbortSignal): Promise<DriverProcess>;
}

type Migrate = (o: { sessionId: string; fromAccountId: string; toAccountId: string; cwd: string; root: string }) =>
  Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }>;

export function createAdapter(type: Family, options: HostOptions, createDriver: EngineAdapter['createDriver'],
  root: (dir: string) => string, isIsolatedDir: (dir: string, type: Family) => boolean, migrate: Migrate): CliAdapter {
  const codex = type === 'codex';
  const label = ENGINE_LABELS[type];
  const kind = codex ? 'thread' : 'session';
  const ref = (accountId: string) => ({ machine: options.machine, type, accountId });
  // 与旧账号菜单一致：list 时交给旧账号源按 probe:true 触发后台探测（旧源内部单飞与缓存），本层不自己起进程。
  const list = () => options.accounts.list({ probe: true }).list;
  // 停用和未登录由启动前检查（runtime/ready.ts）拦；这里不拦，迁出会话、读历史仍要拿到目录。
  async function directory(id: string) {
    const entry = options.accounts.accountFor(id);
    const dir = entry?.guest ? guestSessionRoot(entry.guest) : entry?.dir;
    if (!dir || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !path.isAbsolute(dir)) throw fault('ACCOUNT_NOT_FOUND', '找不到账号目录');
    // 虚拟机账号首次运行前还没有会话目录，先建好才能迁入会话
    if (entry?.guest) await mkdir(dir, { recursive: true }).catch(() => {});
    const st = await lstat(dir).catch(() => null);
    if (!st?.isDirectory()) throw fault('ACCOUNT_UNAVAILABLE', '账号目录不可用');
    return path.resolve(dir);
  }

  async function accounts(entries = list()): Promise<EngineAccountInfo[]> {
    const result = await Promise.all(entries.map(async (a): Promise<EngineAccountInfo> => {
      const state: EngineAccountInfo['state'] = a.disabled ? 'disabled'
        : a.loggedIn === true ? 'ready'
          : a.loggedIn === false ? 'auth-required' : 'unknown';
      return { ref: ref(a.id), label: a.label || label, group: a.authMode ?? undefined,
        groupLabel: a.groupLabel || label, icon: a.icon || type,
        ...(a.locked ? { locked: a.locked } : {}),
        plan: a.plan ?? undefined, state, isDefault: false };
    }));
    const active = result.find((a, i) => entries[i].active && a.state === 'ready') ?? result.find(a => a.state === 'ready');
    if (active) active.isDefault = true;
    return result;
  }

  async function site(accountId: string, where: 'host' | 'sandbox'): Promise<AccountSite> {
    // 手动测试放行停用账号时，启动前检查看不到它没登录，在这里补上
    if (isTesting(type, accountId)
      && options.accounts.list({ probe: false }).list.find(a => a.id === accountId)?.loggedIn === false) {
      throw fault('ACCOUNT_UNAVAILABLE', '这个账号还没登录，请登录后重发');
    }
    const entry = options.accounts.accountFor(accountId);
    if (entry?.guest) return guestRuntimeSite(type, accountId, entry.guest, !!entry.api, where === 'sandbox');
    const local = await directory(accountId);
    // 两个位置分开登录，不能通过错误的账号登记把凭据带到另一边。
    if (isIsolatedDir(local, type) !== (where === 'sandbox')) {
      throw fault('ACCOUNT_UNAVAILABLE', where === 'sandbox' ? '请重新添加账号，在虚拟机里登录' : '这个账号只能在虚拟机里使用');
    }
    const home = where === 'host' ? local : '/home/engine/.' + type + '-accounts/' + accountId;
    return {
      home, env: codex ? { CODEX_HOME: home } : { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        // 虚拟机里的版本固定，不能自己换掉
        ...(where === 'sandbox' && { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }) },
      unset: codex ? ['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'] :
        ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'],
      mounts: home === local ? [] : [{ host: local, guest: home, mode: 'rw' }],
    };
  }

  async function spawnLogin(placement: LoginPlacement, id: string, mode: LoginMode, signal?: AbortSignal): Promise<DriverProcess> {
    if (codex ? !['chatgpt', 'apiKey', 'deviceAuth'].includes(mode) : mode !== 'agy') throw fault('UNSUPPORTED', '不支持该登录方式');
    if (options.accounts.accountFor(id)?.guest) throw fault('UNSUPPORTED', '虚拟机账号请通过账号管理重新登录');
    const account = ref(id);
    const vm = placement.resolve(account).mode === 'vm';
    const { home, env, unset } = await site(id, vm ? 'sandbox' : 'host');
    const cli = vm ? { command: type } : options.cli ?? { command: type };
    const { args, port } = codex ? codexLogin(mode) : { args: agyLoginArgs(home), port: null };
    if (!codex) Object.assign(env, agyLoginEnv);
    const driver = { accountId: id, home, env, unset };
    const spawn = () => placement.spawn(account, cli.command, [...cli.args ?? [], ...args],
      { env: vm ? siteEnv(driver) : childEnv(driver), signal });
    if (!vm || port === null) return spawn();
    if (!placement.forwardLogin) throw fault('UNSUPPORTED', '沙箱浏览器登录需要宿主回环端口转发');
    return withLoginForward(() => placement.forwardLogin!(account, port), signal, spawn);
  }

  return {
    type, label, icon: type, history: ADAPTER_DECLARATIONS[type].history, accounts, directory, site, createDriver, watchAccounts: options.watchAccounts,
    capabilities: [...REQUIRED_CAPS, ...ADAPTER_DECLARATIONS[type].optional].map(id => ({ id, version: 1 })),
    async defaultAccount({ preferDelegate }) {
      const entries = list();
      const all = await accounts(entries);
      const preferred = preferDelegate && all.find((a, i) => entries[i].delegateDefault && a.state === 'ready');
      return (preferred || all.find(a => a.isDefault))?.ref.accountId ?? null;
    },
    async guestInstall() {
      if (options.guest) return options.guest;
      if (codex && options.cli?.version) return { kind: 'npm', package: '@openai/codex', bin: type, version: options.cli.version };
      throw fault('ENGINE_UNAVAILABLE', '缺少与宿主版本匹配的 CLI 安装清单');
    },
    async hostCall(op, payload, { accountId }) {
      if (codex && op === 'accountGeneration') {
        return options.accounts.accountFor(accountId)?.generation ?? null;
      }
      if (codex && op === 'observeRateLimits') {
        const p = payload as { raw?: unknown; generation?: unknown } | null;
        const wrapped = !!p && typeof p === 'object' && 'raw' in p && ('generation' in p);
        const raw = wrapped ? p.raw : payload;
        const generation = wrapped && typeof p.generation === 'number' && Number.isInteger(p.generation)
          ? p.generation : undefined;
        options.onRateLimits?.(accountId, raw, generation);
        return null;
      }
      if (codex && op === 'protocolIncompatible') {
        const reason = (payload as { reason?: unknown } | null)?.reason;
        if (typeof reason === 'string' && reason) options.onProtocolIncompatible?.(accountId, reason);
        return null;
      }
      if (!codex && op === 'procReady') {
        const pid = (payload as { pid?: unknown } | null)?.pid;
        if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) options.onProcReady?.(accountId, pid);
        return null;
      }
      throw fault('UNSUPPORTED', '不支持该宿主操作');
    },
    async adopt(id) {
      const record = await options.legacy?.(id);
      if (!record || record.engine !== type) return null;
      const { engine: _, nativeId, ...data } = record;
      if (!nativeId || !data.accountId || !data.cwd) throw fault('SESSION_NOT_FOUND', '旧会话缺少账号、项目或原生编号');
      return { ...data, native: { kind, id: nativeId } };
    },
    async migrate({ native, from, to, cwd }) {
      if (native.kind !== kind || !/^[a-zA-Z0-9_-]{1,128}$/.test(native.id)) throw fault('INVALID_ARGUMENT', '原生会话编号无效');
      // 旧迁移函数由账号根推导源和目的地，先核实两端确为登记的托管目录。
      const base = root(await directory(from));
      for (const id of [from, to]) {
        if (await directory(id) !== path.resolve(base, id)) throw fault('UNSUPPORTED', '无法迁移非托管目录');
      }
      const r = await migrate({ sessionId: native.id, fromAccountId: from, toAccountId: to, cwd, root: base });
      if (!r.ok) throw fault('SESSION_NOT_FOUND', '迁移原生会话失败');
      return { ...native, id: r.sessionId };
    },
    spawnLogin,
    async login(id: string, o?: { signal?: AbortSignal; mode?: string }): Promise<DriverProcess> {
      if (!options.placement)
        throw fault('UNSUPPORTED', codex ? '尚未接入 Codex 登录服务' : '尚未接入 Antigravity 登录服务');
      const placement = typeof options.placement === 'function' ? options.placement() : options.placement;
      return spawnLogin(placement, id, (o?.mode ?? (codex ? 'chatgpt' : 'agy')) as LoginMode, o?.signal);
    },
  };
}
