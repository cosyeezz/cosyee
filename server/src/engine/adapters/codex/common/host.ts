import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { REQUIRED_CAPS, type EngineAccountInfo } from '@cosyee/shared';
import { fault, type AccountSite, type AdoptedSession, type DriverProcess, type EngineAdapter,
  type GuestInstall, type Placement } from '../../../contract.js';
import { isIsolatedDir } from '../../../../accounts/isolated.js';
import { isTesting } from '../../../runtime/diagnostic.js';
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
    accountFor(id: string): { dir: string | null } | null;
  };
  watchAccounts?: EngineAdapter['watchAccounts'];
  // 旧绑定表没有 cwd 和模型，接线时与旧会话索引合并后传入。
  legacy?(id: string): Promise<(Omit<AdoptedSession, 'native'> & { engine: string; nativeId?: string }) | null>;
  takeReminders?(accountId: string, sessionId: string): Promise<string[]>;
  /** Codex 运行期收到限额更新或主动查到原始限额时回写账号服务 */
  onRateLimits?(accountId: string, raw: unknown): void;
  /** Codex 运行期检测到 CLI 协议不兼容时通知宿主 */
  onProtocolIncompatible?(accountId: string, reason: string): void;
  /** Agy 会话子进程握手就绪时上报 PID，供账号服务从存活进程读额度 */
  onProcReady?(accountId: string, pid: number): void;
  guest?: GuestInstall;
  cli?: Cli;
  /** 运行时注入的位置解析与宿主回环转发能力；缺省时 login 明确报不支持。 */
  placement?: (() => LoginPlacement) | LoginPlacement;
}

type LoginMode = 'chatgpt' | 'apiKey' | 'deviceAuth' | 'agy';
export type LoginPlacement = Pick<Placement, 'resolve' | 'spawn' | 'forwardLogin'>;

export interface CliAdapter extends EngineAdapter {
  // 保留账号服务现有的流式交互与登录状态机。登录数据只走 stdin/stdout。
  spawnLogin(placement: LoginPlacement, id: string, mode: LoginMode, signal?: AbortSignal): Promise<DriverProcess>;
}

type Migrate = (o: { sessionId: string; fromAccountId: string; toAccountId: string; cwd: string; root: string }) =>
  Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }>;

export function createAdapter(type: Family, options: HostOptions, createDriver: EngineAdapter['createDriver'],
  root: (dir: string) => string, migrate: Migrate): CliAdapter {
  const codex = type === 'codex';
  const label = codex ? 'Codex' : 'Antigravity';
  const kind = codex ? 'thread' : 'session';
  const ref = (accountId: string) => ({ machine: options.machine, type, accountId });
  // 与旧账号菜单一致：list 时交给旧账号源按 probe:true 触发后台探测（旧源内部单飞与缓存），本层不自己起进程。
  const list = () => options.accounts.list({ probe: true }).list;
  async function directory(id: string, forLogin = false) {
    const entry = options.accounts.list({ probe: false }).list.find(a => a.id === id);
    if (entry) {
      if (entry.disabled && !isTesting(type, id)) throw fault('ACCOUNT_UNAVAILABLE', '这个账号已停用，请启用后重发');
      if (!forLogin && entry.loggedIn === false) throw fault('ACCOUNT_UNAVAILABLE', '这个账号还没登录，请登录后重发');
    }
    const dir = options.accounts.accountFor(id)?.dir;
    if (!dir || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !path.isAbsolute(dir)) throw fault('ACCOUNT_NOT_FOUND', '找不到账号目录');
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

  async function siteFor(accountId: string, where: 'host' | 'sandbox', forLogin: boolean): Promise<AccountSite> {
    const local = await directory(accountId, forLogin);
    // Codex 两种模式共用账号目录；Antigravity 分开登录，凭据不能带到另一边
    if (!codex && isIsolatedDir(local, 'agy') !== (where === 'sandbox')) {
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

  function site(accountId: string, where: 'host' | 'sandbox'): Promise<AccountSite> {
    return siteFor(accountId, where, false);
  }

  async function spawnLogin(placement: LoginPlacement, id: string, mode: LoginMode, signal?: AbortSignal): Promise<DriverProcess> {
    if (codex ? !['chatgpt', 'apiKey', 'deviceAuth'].includes(mode) : mode !== 'agy') throw fault('UNSUPPORTED', '不支持该登录方式');
    const account = ref(id);
    const vm = placement.resolve(account).mode === 'vm';
    const { home, env, unset } = await siteFor(id, vm ? 'sandbox' : 'host', true);
    const cli = vm ? { command: type } : options.cli ?? { command: type };
    const args = codex ? ['-c', 'cli_auth_credentials_store="file"', ...mode === 'chatgpt' ?
      ['app-server', '--listen', 'stdio://'] : ['login', mode === 'apiKey' ? '--with-api-key' : '--device-auth']] :
      ['acp', '--login', '--gemini-dir', path.posix.dirname(home.replaceAll('\\', '/')), '--app-data-dir', path.basename(home)];
    if (!codex) env.SSH_CONNECTION = '127.0.0.1 54321 127.0.0.1 22';
    let stop: (() => Promise<void>) | undefined;
    if (vm && mode === 'chatgpt') {
      if (!placement.forwardLogin) throw fault('UNSUPPORTED', '沙箱浏览器登录需要宿主回环端口 1455 转发');
      stop = await placement.forwardLogin(account, 1455);
    }
    try {
      const driver = { accountId: id, home, env, unset };
      const proc = await placement.spawn(account, cli.command, [...cli.args ?? [], ...args],
        { env: vm ? siteEnv(driver) : childEnv(driver), signal });
      if (stop) void proc.exited.then(stop, stop).catch(() => {});
      return proc;
    } catch (e) { await stop?.(); throw e; }
  }

  return {
    type, label, icon: type, history: 'runtime', accounts, site, createDriver, watchAccounts: options.watchAccounts,
    capabilities: [...REQUIRED_CAPS, 'steer', 'fork', 'compact', 'images', 'ask', 'plan', 'effort', 'quota', 'login',
      ...codex ? ['rewind'] : []].map(id => ({ id, version: 1 })),
    async defaultAccount({ kind }) {
      const entries = list();
      const all = await accounts(entries);
      const preferred = kind === 'delegate' && all.find((a, i) => entries[i].delegateDefault && a.state === 'ready');
      return (preferred || all.find(a => a.isDefault))?.ref.accountId ?? null;
    },
    async guestInstall() {
      if (options.guest) return options.guest;
      if (codex && options.cli?.version) return { kind: 'npm', package: '@openai/codex', bin: type, version: options.cli.version };
      throw fault('ENGINE_UNAVAILABLE', '缺少与宿主版本匹配的 CLI 安装清单');
    },
    async hostCall(op, payload, { sessionId, accountId }) {
      if (op === 'takeReminders') {
        if (!sessionId) throw fault('UNSUPPORTED', '不支持该宿主操作');
        return options.takeReminders?.(accountId, sessionId) ?? [];
      }
      if (codex && op === 'observeRateLimits') {
        options.onRateLimits?.(accountId, payload);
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
