import { guestRuntimeSite, guestSessionRoot } from '../../../accounts/guestSessions.js';
import type { GuestAccount } from '../../../vm/accountProtocol.js';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { ADAPTER_DECLARATIONS } from '../declarations.js';
import { ENGINE_LABELS, REQUIRED_CAPS, type AccountRef, type CapabilityId, type EngineAccountInfo, type QuotaWindow } from '@cosyee/shared';
import { fault, type AccountSite, type AdoptedSession, type DriverProcess, type EngineAdapter, type GuestInstall } from '../../contract.js';
import { accountReady } from '../../runtime/ready.js';
import { isTesting } from '../../runtime/diagnostic.js';
import { migrateHistory } from './migrate.js';
import type { Cli, Family } from './rpc.js';

export interface Account {
  id: string;
  label: string;
  home: string;
  guest?: GuestAccount;
  api?: boolean;
  state: EngineAccountInfo['state'];
  isDefault?: boolean;
  group?: string;
  groupLabel?: string;
  icon?: string;
  locked?: string;
  provider?: string;
  loginId?: string;
  kiroId?: string;
  loopback?: number[];
  /** 在虚拟机里登录的账号，登录信息在 home 里 */
  vm?: true;
}

export interface AcpAccountInfo extends EngineAccountInfo {
  kiroId?: string;
}

/** 由注册点注入旧账号索引的只读投影。不得调用会顺带直连刷新额度的 list()。 */
export interface AdapterOptions {
  machine: string;
  accounts(): Promise<Account[]>;
  watchAccounts?(cb: () => void): () => void;
  locate?(): Promise<Cli | undefined>;
  install(): Promise<GuestInstall>;
  legacy?(sessionId: string): Promise<AdoptedSession | null>;
  accountGeneration?(account: AccountRef): number | undefined;
  observeQuota?(account: AccountRef, window: QuotaWindow, generation?: number): void;
  /** 引擎支持但当前按会话无法保证可用的能力，原因直接给用户看 */
  disabledCapabilities?: Partial<Record<CapabilityId, string>>;
  /** 交互登录实现；只有注入时才声明并暴露 login 能力 */
  login?(accountId: string, o?: { signal?: AbortSignal; mode?: string }): Promise<DriverProcess>;
}

export function unsetIdentity() {
  const identity = /^(?:CLAUDECODE|CLAUDE_CODE_|COSYEE_|KIRO_|CODEBUDDY_|DSH_|PI_|ANTHROPIC_|OPENAI_|AZURE_OPENAI_|GEMINI_|GOOGLE_|LLAMA_|KIMI_|MOONSHOT_|ZAI_|XAI_|OPENROUTER_|DEEPSEEK_|MINIMAX_|COPILOT_|MISTRAL_|GROQ_|CEREBRAS_|FIREWORKS_|TOGETHER_|NVIDIA_|HUGGINGFACE_|OPENCODE_|AI_GATEWAY_|QWEN_|DASHSCOPE_|AWS_|GH_TOKEN|HF_TOKEN|GITHUB_TOKEN)|_API_KEY$/i;
  return Object.keys(process.env).filter(k => identity.test(k));
}

export function adapter(type: Family, o: AdapterOptions,
  makeSite: (account: Account, sandbox: boolean) => AccountSite,
  driver: (ctx: Parameters<EngineAdapter['createDriver']>[0], cli?: Cli) => ReturnType<EngineAdapter['createDriver']>,
  call?: (op: string, account: AccountRef) => Promise<unknown>): EngineAdapter & { sessionHome(id: string): Promise<string> } {
  const label = ENGINE_LABELS[type];
  const { optional, history } = ADAPTER_DECLARATIONS[type];
  const ref = (accountId: string) => ({ machine: o.machine, type, accountId });
  const login = o.login;
  const hasLogin = typeof login === 'function';
  const caps = [...REQUIRED_CAPS, ...optional];
  if (hasLogin && !caps.includes('login')) caps.push('login');
  const declaredCaps = caps.filter((id, i) => caps.indexOf(id) === i && (id !== 'login' || hasLogin));
  async function account(id: string, login = false) {
    const a = (await o.accounts()).find(a => a.id === id);
    if (!a) throw fault('ACCOUNT_NOT_FOUND', '找不到指定账号');
    // 登录命令要在账号自己的沙箱里运行，所以还没登录的虚拟机账号也能取到位置；测试链中允许停用账号
    if (a.state !== 'ready' && !(login && a.vm && a.state === 'auth-required') && !(a.state === 'disabled' && isTesting(type, id))) {
      throw accountReady({ type, accountId: id }, a) ?? fault('ACCOUNT_UNAVAILABLE', '指定账号不可用');
    }
    if (a.guest) {
      if (a.guest.accountId !== id) throw fault('ACCOUNT_UNAVAILABLE', '账号目录无效');
      return { ...a, home: guestSessionRoot(a.guest) };
    }
    if (!path.isAbsolute(a.home)) throw fault('ACCOUNT_UNAVAILABLE', '账号目录无效');
    if (type !== 'kirocli') await access(a.home).catch(() => { throw fault('ACCOUNT_UNAVAILABLE', '账号目录不可用'); });
    return a;
  }
  return {
    type, label, icon: type, history,
    // 能力声明与实现一致：没有注入 login 实现就不声明；注入后声明并暴露 login。
    capabilities: declaredCaps.map(id => {
      const disabledReason = o.disabledCapabilities?.[id];
      return disabledReason ? { id, version: 1, disabledReason } : { id, version: 1 };
    }),
    ...(hasLogin ? { login: (accountId: string, opts?: { signal?: AbortSignal; mode?: string }) => login!(accountId, opts) } : {}),
    async accounts(): Promise<AcpAccountInfo[]> {
      const fallbackIcon = type === 'kirocli' ? 'kiro' : type;
      const fallbackGroupLabel = type === 'dsh' ? 'DeepSeek' : label;
      return (await o.accounts()).map(a => {
        const kiroId = a.kiroId ?? (type === 'kirocli' ? a.id : undefined);
        return {
          ref: ref(a.id), label: a.label.replace(/\S+@\S+/g, label), state: a.state, group: a.group,
          groupLabel: a.groupLabel || fallbackGroupLabel, icon: a.icon || fallbackIcon,
          ...(a.locked ? { locked: a.locked } : {}),
          isDefault: !!a.isDefault, loginId: type === 'kirocli' ? a.loginId ?? 'kiro:' + a.id : a.loginId,
          ...(kiroId ? { kiroId } : {}),
        };
      });
    },
    async defaultAccount() {
      const list = (await o.accounts()).filter(a => a.state === 'ready');
      return (list.find(a => a.isDefault) ?? list[0])?.id ?? null;
    },
    watchAccounts: o.watchAccounts,
    // 历史操作只需要会话根；不得为此创建宿主执行位置。
    async sessionHome(id) { return (await account(id)).home; },
    async site(id, where) {
      const a = await account(id, where === 'sandbox');
      const site = a.guest ? await guestRuntimeSite(type, id, a.guest, !!a.api, where === 'sandbox') : makeSite(a, where === 'sandbox');
      if (a.guest && type === 'pi' && a.provider) site.env.COSYEE_PI_PROVIDER = a.provider;
      site.unset = [...new Set([...unsetIdentity(), ...site.unset ?? []])];
      if (where === 'sandbox' && a.loopback?.length) site.loopback = a.loopback;
      return site;
    },
    async guestInstall() { return o.install(); },
    async createDriver(ctx) { return driver(ctx, ctx.cli ?? await o.locate?.()); },
    async adopt(id) {
      const old = await o.legacy?.(id);
      if (!old) return null;
      await account(old.accountId);
      return old;
    },
    async migrate({ from, to, native }) {
      const src = await account(from);
      const dest = await account(to);
      if (from !== to) await migrateHistory(type, src.home, dest.home, native);
      return native;
    },
    async hostCall(op, payload, { accountId }) {
      const a = ref(accountId);
      if (op === 'accountGeneration') return o.accountGeneration?.(a) ?? null;
      if (op === 'observeQuota' && o.observeQuota) {
        const p = payload as { window?: QuotaWindow; generation?: unknown } & QuotaWindow;
        const window = p && typeof p === 'object' && 'window' in p && p.window ? p.window : p;
        const generation = p && typeof p === 'object' && typeof p.generation === 'number' && Number.isInteger(p.generation)
          ? p.generation : undefined;
        o.observeQuota(a, window, generation);
        return null;
      }
      if (call) return call(op, a);
      throw fault('UNSUPPORTED', '不支持该账号操作');
    },
  };
}

export function homeSite(a: Account, sandbox: boolean, name: string): AccountSite {
  const home = sandbox ? '/home/engine/' + name : a.home;
  return { home, env: {}, mounts: sandbox ? [{ host: a.home, guest: home, mode: 'rw', create: name === '.kiro' }] : [] };
}
