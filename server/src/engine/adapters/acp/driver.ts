import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { preferContextWindow, resolveContextWindow, type ContextWindowInput, type ContextWindowResult, type ContextWindowSource, type EngineBackgroundTask, type EngineContextUsage, type EngineModel, type EngineUsage } from '@cosyee/shared';
import { fault, type DriverCompactOptions, type DriverContext, type DriverInventory, type DriverPatch, type DriverStart } from '../../contract.js';
import type { SessionSpec } from '../../spec.js';
import { shorten } from '../../shared/toolOutput.js';
import { resultHook } from '../codebuddy/hook.js';
import { identityEnv } from '../codex/common/resources.js';
import { backgroundOutput, codeBuddyArgs, CodeBuddyUsage, SYSTEM_PROMPT_ARG_LIMIT } from '../codebuddy/protocol.js';
import { CodeBuddyLog } from '../codebuddy/usage.js';
import { checkNode, patchArgs } from '../dsh/profile.js';
import { DshUsage } from '../dsh/usage.js';
import { installHooks, originalInput, register, unregister } from '../kirocli/hooks.js';
import { AGENT, kiroContext, kiroCredits, kiroMeta, remember } from '../kirocli/protocol.js';
import { KiroWindows } from '../kirocli/window.js';
import { safeName } from './migrate.js';
import { acpServers, systemText, textContent } from './resources.js';
import { cliError, spawnRpc, type Cli, type Family, type Json } from './rpc.js';
import { ACP_PROMPT_MS, createDriver, environment, nearest, number, Session, type Emit, type Turn } from './session.js';

type Acp = Exclude<Family, 'pi'>;
interface CompactReceipt { marker: boolean; wake?(): void }
const STOP_MS = 10_000;
const CAPABILITIES: Partial<Record<Acp, Json>> = {
  codebuddy: { 'codebuddy.ai': { terminalOutput: true, terminalOutputChunk: true } },
  kirocli: { kiro: { hooks: { enabled: true, v2: true } } },
};
const options = (r: Json, id: string): Json | undefined => r.configOptions?.find((x: Json) => x.id === id || x.category === id);

function parseModels(type: Acp, r: Json): EngineModel[] {
  if (type === 'codebuddy') return (r.models?.availableModels ?? []).filter((m: Json) => m.modelId).map((m: Json) => {
    const efforts = (m._meta?.effortOptions ?? []).map((x: Json) => x.value).filter(Boolean);
    return { id: m.modelId, label: m.name || m.modelId, efforts: efforts.length > 1 ? efforts : [],
      isDefault: r.models.currentModelId === m.modelId, contextWindow: number(m._meta?.maxInputTokens), note: m.description };
  });
  const model = options(r, 'model');
  const effort = options(r, 'reasoning_effort') ?? options(r, 'thought_level');
  const efforts = type === 'kirocli' ? [] : effort?.options?.map((x: Json) => x.value === 'off' ? 'none' : x.value) ?? [];
  const values: Json[] = model?.options?.flatMap((m: Json) => m.options ?? [m]) ?? [];
  if (type === 'kirocli' && values.length === 1 && !values[0].description && !values[0]._meta?.kiro) return [];
  return values.filter(m => m.value).map(m => ({
    id: m.value, label: m.name || m.value, isDefault: m.value === model?.currentValue, efforts,
    defaultEffort: type === 'kirocli' ? undefined : effort?.currentValue === 'off' ? 'none' : effort?.currentValue, note: m._meta?.kiro?.rateMultiplier != null ? '×' + m._meta.kiro.rateMultiplier : undefined,
  }));
}

function permission(params: Json, reject = false) {
  const list: Json[] = params.options ?? [];
  if (reject) {
    const pick = list.find(o => o.kind === 'reject_once') ?? list.find(o => /^reject/.test(o.kind));
    return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
  }
  const pick = list.find(o => o.kind === 'allow_once') ?? list.find(o => /^allow/.test(o.kind)) ??
    list.find(o => !/reject|deny|cancel|拒绝|取消/i.test([o.kind, o.name, o.optionId].join(' ')));
  return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
}

export class AcpSession extends Session {
  private readonly sessionSpec: SessionSpec;
  private sid = '';
  private cancelUntil = 0;
  private settling?: AbortController;
  private retrying = false;
  private compactReceipt?: CompactReceipt;
  private compactBlocked = false;
  private code?: CodeBuddyUsage;
  private log?: CodeBuddyLog;
  private dsh?: DshUsage;
  private windows?: KiroWindows;
  private compactAt?: number;
  /** 用量编号和 CodeBuddy 请求号 → 首次出现时的回合，迟到的用量仍记给原回合 */
  private origins = new Map<string, Pick<EngineUsage, 'turnId' | 'scope'>>();
  /** 引擎自己发起、当前正在显示的回合 */
  private own?: { turn: Turn; key: string };
  /** 前一回合还没结束时到来的引擎回合 */
  private queued?: string;
  /** 模型已经答完、只差读用量的回合可以立即结束 */
  private ending?: () => void;
  /** dsh：下一条回合开始属于刚发出的消息，不是引擎自己发起的 */
  private expecting = false;
  private answeredAt = 0;
  private early: Json[] = [];
  private tasks = new Map<string, EngineBackgroundTask>();
  private endedTasks = new Set<string>();
  private commands = new Map<string, Json>();
  /** Kiro 被钩子改写过的调用 → 原参数 */
  private inputs = new Map<string, Json>();
  /** CodeBuddy 的终端编号 → 任务编号，已结束的为空 */
  private terminals = new Map<string, string>();
  private stopping = new Map<string, (stopped: boolean) => void>();
  private delivered = false;
  private prefix = '';
  private temporary?: string;
  private closingRpc?: Promise<void>;
  private cancelCompact?: () => void;
  /** 进程创建时从宿主捕获的账号代次（收到迟到额度帧时不再重读当前值） */
  private accountGeneration?: number;

  constructor(readonly type: Acp, ctx: DriverContext, cli: Cli, s: DriverStart, emit: Emit, dir: string) {
    super(ctx, cli, s, emit, dir, type);
    this.sessionSpec = s.spec;
  }

  async boot(compact?: EngineContextUsage) {
    const s = this.spec;
    const env = environment(s.account);
    Object.assign(env, identityEnv(this.sessionSpec));
    const extra: Json = {};
    const text = this.type === 'kirocli' ? '' : systemText(s);
    let args: string[];
    const shaping = !!this.ctx.host.toolResult && this.bridge.permitted('tool_result_search');
    const plugin = this.type === 'dsh' && !s.resources.tools.only;
    if (shaping || plugin) {
      await this.bridge.listen();
      this.bridge.shape = (params, signal) => this.shape(params, signal, shaping);
    }
    const tuning = this.sessionSpec.launch.tuning ? s.resources.tuning : undefined;
    if (this.type === 'codebuddy') {
      args = await codeBuddyArgs(this.dir, s.resources.tools, text, shaping ? await resultHook(this.dir, this.bridge.pipe) : undefined, tuning);
      const g = await this.ctx.host.call('accountGeneration', {}, { sessionId: s.sessionId }).catch(() => null);
      this.accountGeneration = typeof g === 'number' && Number.isInteger(g) ? g : undefined;
    } else if (this.type === 'dsh') {
      await mkdir(path.join(s.account.home, 'agents'), { recursive: true, mode: 0o700 });
      args = await patchArgs(s.account.home, this.dir, s.resources.tools, text, compact,
        plugin ? { pipe: this.bridge.pipe, shaping } : undefined, tuning);
      if (compact) this.temporary = args.at(-1);
    } else {
      await mkdir(s.account.home, { recursive: true, mode: 0o700 });
      const own = s.account.auth === 'cli';
      args = ['acp', '--agent-engine', 'v3', '--auth-method', own ? 'cli' : 'client'];
      extra._meta = await kiroMeta(s);
      env.KIRO_FEATURE_UNIVERSAL_BACKGROUND_TOOL_ENABLED = 'true';
      if (shaping) await installHooks(s.account.home);
      this.windows ??= await KiroWindows.open(s.account.home);
      const key = own ? null : await this.ctx.host.call('kiro.apiKey', {});
      if (typeof key === 'string' && key) env.KIRO_API_KEY = key;
    }
    const list = await this.bridge.mcp(this.dir);
    if (this.closed) throw fault('SESSION_CLOSED', '会话已关闭');
    this.closingRpc = undefined;
    const rpc = this.rpc = spawnRpc(this.ctx, this.cli, args, s.cwd, env);
    rpc.reverse = async (method, params) => {
      if (method === 'session/request_permission') return permission(params, this.sessionSpec.persistence === 'ephemeral' || Boolean(this.sessionSpec.launch.textOnly));
      if (this.type === 'kirocli' && s.account.auth !== 'cli' && method === '_kiro/auth/getAccessToken')
        return this.ctx.host.call('kiro.accessToken', {});
    };
    const init = await rpc.request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'cosyee', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false,
        ...(CAPABILITIES[this.type] && { _meta: CAPABILITIES[this.type] }) },
    });
    const mcpServers = acpServers(list, init.agentCapabilities?.mcpCapabilities ?? {});
    const id = this.native?.id;
    const method = !id ? 'session/new' : this.type === 'dsh' ? 'session/resume' : 'session/load';
    const response = await rpc.request(method, { cwd: s.cwd, mcpServers, ...extra, ...(id && { sessionId: safeName(id) }) }, 60_000);
    if (id && response.sessionId && response.sessionId !== id) throw fault('CONFLICT', 'CLI 恢复了其他会话');
    this.sid = safeName(id ?? response.sessionId ?? '');
    if (this.type === 'kirocli' && shaping) await register(s.account.home, this.sid, { pipe: this.bridge.pipe, dir: this.dir });
    this.native = { kind: 'acp', id: this.sid };
    this.models = parseModels(this.type, response);
    const current = response.models?.currentModelId ?? options(response, 'model')?.currentValue;
    const want = this.model || current;
    this.model = current ?? '';
    const level = options(response, 'reasoning_effort')?.currentValue ?? options(response, 'thought_level')?.currentValue;
    if (this.type !== 'kirocli' && this.effort === undefined && level) this.effort = level === 'off' ? 'none' : level;
    if (this.type === 'kirocli') {
      if (id || options(response, 'mode')?.currentValue && options(response, 'mode')?.currentValue !== AGENT) {
        await this.set('mode', AGENT);
        this.model = 'auto';
      }
    } else {
      if (this.type === 'codebuddy') await rpc.request('session/set_mode', { sessionId: this.sid, modeId: 'fullAccess' });
      const fallback = this.type === 'codebuddy' && text.length > SYSTEM_PROMPT_ARG_LIMIT;
      this.prefix = fallback ? '<system-instructions>\n' + text + '\n</system-instructions>\n\n' : '';
      if (fallback && !compact) this.emit({ kind: 'notice', data: { level: 'warn', code: 'PROMPT_PREFIX',
        message: '该 CLI 通过消息前缀接收追加指令，进程重建和续接时会重新发送。' } });
    }
    if (id && !want && this.type === 'codebuddy') throw fault('MODEL_UNAVAILABLE', '无法确认续接模型');
    await this.apply({ model: want, effort: this.effort });
    if (this.type === 'kirocli') {
      await this.set('contentCollection', 'disabled');
      if (this.sessionSpec.persistence !== 'ephemeral') await remember(s, this.sid);
    }
    this.compactBlocked = false;
    // load 产生的旧消息和旧用量不混入当前回合。cosyee/turn/* 由引擎宿主/假 CLI 模拟自发回合（后台任务后续轮）。
    rpc.event = m => {
      if (m.method === 'session/update') {
        if (m.params?.sessionId === this.sid && m.params.update) this.update(m.params.update);
      } else if (m.method === 'cosyee/turn/start') {
        if (m.params?.sessionId === this.sid && !this.turn) this.engineStart('cosyee');
      } else if (m.method === 'cosyee/turn/end') {
        if (m.params?.sessionId === this.sid && this.own?.key === 'cosyee' && this.own.turn === this.turn) this.finish('end_turn');
      } else if (m.method === '_kiro/job/update' && m.params?.sessionId === this.sid) this.kiroJob(m.params);
    };
    rpc.onExit = e => { if (!this.closingRpc) this.crash(e.error); };
  }

  private async set(configId: string, value: string) {
    const r = await this.rpc.request('session/set_config_option', { sessionId: this.sid, configId, value });
    const actual = options(r, configId)?.currentValue;
    if (actual !== undefined && actual !== value) throw fault('UNSUPPORTED', 'CLI 没有采用请求的配置');
    const models = parseModels(this.type, r);
    if (models.length) this.models = models;
  }

  async apply(patch: DriverPatch) {
    if (patch.model) {
      let model = patch.model;
      if (this.type === 'dsh' && !this.models.some(m => m.id === model)) {
        const group = (id: string) => {
          try { return JSON.parse(id)?.[0]; } catch { return undefined; }
        };
        const matches = this.models.filter(m => {
          try { return JSON.parse(m.id)?.[1] === model; } catch { return false; }
        });
        const match = matches.find(m => group(m.id) === group(this.model)) ??
          matches.find(m => group(m.id) === 'deepseek-account') ?? matches[0];
        model = match?.id ?? model;
      }
      if (this.type === 'codebuddy') {
        // load 后即使相同也要设，否则历史回放会吞掉本轮 usage_update。
        await this.rpc.request('session/set_model', { sessionId: this.sid, modelId: model });
      } else await this.set('model', model);
      const changed = model !== this.model;
      this.model = model;
      if (changed) {
        this.lastWindow = null;
        this.compactAt = undefined;
        if (this.started || this.usage) {
          // 切换模型后不再残留旧模型的窗口、百分比与压缩线；新窗口未报前按新模型目录或推断给，无则未知。
          const win = this.windows
            ? this.resolveWindow({ measured: this.windows.get(this.model) })
            : this.resolveWindow({ catalog: this.modelWindow(), model: this.model });
          this.contextUsage(this.usage?.usedTokens ?? null, win.tokens, this.usage?.estimated ?? false, undefined, win.source);
        }
      }
    }
    if (patch.effort !== undefined) {
      const m = this.models.find(m => m.id === this.model);
      if (this.type === 'kirocli' || !m?.efforts.length) {
        if (patch.effort) throw fault('UNSUPPORTED', '当前模型不支持思考强度');
      } else {
        const level = patch.effort ? nearest(m.efforts, patch.effort) : m.defaultEffort ?? m.efforts[0];
        await this.set(this.type === 'dsh' ? 'reasoning_effort' : 'thought_level', level === 'none' && this.type === 'dsh' ? 'off' : level);
        this.effort = level;
      }
    }
    this.emit({ kind: 'settings', data: { model: this.model, effort: this.effort } });
  }

  async inventory(): Promise<DriverInventory> { return this.bridge.inventory(); }

  private update(u: Json) {
    const kind = u.sessionUpdate;
    const meta = u._meta?.kiro;
    if (kind === 'config_option_update') {
      const models = parseModels(this.type, u);
      if (models.length) this.models = models;
    }
    if (this.type === 'kirocli' && u.rawInput) {
      const input = this.inputs.get(u.toolCallId) ?? originalInput(this.dir, u.toolCallId, u.rawInput);
      if (input) {
        this.inputs.set(u.toolCallId, input);
        u = { ...u, rawInput: input };
      }
    }
    this.background(u, meta);
    if (this.type === 'codebuddy') {
      const start = u._meta?.['codebuddy.ai/unsolicitedTurn'];
      if (start) this.engineStart(String(start.requestId));
      if (kind === 'session_end') this.engineEnd(String(u._meta?.['codebuddy.ai/requestId']));
    }
    if (this.type === 'kirocli') {
      // 自发回合的开始帧不带用户消息标记；等模型出字才有 agentInitiated，回复慢时会很晚。
      const started = meta?.agentInitiated || meta?.kind === 'turn_start' && !meta.userMessageTag;
      if (started && meta.turnId && this.own?.key !== meta.turnId) this.engineStart(meta.turnId);
      if (meta?.kind === 'turn_end' && meta.turnId) this.engineEnd(meta.turnId);
    }
    // 插件的回合通知走管道，可能比同一回合的输出晚到，先留着等它。
    if (this.type === 'dsh' && !this.turn && !this.compacting && this.bridge.shape &&
      ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'usage_update'].includes(kind)) {
      this.early.push(u);
      if (this.early.length > 200) this.early.shift();
      return;
    }
    // 只有本次命令发出后才接收压缩证据，尤其不能用 dsh 旧进程关闭时送来的标记或用量。
    if (!this.turn && !this.compactReceipt) return;
    this.activity();
    const request = this.type === 'codebuddy' ? u._meta?.['codebuddy.ai/requestId'] : undefined;
    if (request && this.origin(request).turnId !== this.turn?.turnId) {
      // 上一请求迟到的用量：记给原回合，不改本回合的占用，也不混进本回合的积分。
      if (kind === 'usage_update') {
        const late = this.codeUsage().push(u);
        if (late) this.point(late.id, late.usage, request);
        return;
      }
    }
    // 接口上的占用都是 CLI 本地估算，CodeBuddy 在回合结束时换成会话记录里的真实值。
    if (kind === 'usage_update' && number(u.used)) {
      const win = this.resolveWindow({ measured: number(u.size), catalog: this.modelWindow(), model: this.model });
      this.contextUsage(u.used, win.tokens, true, undefined, win.source);
    }
    if (meta?.kind === 'context_usage') {
      const v = kiroContext(meta, this.windows?.get(this.model));
      if (v) {
        if (v.measured && v.window) this.windows?.learn(this.model, v.window);
        this.compactAt = v.compactAt;
        // Kiro 接口只给百分比，usedTokens 始终按窗口反推估算，因此保持 estimated=true。
        const win = this.resolveWindow({ measured: v.window });
        this.contextUsage(v.used, win.tokens, true, v.percent, win.source);
      }
    }
    const point = meta?.kind === 'turn_completion' ? kiroCredits(this.sid, meta) : kind === 'usage_update' ? this.code?.push(u) : undefined;
    if (point) this.point(point.id, point.usage);
    const id = this.dsh?.live(u);
    if (id) this.point(id, { input: u.used, estimated: true, final: false });
    const compacted = this.type === 'kirocli' && kind === 'session_info_update' && meta?.kind === 'summarization_completed' ||
      this.type === 'codebuddy' && kind === 'agent_message_chunk' && u._meta?.['codebuddy.ai/isCompactInternal'] === true &&
        [undefined, 'user-command'].includes(u._meta.compactType ?? u._meta['codebuddy.ai/compactType'] ?? u.compactType) ||
      this.type === 'dsh' && /compact/i.test(kind) && !/start|begin|fail|error|pending|running/i.test(kind + u.status);
    let reported: number | null = null;
    if (compacted && this.type === 'dsh') {
      const after = reported = number(u.after ?? u.tokensAfter ?? u.usedAfter ?? u.used);
      if (after !== null) {
        const win = this.resolveWindow({ catalog: this.modelWindow(), model: this.model });
        this.contextUsage(after, win.tokens, true, undefined, win.source);
      }
    }
    if (this.compactReceipt) {
      if (compacted) {
        this.compactReceipt.marker = true;
        this.compactReceipt.wake?.();
      }
      return;
    }
    if (compacted) {
      this.emit({ kind: 'compaction', data: { phase: 'done', trigger: 'auto', afterTokens: reported } });
      return;
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      this.delivered = true;
      const messageId = u.messageId ?? u._meta?.['codebuddy.ai/messageId'];
      this.delta(u.content?.text, kind === 'agent_thought_chunk', typeof messageId === 'string' ? messageId : undefined);
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.delivered = true;
      const name = u._meta?.['codebuddy.ai/toolName'] || u._meta?.toolName || u.toolName || u.title || u.kind || 'tool';
      // CodeBuddy 先发一帧空参数，工具只在第一次登记时取参数，等参数到齐再登记。
      const pending = this.type === 'codebuddy' && u.status === 'in_progress' && !u._meta?.['codebuddy.ai/toolArgumentsComplete'] &&
        u.rawInput && !Object.keys(u.rawInput).length;
      if (pending) return;
      this.tool(u.toolCallId, name, u.rawInput);
      if (kind === 'tool_call_update' && u.status === 'in_progress' && u.content) {
        this.frame({ type: 'tool_progress', tool_use_id: u.toolCallId, tool_name: name, partial_result: u.content });
      }
      if (u.status === 'completed' || u.status === 'failed') {
        const output = u.content?.map((x: Json) => x.content?.text ?? x.text ?? x).filter(Boolean);
        this.result(u.toolCallId, u.rawOutput ?? output ?? '', u.status === 'failed');
      }
    }
  }

  private async prepareUsage(turnId: string) {
    if (this.type === 'codebuddy') this.code = this.codeUsage();
    if (this.type === 'dsh') {
      // 新消息从会话记录末尾读起，不会再读到以前的消息。
      this.origins.clear();
      this.dsh = new DshUsage(this.spec.account.home, this.sid, turnId);
      await this.dsh.begin();
    }
    if (this.type === 'codebuddy') await this.codeLog().begin();
  }

  private origin(...keys: (string | undefined)[]) {
    const known = keys.filter(key => key !== undefined);
    const origin = known.map(key => this.origins.get(key)).find(Boolean) ??
      { turnId: this.turn?.turnId, scope: this.compacting ? 'compaction' as const : 'main' as const };
    for (const key of known) if (!this.origins.has(key)) this.origins.set(key, origin);
    for (const key of this.origins.keys()) {
      if (this.origins.size <= 1000) break;
      this.origins.delete(key);
    }
    return origin;
  }

  protected override point(id: string, values: Partial<EngineUsage>, request?: string) {
    super.point(id, { ...values, ...this.origin(id, request) });
  }

  private codeLog() {
    const { home, env } = this.spec.account;
    return this.log ??= new CodeBuddyLog(env.CODEBUDDY_CONFIG_DIR ?? path.join(home, '.codebuddy'), this.sid);
  }

  private codeUsage() {
    const generation = this.accountGeneration;
    return new CodeBuddyUsage(this.sid, window => {
      void this.ctx.host.call('observeQuota', { window, generation }, { sessionId: this.spec.sessionId }).catch(() => {});
    });
  }

  private modelWindow() { return this.models.find(m => m.id === this.model)?.contextWindow ?? null; }

  private lastWindow: ContextWindowResult | null = null;
  private resolveWindow(input: ContextWindowInput): ContextWindowResult {
    this.lastWindow = preferContextWindow(this.lastWindow, resolveContextWindow(input));
    return this.lastWindow;
  }

  protected override contextUsage(used: number | null, window: number | null, estimated = false, percent?: number, windowSource?: ContextWindowSource) {
    this.usage = { usedTokens: used, windowTokens: window, estimated, asOf: Date.now(),
      percent: percent ?? (window && used != null ? used * 100 / window : null),
      ...(this.compactAt !== undefined && { compactAt: this.compactAt }),
      ...(windowSource && windowSource !== 'unknown' && { windowSource }) };
    this.emit({ kind: 'context', data: this.usage });
  }

  /** CLI 里的钩子和插件经会话私有管道发来的内容。返回 null 表示保留原结果。 */
  private async shape(params: Json, signal: AbortSignal, shaping: boolean) {
    if (params.kind === 'dsh') {
      this.dshReport(params);
      return null;
    }
    const { toolName, toolUseId, text, exitCode, isError, storedPath } = params;
    if (!shaping || typeof toolName !== 'string' || typeof text !== 'string') return null;
    return shorten(this.ctx.host, { sessionId: this.spec.sessionId, turnId: this.bridge.turnId, toolUseId, toolName, text,
      ...(Number.isInteger(exitCode) && { exitCode }), ...(isError && { isError: true }), ...(storedPath && { storedPath }) }, signal);
  }

  private dshReport(p: Json) {
    if (p.event === 'turn/start') {
      if (this.expecting && (!this.answeredAt || p.at <= this.answeredAt)) this.expecting = false;
      else this.engineStart('dsh:' + p.turn);
    }
    if (p.event === 'turn/end') this.engineEnd('dsh:' + p.turn);
    if (p.event === 'limit' && number(p.compactAt)) {
      this.compactAt = p.compactAt;
      const u = this.usage;
      if (u) this.contextUsage(u.usedTokens, u.windowTokens, u.estimated, u.percent ?? undefined, u.windowSource);
    }
    if (p.event === 'job' && p.id) this.task(String(p.id), { kind: p.jobKind, description: p.description, command: p.command,
      toolUseId: p.toolUseId, outputPath: p.outputPath, state: p.state, startedAt: p.startedAt, endedAt: p.endedAt });
    if (p.event === 'stopped') this.stopping.get(String(p.id))?.(p.stopped === true);
  }

  private engineStart(key: string) {
    if (this.closed || this.compacting || this.own?.key === key && this.own.turn === this.turn) return;
    this.queued = key;
    this.nextEngineTurn();
  }

  private nextEngineTurn() {
    const key = this.queued;
    if (!key || this.closed || this.compacting) return;
    if (this.turn) {
      // 消息的回合还在进行时先记着；它若在此期间结束，就是那一回合的一部分。
      if (!this.ending) return;
      this.ending();
      if (this.turn) return;
    }
    this.queued = undefined;
    this.beginEngineTurn();
    this.own = { turn: this.turn!, key };
    // CodeBuddy 的续跑沿用上一轮的请求号，从这里起算新回合的。
    if (this.type === 'codebuddy') this.origins.set(key, { turnId: this.turn!.turnId, scope: 'main' });
    for (const u of this.early.splice(0)) this.update(u);
  }

  private engineEnd(key: string) {
    if (this.queued === key) this.queued = undefined;
    if (this.own?.key !== key || this.own.turn !== this.turn || this.ending) return;
    const turn = this.turn;
    void this.wrap(turn, () => this.finish('end_turn'));
  }

  /** 读完用量再结束回合。下一回合已经开始时不再等，没读到的由下一回合补上。 */
  private async wrap(turn: Turn, finish: () => void) {
    const end = () => {
      if (this.ending === end) this.ending = undefined;
      this.settling?.abort();
      if (this.turn === turn) finish();
    };
    this.ending = end;
    if (this.own?.turn === turn && this.type === 'dsh') await sleep(100);
    if (this.ending === end) await this.settle();
    if (this.ending !== end) return;
    end();
    this.nextEngineTurn();
  }

  protected override beginEngineTurn() {
    this.early = this.early.slice(-200);
    if (this.type === 'dsh') this.dsh = (this.dsh ?? new DshUsage(this.spec.account.home, this.sid, '')).next(randomUUID());
    if (this.type === 'codebuddy') this.code = this.codeUsage();
    super.beginEngineTurn();
  }

  private async settle() {
    if (!this.dsh && !this.code || this.interrupted && !this.compacting) return;
    const controller = this.settling = new AbortController();
    try {
      if (this.dsh) await this.dsh.settle((id, values) => this.point(id, values), controller.signal);
      else {
        const { points, contextTokens } = await this.codeLog().read(this.code!.ids, controller.signal);
        for (const { id, usage, request } of points) this.point(id, { ...usage, ...this.code!.amounts(id), final: true }, request);
        // 压缩那次请求自己的占用不是压缩后的占用。
        const before = this.usage?.usedTokens;
        if (contextTokens && !(this.compacting && before && contextTokens >= before)) {
          const win = this.resolveWindow({ catalog: this.modelWindow(), model: this.model });
          this.contextUsage(contextTokens, win.tokens, false, undefined, win.source);
        }
      }
    } catch {
      if (controller.signal.aborted) return;
      this.emit({ kind: 'notice', data: { level: 'warn', message: '未读到精确用量，保留估算值' } });
    }
  }

  private task(id: string, patch: Partial<EngineBackgroundTask>) {
    if (this.endedTasks.has(id)) return;
    const old = this.tasks.get(id);
    const next: EngineBackgroundTask = { state: 'running', startedAt: Date.now(), ...old, taskId: id };
    for (const [key, value] of Object.entries(patch)) if (value !== undefined) Object.assign(next, { [key]: value });
    if (old && Object.entries(next).every(([key, value]) => old[key as keyof EngineBackgroundTask] === value)) return;
    if (next.state !== 'running') next.endedAt ??= Date.now();
    this.tasks.set(id, next);
    this.emit({ kind: 'background', data: { tasks: [...this.tasks.values()] } });
    // 结束状态只报一次，之后的列表只有仍在运行的。
    if (next.state !== 'running') {
      this.tasks.delete(id);
      this.endedTasks.add(id);
    }
  }

  private background(u: Json, meta?: Json) {
    if (this.type === 'kirocli') {
      // 后面的帧可能带着钩子改写过的命令，只认第一次的。
      if (u.rawInput?.command && !this.commands.has(u.toolCallId)) this.commands.set(u.toolCallId, { ...u.rawInput });
      const job = meta?.job;
      if (job?.id) this.task(String(job.id), { kind: job.kind, toolUseId: u.toolCallId, outputPath: job.outputFile,
        command: this.commands.get(u.toolCallId)?.command });
    }
    if (this.type !== 'codebuddy') return;
    if (u.rawInput?.command) this.commands.set(u.toolCallId, { ...u.rawInput });
    if (u.sessionUpdate === 'tool_call_update' && u.status === 'completed') {
      const terminal = u.content?.find((c: Json) => c.type === 'terminal')?.terminalId;
      const id = /running in background with task_id: (\S+)/i.exec(u.rawOutput?.text ?? '')?.[1];
      const input = this.commands.get(u.toolCallId);
      this.commands.delete(u.toolCallId);
      if (terminal && id && this.terminals.get(terminal) === undefined) {
        this.terminals.set(terminal, id);
        this.task(id, { kind: 'shell', toolUseId: u.toolCallId, command: input?.command, description: input?.description });
        // 接口不给输出位置，文件在 CLI 的临时目录里，找得到才填。
        void backgroundOutput(this.sid, id).then(outputPath => { if (outputPath && this.tasks.has(id)) this.task(id, { outputPath }); });
      }
    }
    if (u.sessionUpdate === 'terminal_update' && u.exitStatus) {
      const id = this.terminals.get(u.terminalId);
      this.terminals.set(u.terminalId, '');
      const reason = u._meta?.['codebuddy.ai']?.end?.reason;
      if (id) this.task(id, { state: /cancel/.test(reason ?? '') ? 'stopped' : u.exitStatus.exitCode === 0 ? 'done' : 'failed' });
    }
  }

  private kiroJob(p: Json) {
    if (!p.id) return;
    const at = (value: unknown) => Date.parse(String(value)) || undefined;
    const status = String(p.status);
    this.task(String(p.id), { kind: p.kind, description: p.description, startedAt: at(p.startedAt), endedAt: at(p.endedAt),
      command: this.commands.get('run_command_' + p.id)?.command,
      state: status === 'running' || status === 'pending' ? 'running' : /cancel|kill|stop/.test(status) ? 'stopped'
        : /complete|success|done/.test(status) ? 'done' : 'failed' });
  }

  async stopBackground(taskId: string) {
    if (!this.tasks.has(taskId) || this.closed) return false;
    let stopped = false;
    if (this.type === 'codebuddy') {
      const terminalId = [...this.terminals].find(([, id]) => id === taskId)?.[0];
      const reply = await this.rpc.request('_codebuddy.ai/session/cancelBackgroundTask', { sessionId: this.sid, terminalId }, STOP_MS);
      stopped = reply.outcome === 'cancelled';
    } else if (this.type === 'kirocli') {
      const reply = await this.rpc.request('_kiro/job/cancel', { sessionId: this.sid, jobId: taskId }, STOP_MS);
      stopped = reply.jobs?.some((job: Json) => job.confirmed === true && (job.id ?? taskId) === taskId) === true;
    } else stopped = await this.stopDsh(taskId, STOP_MS);
    if (stopped) this.task(taskId, { state: 'stopped' });
    return stopped;
  }

  /** dsh 自带的停止会留下子进程，由会话插件连整棵进程树一起停。 */
  private async stopDsh(id: string, ms: number) {
    const dir = path.join(this.dir, 'stop');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let timer: NodeJS.Timeout | undefined;
    const answer = new Promise<boolean>(resolve => {
      this.stopping.set(id, resolve);
      timer = setTimeout(resolve, ms, false);
    });
    try {
      await writeFile(path.join(dir, randomUUID() + '.json'), JSON.stringify({ id }), { mode: 0o600 });
      return await answer;
    } finally {
      clearTimeout(timer);
      this.stopping.delete(id);
    }
  }

  private send(text: string, turn: Turn) {
    const command = this.type === 'codebuddy' && /^\/compact(?:\s|$)/.test(text.trim());
    if (command && this.compactBlocked) throw fault('CONFLICT', '上次压缩未确认，请重新启动会话后重试');
    const prompt = [{ type: 'text', text: command ? text : this.prefix + text }];
    const result = this.rpc.request('session/prompt', { sessionId: this.sid, prompt }, ACP_PROMPT_MS, turn.messages[0]?.messageId);
    if (!command) {
      this.prefix = '';
      return result;
    }
    // 消息形式的 /compact 也会产生相同的无请求号通知。取消后若原有重试路径重建连接，boot 会重置。
    return result.then(response => {
      if (response.stopReason !== 'end_turn') this.compactBlocked = true;
      return response;
    }, e => {
      this.compactBlocked = true;
      throw e;
    });
  }

  async prompt(turn: Turn) {
    this.requireIdle();
    if (turn.messages.some(m => m.content.some(c => c.type === 'image'))) throw fault('UNSUPPORTED', '未确认该 CLI 的图片能力');
    const text = await textContent(turn.messages, this.resources);
    if (this.cancelUntil > Date.now()) await sleep(this.cancelUntil - Date.now());
    await this.prepareUsage(turn.turnId);
    this.requireIdle();
    this.delivered = false;
    this.expecting = this.type === 'dsh';
    this.answeredAt = 0;
    this.early = [];
    this.queued = undefined;
    const sent = this.send(text, turn);
    this.begin(turn);
    void this.complete(sent, text, turn).catch(e => {
      if (this.turn !== turn) return;
      const error = cliError(e);
      if (this.retrying || error.code === 'TIMEOUT') this.crash(error.error);
      else this.finish('error', error.error);
    });
  }

  private async complete(sent: Promise<Json>, text: string, turn: Turn) {
    let result = await sent;
    if (this.type === 'codebuddy' && result.stopReason === 'cancelled' && !this.delivered && !this.interrupted && !this.closed) {
      this.retrying = true;
      await this.retire();
      if (this.closed) return;
      await this.open();
      this.retrying = false;
      if (!this.interrupted && !this.closed) {
        result = await this.send(text, turn);
      }
    }
    if (this.turn !== turn) return;
    if (this.type === 'codebuddy') this.origin(result._meta?.['codebuddy.ai/requestId']);
    this.answeredAt = Date.now();
    const reason = result.stopReason;
    await this.wrap(turn, () => {
      if (reason === 'cancelled') this.interrupted = true;
      this.finish(reason, ['end_turn', 'stop', 'cancelled'].includes(reason) ? undefined : cliError(reason).error);
    });
  }

  async interrupt() {
    if (!this.turn || this.interrupted) return;
    this.interrupted = true;
    this.bridge.cancel();
    this.settling?.abort();
    if (this.type === 'codebuddy') this.cancelUntil = Date.now() + 3000;
    if (!this.retrying) this.rpc.notify('session/cancel', { sessionId: this.sid });
    // 取消用通知。等待原 prompt 真正收尾，超时关闭整棵进程树，不能让旧轮输出串入新轮。
    this.watch(this.type === 'codebuddy' ? 3000 : 10_000, () => this.crash(fault('TIMEOUT', '取消回合超时').error));
    await this.settled;
  }

  protected override async shutdown() {
    this.settling?.abort();
    this.compactReceipt?.wake?.();
    try {
      await (this.closingRpc ??= Promise.resolve().then(async () => {
        await this.stopTasks();
        if (this.sid && this.rpc) {
          try { await this.rpc.request('session/close', { sessionId: this.sid }, 5000); } catch { /* 仍须等待进程退出 */ }
        }
        await super.shutdown();
      }));
    } finally {
      // Link 在 exit 后不再转发事件。尚未结算的本次压缩由关闭方先交付失败。
      if (this.closed) this.cancelCompact?.();
    }
  }

  private async stopTasks() {
    if (this.type === 'dsh' && this.rpc && !this.rpc.confirmed) {
      await Promise.all([...this.tasks.keys()].map(id => this.stopDsh(id, 5000).catch(() => false)));
    }
    if (this.type === 'kirocli' && this.sid) await unregister(this.spec.account.home, this.sid);
    if (this.tasks.size) {
      this.tasks.clear();
      this.emit({ kind: 'background', data: { tasks: [] } });
    }
    this.terminals.clear();
    this.commands.clear();
    this.inputs.clear();
  }

  /** 只在复用同一个会话目录时拆中继、删临时补丁。最终关闭由 Session 按实际退出回收整个目录。 */
  private async retire() {
    await this.shutdown();
    if (this.closed) return;
    await this.bridge.reset();
    if (this.temporary) await unlink(this.temporary).catch(e => { if (e.code !== 'ENOENT') this.report(e); });
    this.temporary = undefined;
  }

  async compact({ focus, operationId }: DriverCompactOptions) {
    this.requireIdle();
    if (this.compactBlocked) throw fault('CONFLICT', '上次压缩未确认，请重新启动会话后重试');
    const before = this.usage;
    const dsh = this.type === 'dsh';
    if (dsh && (!before || (before.usedTokens ?? 0) < 6000)) throw fault('INVALID_ARGUMENT', 'dsh 上下文不足以触发压缩');
    if (dsh && this.tasks.size) throw fault('CONFLICT', '压缩会重启 dsh，请先结束正在运行的后台命令');
    if (dsh && focus) throw fault('UNSUPPORTED', 'dsh 兼容压缩不支持指定重点');
    this.compacting = true;
    let terminal = false;
    let switched = false;
    let failed = false;
    const emit = (phase: 'running' | 'done' | 'failed', error?: unknown) => {
      if (terminal) return;
      terminal = phase !== 'running';
      const after = this.usage !== before ? this.usage?.usedTokens : undefined;
      this.emit({ kind: 'compaction', ...(operationId !== undefined && { operationId }),
        data: { phase, trigger: 'manual', beforeTokens: before?.usedTokens,
          afterTokens: after != null && (!before?.usedTokens || after < before.usedTokens) ? after : null,
          ...(error && { error: cliError(error).error } || {}) } });
    };
    const cancelled = new Promise<void>(resolve => {
      this.cancelCompact = () => {
        emit('failed', fault('CANCELLED', '会话已关闭'));
        resolve();
      };
    });
    emit('running');
    try {
      if (dsh) {
        this.emit({ kind: 'notice', data: { level: 'info', message: 'dsh 将发送 ok 触发压缩，产生一轮可见且可能计费的请求。' } });
        await this.retire();
        switched = true;
        await this.open(before);
      }
      await Promise.race([this.prepareUsage('compact-' + Date.now()), cancelled]);
      if (this.closed) throw fault('CANCELLED', '会话已关闭');
      const response = this.type === 'kirocli'
        ? this.rpc.request('_kiro/session/compact', { sessionId: this.sid, ...(focus && { value: focus }) }, 120_000)
        : this.rpc.request('session/prompt', { sessionId: this.sid, prompt: [{ type: 'text',
          text: dsh ? 'ok' : ['/compact', focus].filter(Boolean).join(' ') }] }, dsh ? 180_000 : 60_000);
      const receipt: CompactReceipt = { marker: false };
      this.compactReceipt = receipt;
      const result = await response;
      if (this.type === 'kirocli') {
        if (!result.success) throw cliError('');
        if (!receipt.marker && !this.closed) await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5000);
          receipt.wake = () => { clearTimeout(timer); resolve(); };
        });
      } else if (result.stopReason !== 'end_turn') throw cliError('');
      if (!this.closed) await sleep(150);
      if (!this.closed) await Promise.race([this.settle(), cancelled]);
      if (this.closed) throw fault('CANCELLED', '会话已关闭');
      const reduced = before?.usedTokens && this.usage?.usedTokens != null && this.usage.usedTokens < before.usedTokens;
      if (!receipt.marker && (!reduced || this.type === 'kirocli')) throw fault('TIMEOUT', '未收到压缩完成确认');
      emit('done');
    } catch (e) {
      // session/update 没有请求号。发出后失败只停用该连接的手动压缩，重新 boot 后才可重试。
      failed = true;
      if (this.compactReceipt) this.compactBlocked = true;
      emit('failed', e);
      if (dsh && !switched) this.crash(cliError(e).error);
      throw cliError(e);
    } finally {
      this.cancelCompact = undefined;
      this.compactReceipt = undefined;
      try {
        if (switched && !this.closed) {
          await this.retire();
          if (!this.closed) await this.open();
        }
      } catch (e) {
        this.crash(cliError(e).error);
        if (!failed) throw cliError(e);
      } finally { this.compacting = false; }
    }
  }
}

export function createAcpDriver(type: Acp, ctx: DriverContext, cli = ctx.cli) {
  return createDriver(type, ctx, cli, (bin, s, emit, dir) => new AcpSession(type, ctx, bin, s, emit, dir),
    type === 'dsh' ? bin => checkNode(ctx, bin) : undefined);
}
