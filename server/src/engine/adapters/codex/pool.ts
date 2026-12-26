import { isLockedTool, type DelegateTuningPolicy, type EngineModel, type QuotaWindow } from '@cosyee/shared';
import { CODEX_VERSION_UNKNOWN, codexHandshakeVersion, codexVersionTooOldMessage, MIN_CODEX_VERSION, parseModelPage,
  versionLess } from '../../../delegate/codexProtocol.js';
import { fault, type DriverAccount, type DriverContext, type EngineProcessInfo } from '../../contract.js';
import { currentStartSignal, withoutStartAttempt } from '../../shared/startScope.js';
import { SHAPE_TOOL } from './common/resources.js';
import { cancelled, checkCancelled, childEnv, locate, Rpc, Slots, waitFor, type Cli, type Json, type Waiter } from './common/rpc.js';

export const CODEX_DELEGATE_DISABLED_FEATURES = [
  'computer_use', 'multi_agent', 'goals', 'sleep_tool', 'plugins', 'apps', 'tool_suggest',
  'image_generation', 'browser_use',
] as const;
const FEATURE_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;
/** 原生子代理与 hooks 由固定安全基线控制，不允许被 delegateTuning 放开或改写 */
const LOCKED_DISABLED_FEATURES = new Set(['multi_agent', 'hooks', 'multi_agent_v2']);
export const CODEX_LOCKED_DISABLED_FEATURES: readonly string[] = CODEX_DELEGATE_DISABLED_FEATURES.filter(
  f => LOCKED_DISABLED_FEATURES.has(f),
);

/** Codex 功能开关与原生工具的对应关系：任一对应工具为锁定工具时，delegateTuning.deny 不能关闭该开关 */
const CODEX_FEATURE_TOOLS = new Map<string, readonly string[]>([
  ['shell_tool', ['exec_command', 'write_stdin']],
  ['view_image', ['view_image']],
]);

function isLockedCodexFeature(feature: string): boolean {
  const tools = CODEX_FEATURE_TOOLS.get(feature);
  return !!tools?.some(t => isLockedTool(t, 'codex'));
}

export function codexDisabledFeatures(tuning?: DelegateTuningPolicy): string[] {
  const allow = new Set((tuning?.allow ?? []).filter(
    f => (CODEX_DELEGATE_DISABLED_FEATURES as readonly string[]).includes(f) && !LOCKED_DISABLED_FEATURES.has(f),
  ));
  const out: string[] = [];
  for (const f of [...CODEX_DELEGATE_DISABLED_FEATURES, ...(tuning?.deny ?? [])]) {
    if (!FEATURE_RE.test(f)) continue;
    if (f === 'hooks' || f === 'multi_agent_v2' || f.startsWith('multi_agent_v2.')) continue;
    if (isLockedCodexFeature(f)) continue;
    if (allow.has(f)) continue;
    if (!out.includes(f)) out.push(f);
  }
  return out;
}
export const textConfig = {
  'features.shell_tool': false, 'features.view_image': false, web_search: 'disabled',
  'features.multi_agent_v2.disable_native_tools': true,
};
/** mcp_tool 钩子从这一版起实测可用；更低或版本未知时不启用，工具结果保持原样 */
const HOOKS_MIN = '0.179.0';
// 引用不存在的字段会让整个钩子失败，只取这三项。
const shapeHook = 'hooks.PostToolUse=[{matcher=".*",hooks=[{type="mcp_tool",server="cosyee",tool="' + SHAPE_TOOL +
  '",timeout=5,input={name="${tool_name}",output="${tool_response}",id="${tool_use_id}"}}]}]';
const NATIVE_TOOLS_KEY = 'features.multi_agent_v2.disable_native_tools';
const NATIVE_TOOLS_MIN = '0.163.0';

/** 关闭原生子代理的启动配置，与委派侧 codexNativeSubagentArgs 逐项一致。低于 0.163.0 不认识最后一项，版本未知时也不传，握手确认后再补。 */
export function nativeSubagentConfig(version?: string | null): string[] {
  const config = ['features.multi_agent_v2=false', 'features.multi_agent_v2.max_concurrent_threads_per_session=1',
    'agents.enabled=false'];
  if (version && !versionLess(version, NATIVE_TOOLS_MIN)) config.push(NATIVE_TOOLS_KEY + '=true');
  return config;
}

export function limits(data: Json): QuotaWindow[] | null {
  const out: QuotaWindow[] = [];
  const groups = data.rateLimitsByLimitId ?? { codex: data.rateLimits };
  for (const [key, group] of Object.entries<Json>(groups)) {
    for (const k of ['primary', 'secondary']) {
      const w = group?.[k];
      if (!w) continue;
      out.push({ id: key + '.' + k, label: (group.limitName || key) + ' ' + (w.windowDurationMins ? w.windowDurationMins + ' min' : k),
        usedPercent: Number.isFinite(w.usedPercent) ? w.usedPercent : null,
        resetsAt: w.resetsAt ? w.resetsAt * 1000 : undefined });
    }
  }
  return out.length ? out : null;
}

export async function models(rpc: Rpc) {
  const list: EngineModel[] = [];
  const seen = new Set<string>();
  const seenModels = new Set<string>();
  let cursor: string | null = null;
  do {
    const raw = await rpc.call('model/list', { cursor, limit: 100 });
    const page = parseModelPage(raw);
    for (const m of page.data) {
      if (m.hidden || seenModels.has(m.model)) continue;
      seenModels.add(m.model);
      const modalities = raw.data.find((v: Json) => (v?.model ?? v?.id) === m.model)?.inputModalities;
      list.push({ id: m.model, label: m.displayName, efforts: m.supportedReasoningEfforts,
        defaultEffort: m.defaultReasoningEffort ?? undefined, isDefault: m.isDefault, images: modalities?.includes('image') });
    }
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (seen.size < 100);
  return list;
}

type Worker = {
  refs: number;
  /** 累计租出次数，用来判断某次租用之后进程是否又给了别人 */
  leases: number;
  controller: AbortController;
  waiters: Set<Waiter<Rpc>>;
  starting?: Promise<void>;
  opening?: Rpc;
  rpc?: Rpc;
  timer?: NodeJS.Timeout;
  retired?: boolean;
};
type Group = { account: string; purpose: 'text' | 'delegate' | 'probe'; direct: boolean; slots: Slots; workers: Worker[] };

export class CodexPool {
  private groups = new Map<string, Group>();
  private all = new Map<Rpc, string>();
  private generations = new Map<string, number>();
  private globalGen = 0;
  private incompatible: string | null = null;
  /** 启动时带了结果钩子的进程；钩子要由线程配置放行才会运行 */
  readonly hooked = new WeakSet<Rpc>();
  readonly rates = new Map<string, { at: number; windows: QuotaWindow[] }>();
  onInvalidate?: (accountId?: string) => void;
  constructor(
    private ctx: DriverContext,
    private cli?: Cli,
    private idleMs?: number,
    private directKey?: (purpose: 'text' | 'delegate' | 'probe') => boolean,
  ) {}

  generationOf(accountId: string): string {
    return `${this.globalGen}:${this.generations.get(accountId) ?? 0}`;
  }

  protocolIncompatible(): string | null {
    return this.incompatible;
  }

  clearIncompatible(): void {
    this.incompatible = null;
  }

  async open(account: DriverAccount, cwd: string, textOnly = false, hidden: string[] = [], signal?: AbortSignal,
    worker?: Worker, shaping = false, confirmed?: string,
    expectedDirect?: boolean, purpose?: 'text' | 'delegate' | 'probe', expectedGen?: string,
    tuning?: DelegateTuningPolicy): Promise<Rpc> {
    const gen = expectedGen ?? this.generationOf(account.accountId);
    const rawAccGen = typeof this.ctx.host?.call === 'function'
      ? await this.ctx.host.call('accountGeneration', {}).catch(() => null)
      : null;
    const accountGen = typeof rawAccGen === 'number' && Number.isInteger(rawAccGen) ? rawAccGen : undefined;
    const cli = await locate(this.ctx, 'codex', this.cli);
    checkCancelled(signal);
    const known = confirmed ?? cli.version;
    const tooOld = (v: string) => fault('ENGINE_UNAVAILABLE', codexVersionTooOldMessage(v));
    if (known && versionLess(known, MIN_CODEX_VERSION)) throw tooOld(known);
    const native = nativeSubagentConfig(known);
    const hooks = shaping && !!known && !versionLess(known, HOOKS_MIN);
    const features = codexDisabledFeatures(purpose === 'delegate' && !textOnly ? tuning : undefined);
    const config = ['cli_auth_credentials_store="file"', 'features.hooks=' + hooks,
      ...features.map(k => 'features.' + k + '=false'),
      ...native, 'skills.include_instructions=false',
      'skills.bundled.enabled=false', 'tools.experimental_request_user_input.enabled=false'];
    // 原生工具开关已按版本写入，不重复传；旧版的文本模式由握手后的版本检查拒绝。
    if (textOnly) {
      config.push(...Object.entries(textConfig).filter(([k]) => k !== NATIVE_TOOLS_KEY).map(([k, v]) => k + '=' + JSON.stringify(v)));
    }
    if (hooks) config.push(shapeHook);
    if (hidden.length) config.push('mcp_servers={ ' + hidden.map(n => JSON.stringify(n) + '={ enabled=false }').join(', ') + ' }');
    // 若 await locate 或版本/文本重试期间直连判定或账号代次已变，立刻标记退役，确保跨态进程绝不被复用。
    if (worker && ((expectedDirect !== undefined && (this.directKey?.(purpose!) ?? false) !== expectedDirect)
        || this.generationOf(account.accountId) !== gen)) {
      worker.retired = true;
    }
    const rpc = new Rpc(this.ctx, cli, [...config.flatMap(v => ['-c', v]), 'app-server', '--listen', 'stdio://'],
      cwd, { ...childEnv(account), CODEX_HOME: account.home }, false, owned => {
        if (worker) worker.opening = owned;
        this.all.set(owned, account.accountId);
        void owned.proc.exited.then(() => this.all.delete(owned),
          () => { /* 退出观察失败不是退出，继续保留给显式释放。 */ });
      });
    if (hooks) this.hooked.add(rpc);
    const isCurrent = () => !rpc.closed && !worker?.retired && this.generationOf(account.accountId) === gen;
    rpc.onGlobal = (method, p) => {
      if (!isCurrent() || method !== 'account/rateLimits/updated') return;
      const windows = limits(p);
      if (windows) this.rates.set(account.accountId, { at: Date.now(), windows });
      void this.ctx.host.call('observeRateLimits', accountGen !== undefined ? { raw: p, generation: accountGen } : p).catch(() => {});
    };
    if (!textOnly) {
      rpc.onProtocolError = detail => {
        if (!isCurrent()) return;
        const msg = `Codex CLI 与委派所需的协议不兼容（${detail}），请升级 Codex CLI`;
        if (this.incompatible !== msg) {
          this.incompatible = msg;
          void this.ctx.host.call('protocolIncompatible', { reason: msg }).catch(() => {});
        }
        return msg;
      };
    }
    let shaken = false;
    try {
      const res = await rpc.call('initialize', {
        clientInfo: { name: 'cosyee', version: '1' }, capabilities: { experimentalApi: textOnly, requestAttestation: false },
      }, undefined, undefined, signal);
      shaken = true;
      checkCancelled(signal);
      const version = codexHandshakeVersion(res?.userAgent) ?? known;
      if (!version) throw fault('ENGINE_UNAVAILABLE', CODEX_VERSION_UNKNOWN);
      if (versionLess(version, MIN_CODEX_VERSION)) throw tooOld(version);
      if (nativeSubagentConfig(version).length !== native.length) {
        // 只在握手成功并确认了版本时重开一次；启动和握手报错都不重试。
        if (confirmed) throw fault('ENGINE_UNAVAILABLE', CODEX_VERSION_UNKNOWN);
        await rpc.stop();
        checkCancelled(signal);
        return await this.open(account, cwd, textOnly, hidden, signal, worker, shaping, version, expectedDirect, purpose, gen, tuning);
      }
      rpc.notify('initialized', {});
      if (textOnly) {
        if (versionLess(version, '0.175.0')) throw fault('UNSUPPORTED', '当前 Codex 不支持安全文本模式');
        const { config } = await rpc.call('config/read', { cwd }, undefined, undefined, signal);
        checkCancelled(signal);
        if (!config || typeof config !== 'object') throw fault('UNSUPPORTED', '无法核实文本模式配置');
        const inherited = Object.entries<Json>(config.mcp_servers ?? {}).filter(([, v]) => v?.enabled !== false).map(([k]) => k);
        if (inherited.length) {
          if (hidden.length) throw fault('UNSUPPORTED', '无法关闭文本模式的 MCP 服务');
          await rpc.stop();
          return await this.open(account, cwd, true, inherited, signal, worker, false, version, expectedDirect, purpose, gen);
        }
      }
      return rpc;
    } catch (e) {
      const died = !known && !shaken && !signal?.aborted && rpc.closed;
      await rpc.cleanup('启动撤回');
      // 0.144.x 及更早不认识共用参数，会在握手前退出；若 stderr 已识别出协议不兼容则原样抛该提示，否则带未知版本提示。
      if (died && !(e instanceof Error && e.message.startsWith('Codex CLI 与委派所需的协议不兼容'))) {
        throw fault('ENGINE_UNAVAILABLE', CODEX_VERSION_UNKNOWN + '（' + (e instanceof Error ? e.message : String(e)) + '）');
      }
      throw e;
    }
  }

  private prune(key: string, group: Group) {
    if (!group.workers.length && group.slots.empty && this.groups.get(key) === group) this.groups.delete(key);
  }

  private remove(key: string, group: Group, worker: Worker) {
    clearTimeout(worker.timer);
    group.workers = group.workers.filter(w => w !== worker);
    this.prune(key, group);
  }

  private create(key: string, group: Group, account: DriverAccount, cwd: string, purpose: string, gen: string,
    tuning?: DelegateTuningPolicy) {
    const worker: Worker = { refs: 0, leases: 0, controller: new AbortController(), waiters: new Set() };
    group.workers.push(worker);
    // 进程、握手和退出回调都归池。首租户可能早于其他等待者离开。
    worker.starting = withoutStartAttempt(async () => {
      const { signal } = worker.controller;
      try {
        const rpc = await this.open(account, cwd, purpose === 'text', [], signal, worker, purpose === 'delegate',
          undefined, group.direct, group.purpose, gen, purpose === 'delegate' ? tuning : undefined);
        if (signal.aborted) return await rpc.cleanup('启动撤回');
        worker.rpc = rpc;
        const retire = () => {
          worker.retired = true;
          if (!worker.refs) this.remove(key, group, worker);
        };
        void rpc.proc.exited.then(retire, retire);
        // 已取消的 thread/start 可能仍成功。不要保留原会话或注销已被再次续接的线程。
        rpc.onLateResult = ({ thread }) => {
          if (!thread?.id || rpc.listeners.has(thread.id)) return;
          void rpc.call('thread/unsubscribe', { threadId: thread.id }, 5000).catch(() => {
            retire();
            if (!worker.refs) void rpc.cleanup('迟到线程注销');
          });
        };
        for (const waiter of worker.waiters) waiter.resolve(rpc);
      } catch (e) {
        this.remove(key, group, worker);
        for (const waiter of worker.waiters) waiter.reject(e);
      }
    });
    return worker;
  }

  async acquire(account: DriverAccount, cwd: string, purpose: 'chat' | 'text' | 'delegate' | 'probe',
    signal = currentStartSignal(), tuning?: DelegateTuningPolicy) {
    checkCancelled(signal);
    if (purpose === 'chat') {
      const rpc = await this.open(account, cwd, false, [], signal, undefined, true);
      if (signal?.aborted) { await rpc.stop(); throw cancelled(signal); }
      let released = false;
      const processInfo = (): EngineProcessInfo | null => {
        const pid = rpc.proc.pid;
        if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
        return released ? { pid, activeSessions: 0, exclusive: false } : { pid, activeSessions: 1, exclusive: true };
      };
      return {
        rpc,
        processInfo,
        retire: () => {},
        release: async () => {
          released = true;
          await rpc.stop();
        },
      };
    }
    let direct!: boolean;
    let gen!: string;
    let key!: string;
    let group!: Group;
    let give!: () => void;
    const effTuning = purpose === 'delegate' ? tuning : undefined;
    const featureKey = purpose === 'delegate' ? codexDisabledFeatures(effTuning).join(',') : '';
    for (;;) {
      direct = this.directKey?.(purpose) ?? false;
      gen = this.generationOf(account.accountId);
      key = JSON.stringify([account.accountId, gen, account.home, cwd, purpose, direct, featureKey]);
      group = this.groups.get(key) ?? { account: account.accountId, purpose, direct, slots: new Slots(12), workers: [] as Worker[] };
      this.groups.set(key, group);
      try { give = await group.slots.take(signal); }
      catch (e) { this.prune(key, group); throw e; }
      if (signal?.aborted || this.groups.get(key) !== group) {
        give();
        this.prune(key, group);
        throw cancelled(signal);
      }
      // 等待槽位期间若直连判定或账号代次已变，释放槽位按最新判定重新分组，避免跨态复用或建错组。
      if ((this.directKey?.(purpose) ?? false) !== direct || this.generationOf(account.accountId) !== gen) {
        give();
        this.prune(key, group);
        continue;
      }
      break;
    }
    const worker = group.workers.find(w => !w.retired && !w.rpc?.closed && w.refs < 4)
      ?? this.create(key, group, account, cwd, purpose, gen, effTuning);
    clearTimeout(worker.timer);
    const alone = !worker.refs++;
    const lease = ++worker.leases;
    const sole = () => alone && worker.leases === lease;
    let released = false;
    const giveBack = async (force: boolean) => {
      released = true;
      const rpc = worker.rpc;
      if (force || rpc?.closed) worker.retired = true;
      give();
      if (--worker.refs) return;
      if (!rpc) {
        this.remove(key, group, worker);
        worker.controller.abort();
      } else if (worker.retired || this.groups.get(key) !== group) {
        this.remove(key, group, worker);
        await rpc.stop();
      } else {
        worker.timer = withoutStartAttempt(() => setTimeout(() => {
          this.remove(key, group, worker);
          void rpc.cleanup('空闲回收');
        }, this.idleMs ?? (group.workers.length > 1 ? 120000 : 600000)));
        worker.timer.unref();
      }
    };
    let returning: Promise<void> | undefined;
    const release = (force = false) => returning ??= giveBack(force);
    const rpc = worker.rpc ?? await waitFor(worker.waiters, signal, () => { void release(); });
    if (signal?.aborted || rpc.closed || this.groups.get(key) !== group) {
      await release();
      throw signal?.aborted ? cancelled(signal) : fault('ENGINE_UNAVAILABLE', this.all.has(rpc) ? '进程不可用' : '进程已退出');
    }
    const processInfo = (): EngineProcessInfo | null => {
      const pid = rpc.proc.pid;
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
      // 已归还租约绝不可误判为独占（否则后续复用同一常驻 worker 时会归属错误）。
      const activeSessions = Math.max(worker.refs, rpc.listeners.size);
      return {
        pid,
        activeSessions,
        exclusive: !released && worker.refs === 1 && rpc.listeners.size <= 1,
        sole,
      };
    };
    const retire = () => { worker.retired = true; };
    return { rpc, processInfo, retire, release };
  }

  /** 仅标记退役：空闲进程立即退出，在途进程跑完归还后退出且不再复用；不触碰 chat 独占进程。 */
  retire(purposes?: readonly ('text' | 'delegate' | 'probe')[], opts?: { direct?: boolean; accountId?: string }) {
    if (!purposes && opts?.direct === undefined) {
      if (opts?.accountId !== undefined) {
        this.generations.set(opts.accountId, (this.generations.get(opts.accountId) ?? 0) + 1);
        this.rates.delete(opts.accountId);
        this.onInvalidate?.(opts.accountId);
      } else {
        this.globalGen++;
        this.rates.clear();
        this.onInvalidate?.();
      }
    }
    const allowed = purposes ? new Set(purposes) : undefined;
    for (const [key, group] of this.groups) {
      if (allowed && !allowed.has(group.purpose)) continue;
      if (opts?.direct !== undefined && group.direct !== opts.direct) continue;
      if (opts?.accountId !== undefined && group.account !== opts.accountId) continue;
      for (const worker of [...group.workers]) {
        worker.retired = true;
        if (worker.refs) continue;
        this.remove(key, group, worker);
        if (worker.rpc) void worker.rpc.cleanup('配置退役');
        else worker.controller.abort();
      }
    }
  }

  /** 池里的常驻进程（含启动中、空闲待回收），不含 chat 独占进程 */
  residents(accountId?: string) {
    let count = 0;
    for (const g of this.groups.values()) {
      if (accountId !== undefined && g.account !== accountId) continue;
      count += g.workers.filter(w => !w.rpc?.closed).length;
    }
    return count;
  }

  async release(accountId?: string) {
    const stops: Promise<unknown>[] = [];
    for (const [key, g] of this.groups) {
      if (accountId !== undefined && g.account !== accountId) continue;
      this.groups.delete(key);
      g.slots.cancel();
      for (const w of g.workers) {
        clearTimeout(w.timer);
        if (!w.rpc) {
          w.controller.abort();
          for (const waiter of w.waiters) waiter.reject(cancelled());
          // spawn 本身也可重入 release。此时 all 尚未登记，需等待该次握手的停止结果。
          stops.push(w.starting!.then(() => w.opening?.stop()));
        }
      }
    }
    for (const [rpc, id] of this.all) if (accountId === undefined || id === accountId) stops.push(rpc.stop());
    if (accountId !== undefined) this.rates.delete(accountId);
    else this.rates.clear();
    const results = await Promise.allSettled(stops);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
