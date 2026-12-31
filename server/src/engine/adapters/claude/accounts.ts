import fs from 'node:fs/promises';
import path from 'node:path';
import type { AccountEntry, AccountRef, ApiModelMap, EngineAccountInfo } from '@cosyee/shared';
import { encodeCwd, isSafeId } from '../../shared/pathIds.js';
import { EngineFault, fault, type AccountSite, type Placement, type SandboxMount } from '../../contract.js';
import { isTesting } from '../../runtime/diagnostic.js';
import { resolveCli } from './cli.js';

const storage = '/storage';
import { guestProbe } from '../../../accounts/guestEngines.js';

const config = '/home/self/.claude';
const unsupported = () => fault('UNSUPPORTED', 'macOS 的 Claude 暂只支持直连');

/** 旧账号源可补充的展示字段；未提供时按分组/引擎推导。 */
export interface ClaudeAccountEntry extends AccountEntry {
  groupLabel?: string;
  icon?: string;
  locked?: string;
  /** Kiro 凭据组 ID；缺省时 Claude 的 Kiro 账号按账号 id（旧 kiro.rs 分组名）推导。 */
  kiroId?: string;
}

export interface ClaudeAccountInfo extends EngineAccountInfo {
  kiroId?: string;
}

// 与旧菜单分区一致：Claude 订阅 / API（含 CodeBuddy 主账号）/ Kiro（类型标签只作组内子分组）。
const SECTION_LABELS = { claude: 'Claude 订阅', api: 'API', kiro: 'Kiro' } as const;
const SECTION_ICONS = { claude: 'claude', api: 'api', kiro: 'kiro' } as const;

// 只依赖原账号服务的本地只读接口。账号页和网关由宿主在接线时注入。
export interface ClaudeAccounts {
  listAsync(): Promise<{ list: ClaudeAccountEntry[]; apiGroups?: ApiGroupMaps }>;
  activeId(): string;
  subagentClaudeId(): string;
  dirFor(id: string): string | null | undefined;
  guestAccount?(id: string): { source?: { engine: string; accountId: string }; api: boolean; disabled: boolean } | undefined;
  sessionAccountState(id: string): { id: string; missing: boolean };
}

export interface ClaudeBridge {
  claude: AccountRef;
  upstream: AccountRef;
  /** 此入口仅限指定账号，网关不得调用公共候选池。 */
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
}

type ApiGroupMaps = Record<string, { models: ApiModelMap }>;

export interface SiteApi {
  codebuddy?: { accountId: string };
  kiro: boolean;
  apply(env: Record<string, string>, unset: Set<string>, baseUrl?: string): void;
}

export interface AccountOptions {
  machine: string;
  accounts: ClaudeAccounts;
  /** 宿主机原有的共享目录（其他账号的 projects 链接指向这里）。 */
  baseHome: string;
  resolveApi(id: string, dir: string | null, groups?: ApiGroupMaps): SiteApi | null | Promise<SiteApi | null>;
  platform?: NodeJS.Platform;
  placement?: () => Pick<Placement, 'fetch' | 'spawn' | 'resolve'>;
  /** 注册或更新指定账号的网关路由，返回只监听回环的 Claude API 入口。 */
  bindBridge?(binding: ClaudeBridge): Promise<string>;
  isIsolatedDir(dir: string): boolean;
}

// Keep the probe/secure-storage path stable. Runtime state belongs to the sandbox, not the account.
const sessionConfig = '/home/self/.claude-session';
export function guestClaudeSite(guestAccount: NonNullable<AccountSite['guestAccount']>, api: boolean): AccountSite {
  return { home: config, guestAccount, mounts: [],
    env: { CLAUDE_CONFIG_DIR: 'txId' in guestAccount ? config : sessionConfig, CLAUDE_SECURESTORAGE_CONFIG_DIR: config,
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1', ...(api && { COSYEE_GUEST_API: '1' }) },
    unset: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] };
}

export class AccountSites {
  readonly base: string;
  private readonly loggingIn = new Set<string>();
  constructor(private o: AccountOptions) {
    this.base = o.baseHome;
  }

  private ref(accountId: string, type = 'claude'): AccountRef {
    return { machine: this.o.machine, type, accountId };
  }

  private info(a: ClaudeAccountEntry): ClaudeAccountInfo {
    const group = a.apiTag || (a.kiro ? 'kiro' : a.codebuddy ? 'wb' : a.api ? 'api' : 'claude');
    const section = a.api || a.codebuddy ? 'api' : a.kiro ? 'kiro' : 'claude';
    const kiroId = a.kiroId ?? (a.kiro ? a.id : undefined);
    return {
      ref: this.ref(a.id), label: a.label || (a.isDefault ? '默认账号' : 'Claude'),
      group,
      groupLabel: a.groupLabel || SECTION_LABELS[section],
      icon: a.icon || SECTION_ICONS[section],
      ...(a.locked ? { locked: a.locked } : {}),
      ...(kiroId ? { kiroId } : {}),
      isDefault: a.active, plan: a.plan ?? undefined,
      state: a.disabled ? 'disabled' : a.loggedIn && a.codebuddy?.loggedIn !== false ? 'ready' : 'auth-required',
      loginId: a.kiro ? 'kiro:' + a.id : undefined,
    };
  }

  async list() {
    // 虚拟机里登录的 Kiro 账号没有接口地址，只能用于 Kiro 命令行
    return (await this.o.accounts.listAsync()).list.filter(a => !a.kiro?.vm).map(a => this.info(a));
  }

  async defaultAccount(delegate = false) {
    const preferred = delegate ? this.o.accounts.subagentClaudeId() : this.o.accounts.activeId();
    // 没有可用账号时返回空串，不能回落到 default。
    if (!preferred) return null;
    const isolated = (id: string) => !!this.o.accounts.guestAccount?.(id) || this.isIsolated(this.o.accounts.dirFor(id) ?? null);
    // 选中独立账号但它还没登录时，只能换另一个独立账号，不能改用本机账号。
    const onlyIsolated = isolated(preferred);
    const ready = (await this.list()).filter(a => a.state === 'ready' && (!onlyIsolated || isolated(a.ref.accountId)));
    const selected = ready.find(a => a.ref.accountId === preferred) ?? ready.find(a => a.ref.accountId === 'default')
      ?? (delegate ? ready.find(a => a.group === 'claude') : undefined) ?? ready[0];
    return selected?.ref.accountId ?? null;
  }

  async resolve(id: string) {
    if (!isSafeId(id)) throw fault('ACCOUNT_NOT_FOUND', 'Claude 账号不存在');
    const { list, apiGroups } = await this.o.accounts.listAsync();
    const entry = list.find(a => a.id === id);
    if (!entry) throw fault('ACCOUNT_NOT_FOUND', 'Claude 账号不存在');
    if (entry.kiro?.vm) throw fault('ACCOUNT_UNAVAILABLE', '这个账号只能用于 Kiro');
    if (this.o.accounts.guestAccount?.(id)) throw fault('ACCOUNT_UNAVAILABLE', '虚拟机账号没有本机目录');
    const dir = this.o.accounts.dirFor(id);
    const state = this.info(entry).state;
    const loggedIn = entry.loggedIn && entry.codebuddy?.loggedIn !== false;
    const testing = state === 'disabled' && loggedIn && isTesting('claude', id);
    if (dir === undefined || (!testing && (state === 'disabled' || state !== 'ready' && !this.loggingIn.has(id)))) {
      throw fault('ACCOUNT_UNAVAILABLE', 'Claude 账号不可用');
    }
    const home = dir ?? this.base;
    if (!(await fs.stat(home).catch(() => null))?.isDirectory()) throw fault('ACCOUNT_UNAVAILABLE', 'Claude 账号目录不可用');
    const api = await this.o.resolveApi(id, dir, apiGroups);
    if ((entry.api || entry.kiro || entry.codebuddy) && !api ||
        entry.codebuddy?.accountId !== api?.codebuddy?.accountId || !!entry.kiro !== !!api?.kiro) {
      throw fault('ACCOUNT_UNAVAILABLE', 'Claude 账号配置不可用');
    }
    return { dir, home, api };
  }

  private async bridge(id: string, api: SiteApi) {
    const { bindBridge, placement } = this.o;
    if (!bindBridge || !placement) throw fault('EGRESS_BLOCKED', 'Claude 账号桥接未就绪');
    const upstream = api.codebuddy ? this.ref(api.codebuddy.accountId, 'codebuddy') : this.ref(id, 'kirocli');
    try {
      const url = new URL(await bindBridge({
        claude: this.ref(id), upstream: { ...upstream },
        fetch: async (input, init) => {
          try { return await placement().fetch(upstream, input, init); }
          catch (e) {
            if (e instanceof EngineFault) throw e;
            throw fault('ENGINE_UNAVAILABLE', '指定上游账号请求失败');
          }
        },
      }));
      if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && !url.username && !url.password) return url;
    } catch (e) {
      if (e instanceof EngineFault) throw e;
    }
    throw fault('EGRESS_BLOCKED', 'Claude 账号桥接不可用');
  }

  private checkSandbox() {
    if ((this.o.platform ?? process.platform) === 'darwin') throw unsupported();
  }

  private isIsolated(dir: string | null): boolean {
    if (!dir) return false;
    return this.o.isIsolatedDir(dir);
  }

  async site(id: string, where: 'host' | 'sandbox'): Promise<AccountSite> {
    const sandbox = where === 'sandbox';
    if (sandbox) this.checkSandbox();
    const guest = this.o.accounts.guestAccount?.(id);
    if (guest) {
      if (!sandbox || guest.disabled && !isTesting('claude', id)) throw fault('ACCOUNT_UNAVAILABLE', '虚拟机账号不可用');
      if (!guest.source || guest.source.engine !== 'claude' || guest.source.accountId !== id || !isSafeId(id))
        throw fault('ACCOUNT_UNAVAILABLE', '旧虚拟机账号需要重新登录');
      return guestClaudeSite({ engine: guest.source.engine, accountId: id }, guest.api);
    }
    return this.buildSite(id, sandbox, await this.resolve(id));
  }

  async loginSite(id: string, dir: string) {
    this.checkSandbox();
    if (!isSafeId(id)) throw fault('ACCOUNT_NOT_FOUND', '登录目标不可用');
    return this.buildSite(id, true, { dir, home: dir, api: null });
  }

  private async buildSite(id: string, sandbox: boolean, { home, dir, api }: Awaited<ReturnType<AccountSites['resolve']>>): Promise<AccountSite> {
    const isolated = this.isIsolated(dir);
    if (sandbox && !isolated) {
      throw fault('ACCOUNT_UNAVAILABLE', '请重新添加账号，在虚拟机里登录');
    }
    if (!sandbox && isolated) {
      throw fault('ACCOUNT_UNAVAILABLE', '独立隔离账号仅支持在虚拟机里运行');
    }
    const env: Record<string, string> = { CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1' };
    const unset = new Set(Object.keys(process.env).filter(k => /^(CLAUDE_CODE_|CLAUDECODE$)/i.test(k)));
    unset.add('CLAUDE_CODE_OAUTH_TOKEN');
    unset.add('COSYEE_API_URL');
    unset.add('COSYEE_AGENT_TOKEN');
    const site: AccountSite = { home, env, mounts: [] };
    if (sandbox) {
      const host = dir!;
      site.home = storage;
      site.mounts.push({ host, guest: storage, mode: 'rw' });
      env.CLAUDE_SECURESTORAGE_CONFIG_DIR = storage;
      env.CLAUDE_CONFIG_DIR = config;
    } else if (dir) {
      env.CLAUDE_CONFIG_DIR = dir;
      unset.add('CLAUDE_SECURESTORAGE_CONFIG_DIR');
    }
    if (api) {
      let baseUrl: string | undefined;
      if (api.codebuddy || api.kiro) {
        const url = await this.bridge(id, api);
        baseUrl = url.href.replace(/\/$/, '');
        if (sandbox) site.loopback = [Number(url.port)];
      }
      api.apply(env, unset, baseUrl);
    } else if (dir || sandbox) {
      for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) unset.add(k);
    }
    site.unset = [...unset].filter(k => !Object.hasOwn(env, k));
    return site;
  }

  async historyHome(id: string) {
    if (!this.o.accounts.guestAccount?.(id)) return (await this.resolve(id)).home;
    await this.site(id, 'sandbox');
    return this.base;
  }

  sessionConfigDir(id: string): string | undefined {
    if (!isSafeId(id)) return;
    const guest = this.o.accounts.guestAccount?.(id);
    if (!guest) return this.o.accounts.dirFor(id) === undefined ? undefined : config;
    if (guest.source?.engine !== 'claude' || guest.source.accountId !== id)
      throw fault('ACCOUNT_UNAVAILABLE', '旧虚拟机账号需要重新登录');
    return sessionConfig;
  }

  projectMounts(id: string, p: { hostCwd: string; guestCwd: string }): SandboxMount[] {
    this.checkSandbox();
    const runtime = this.sessionConfigDir(id);
    if (!runtime) throw fault('ACCOUNT_NOT_FOUND', 'Claude 账号不存在');
    if (!path.isAbsolute(p.hostCwd) || !path.posix.isAbsolute(p.guestCwd)) throw fault('INVALID_ARGUMENT', '需要绝对项目路径');
    return [{ host: path.join(this.base, 'projects', encodeCwd(p.hostCwd)),
      guest: runtime + '/projects/' + encodeCwd(p.guestCwd), mode: 'rw', create: true }];
  }

  /** 只允许客体返回规范化身份摘要。 */
  async loginProfile(id: string, placement: Pick<Placement, 'spawn'> = this.o.placement!()): Promise<Record<string, unknown> | null> {
    return guestProbe('claude', 'identity', (command, args) => placement.spawn(this.ref(id), command, args));
  }

  // 登录的交互、账号闸门和完成后刷新列表仍由账号服务处理。
  async login(id: string, o?: { signal?: AbortSignal; mode?: string }) {
    if (!isSafeId(id)) throw fault('ACCOUNT_NOT_FOUND', 'Claude 账号不存在');
    // 客体重登只能经账号门面的 txId 暂存，不能直接改正式仓库。
    if (this.o.accounts.guestAccount?.(id)) throw fault('UNSUPPORTED', '请在账号管理中重新登录虚拟机账号');
    if (this.o.accounts.dirFor(id) === undefined) throw fault('ACCOUNT_NOT_FOUND', 'Claude 账号不存在');
    if (o?.mode !== undefined) throw fault('UNSUPPORTED', 'Claude 不支持该登录方式');
    if (!this.o.placement) throw fault('UNSUPPORTED', '尚未接入 Claude 登录服务');
    const placement = this.o.placement();
    const ref = this.ref(id);
    if (this.loggingIn.has(id)) throw fault('CONFLICT', 'Claude 正在登录');
    this.loggingIn.add(id);
    try {
      const sandbox = placement.resolve(ref).mode === 'vm';
      const site = await this.site(id, sandbox ? 'sandbox' : 'host');
      if (site.env.ANTHROPIC_API_KEY || site.env.ANTHROPIC_AUTH_TOKEN) throw fault('UNSUPPORTED', 'API 账号请在来源处登录');
      const env: NodeJS.ProcessEnv = Object.fromEntries((site.unset ?? []).map(k => [k, undefined]));
      Object.assign(env, site.env);
      const cli = sandbox ? { command: '/cli/bin/claude', args: [] } : await resolveCli(this.o.platform ?? process.platform);
      return await placement.spawn(ref, cli.command, [...cli.args ?? [], 'auth', 'login', '--claudeai'],
        { signal: o?.signal, env });
    } finally {
      this.loggingIn.delete(id);
    }
  }
}
