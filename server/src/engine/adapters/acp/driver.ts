import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EngineContextUsage, EngineModel } from '@cosyee/shared';
import { fault, type DriverCompactOptions, type DriverContext, type DriverInventory, type DriverPatch, type DriverStart } from '../../contract.js';
import { codeBuddyArgs, CodeBuddyUsage, SYSTEM_PROMPT_ARG_LIMIT } from '../codebuddy/protocol.js';
import { checkNode, patchArgs } from '../dsh/profile.js';
import { DshUsage } from '../dsh/usage.js';
import { AGENT, kiroContext, kiroCredits, kiroMeta, remember } from '../kirocli/protocol.js';
import { safeName } from './migrate.js';
import { acpServers, systemText, textContent } from './resources.js';
import { cliError, spawnRpc, type Cli, type Family, type Json } from './rpc.js';
import { ACP_PROMPT_MS, createDriver, environment, nearest, number, Session, type Emit, type Turn } from './session.js';

type Acp = Exclude<Family, 'pi'>;
interface CompactReceipt { marker: boolean; wake?(): void }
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

function permission(params: Json) {
  const list: Json[] = params.options ?? [];
  const pick = list.find(o => o.kind === 'allow_once') ?? list.find(o => /^allow/.test(o.kind)) ??
    list.find(o => !/reject|deny|cancel|拒绝|取消/i.test([o.kind, o.name, o.optionId].join(' ')));
  return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
}

export class AcpSession extends Session {
  private sid = '';
  private cancelUntil = 0;
  private settling?: AbortController;
  private retrying = false;
  private compactReceipt?: CompactReceipt;
  private compactBlocked = false;
  private code?: CodeBuddyUsage;
  private dsh?: DshUsage;
  private delivered = false;
  private prefix = '';
  private temporary?: string;
  private closingRpc?: Promise<void>;
  private cancelCompact?: () => void;

  constructor(readonly type: Acp, ctx: DriverContext, cli: Cli, s: DriverStart, emit: Emit, dir: string) {
    super(ctx, cli, s, emit, dir, type);
  }

  async boot(compact?: EngineContextUsage) {
    const s = this.spec;
    const env = environment(s.account);
    const extra: Json = {};
    const text = this.type === 'kirocli' ? '' : systemText(s);
    let args: string[];
    if (this.type === 'codebuddy') {
      args = await codeBuddyArgs(this.dir, s.resources.tools, text);
    } else if (this.type === 'dsh') {
      await mkdir(path.join(s.account.home, 'agents'), { recursive: true, mode: 0o700 });
      args = await patchArgs(s.account.home, this.dir, s.resources.tools, text, compact);
      if (compact) this.temporary = args.at(-1);
    } else {
      await mkdir(s.account.home, { recursive: true, mode: 0o700 });
      args = ['acp', '--agent-engine', 'v3', '--auth-method', 'client'];
      extra._meta = await kiroMeta(s);
      const key = await this.ctx.host.call('kiro.apiKey', {});
      if (typeof key === 'string' && key) env.KIRO_API_KEY = key;
    }
    const list = await this.bridge.mcp(this.dir);
    if (this.closed) throw fault('SESSION_CLOSED', '会话已关闭');
    this.closingRpc = undefined;
    const rpc = this.rpc = spawnRpc(this.ctx, this.cli, args, s.cwd, env);
    rpc.reverse = async (method, params) => {
      if (method === 'session/request_permission') return permission(params);
      if (this.type === 'kirocli' && method === '_kiro/auth/getAccessToken')
        return this.ctx.host.call('kiro.accessToken', {});
    };
    const init = await rpc.request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'cosyee', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const mcpServers = acpServers(list, init.agentCapabilities?.mcpCapabilities ?? {});
    const id = this.native?.id;
    const method = !id ? 'session/new' : this.type === 'dsh' ? 'session/resume' : 'session/load';
    const response = await rpc.request(method, { cwd: s.cwd, mcpServers, ...extra, ...(id && { sessionId: safeName(id) }) }, 60_000);
    if (id && response.sessionId && response.sessionId !== id) throw fault('CONFLICT', 'CLI 恢复了其他会话');
    this.sid = safeName(id ?? response.sessionId ?? '');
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
      if (!s.ephemeral) await remember(s, this.sid);
    }
    this.compactBlocked = false;
    // load 产生的旧消息和旧用量不混入当前回合。cosyee/turn/* 由引擎宿主/假 CLI 模拟自发回合（后台任务后续轮）。
    rpc.event = m => {
      if (m.method === 'session/update') {
        if (m.params?.sessionId === this.sid && m.params.update) this.update(m.params.update);
      } else if (m.method === 'cosyee/turn/start') {
        if (m.params?.sessionId === this.sid && !this.turn && !this.compacting && !this.closed) this.beginEngineTurn();
      } else if (m.method === 'cosyee/turn/end') {
        if (m.params?.sessionId === this.sid && this.turn) this.endEngineTurn();
      }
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
      this.model = model;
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
    // 只有本次命令发出后才接收压缩证据，尤其不能用 dsh 旧进程关闭时送来的标记或用量。
    if (!this.turn && !this.compactReceipt) return;
    this.activity();
    if (kind === 'usage_update' && number(u.used) !== null) this.contextUsage(u.used, number(u.size), this.type === 'dsh');
    if (meta?.kind === 'context_usage') {
      const v = kiroContext(meta, this.usage?.windowTokens ?? undefined);
      if (v) this.contextUsage(v.used, v.window, true, v.percent);
    }
    const point = meta?.kind === 'turn_completion' ? kiroCredits(this.sid, meta) : kind === 'usage_update' ? this.code?.push(u) : undefined;
    if (point) this.point(point.id, point.usage);
    const id = this.dsh?.live(u);
    if (id) this.point(id, { input: u.used, estimated: true });
    const compacted = this.type === 'kirocli' && kind === 'session_info_update' && meta?.kind === 'summarization_completed' ||
      this.type === 'codebuddy' && kind === 'agent_message_chunk' && u._meta?.['codebuddy.ai/isCompactInternal'] === true &&
        [undefined, 'user-command'].includes(u._meta.compactType ?? u._meta['codebuddy.ai/compactType'] ?? u.compactType) ||
      this.type === 'dsh' && /compact/i.test(kind) && !/start|begin|fail|error|pending|running/i.test(kind + u.status);
    if (compacted && this.type === 'dsh') {
      const after = number(u.after ?? u.tokensAfter ?? u.usedAfter ?? u.used);
      if (after !== null) this.contextUsage(after, this.usage?.windowTokens ?? null, true);
    }
    if (this.compactReceipt) {
      if (compacted) {
        this.compactReceipt.marker = true;
        this.compactReceipt.wake?.();
      }
      return;
    }
    if (compacted) {
      this.emit({ kind: 'compaction', data: { phase: 'done', trigger: 'auto' } });
      return;
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      this.delivered = true;
      this.delta(u.content?.text, kind === 'agent_thought_chunk');
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.delivered = true;
      const name = u._meta?.['codebuddy.ai/toolName'] || u._meta?.toolName || u.toolName || u.title || u.kind || 'tool';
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
    if (this.type === 'codebuddy') this.code = new CodeBuddyUsage(this.sid, window => {
      void this.ctx.host.call('observeQuota', window, { sessionId: this.spec.sessionId }).catch(() => {});
    });
    if (this.type === 'dsh') {
      this.dsh = new DshUsage(this.spec.account.home, this.sid, turnId);
      await this.dsh.begin();
    }
  }

  protected override beginEngineTurn() {
    this.code = undefined;
    this.dsh = undefined;
    super.beginEngineTurn();
  }

  private endEngineTurn() {
    if (this.turn) this.finish('end_turn');
  }

  private async settle() {
    if (!this.dsh || this.interrupted && !this.compacting) return;
    const controller = this.settling = new AbortController();
    await this.dsh.settle((id, values) => this.point(id, values), controller.signal).catch(() => {
      if (controller.signal.aborted) return;
      this.emit({ kind: 'notice', data: { level: 'warn', message: '未读到精确用量，保留估算值' } });
    });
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
    await this.settle();
    if (this.turn !== turn) return;
    const reason = result.stopReason;
    if (reason === 'cancelled') this.interrupted = true;
    this.finish(reason, ['end_turn', 'stop', 'cancelled'].includes(reason) ? undefined : cliError(reason).error);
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
