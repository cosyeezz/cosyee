import path from 'node:path';
import { preferContextWindow, resolveContextWindow, type ContextWindowResult, type EngineError, type EngineModel } from '@cosyee/shared';
import { N, parseAccount, SR } from './protocol.js';
import { approvalIdentity } from '../../resources/invocation.js';
import { resolvedTools, fault, notSent, type DriverAccount, type DriverCompactOptions, type DriverContext, type DriverInventory, type DriverMessage,
  type DriverPatch, type DriverStart, type EngineDriver, type EngineProcessInfo } from '../../contract.js';
import { currentStartSignal } from '../../shared/startScope.js';
import { codexNativeHidden, expand, identityEnv, imageBlock, instructions, inventory, validate, type Emit } from './common/resources.js';
import { cancelled, checkCancelled, locate, rpcError, waitFor, type Cli, type Json, type Waiter } from './common/rpc.js';
import { Session, type Limits, type Prompt } from './common/session.js';
import { shorten } from '../../shared/toolOutput.js';
import { fileToolShape, mcpOutput, parseChanges, unwrapShellCommand } from './items.js';
import { CodexPool, limits, models, textConfig } from './pool.js';

export interface CodexOptions {
  cli?: Cli;
  limits?: Limits;
  idleMs?: number;
  directKey?: (purpose: 'text' | 'delegate' | 'probe') => boolean;
  onPool?: (pool: CodexPool) => void;
}
type Lease = Awaited<ReturnType<CodexPool['acquire']>>;

// 按窗口比例取，小窗口模型的压缩线不会超过窗口。
const compactLimit = (win: number) => Math.floor(win * 0.9);

// 每个标识按固定条目开销和 UTF-16 长度计费，限制键数及总长度，不估算 JS 堆字节数。
const THREAD_BUDGET = 512 * 1024;
const RETIRED_BUDGET = 2 * THREAD_BUDGET;
const HISTORY_FULL = 'Codex 线程历史超出归属缓存上限，无法确认自发回合或手动压缩';

class ThreadHistory {
  private readonly turns = new Map<string, { order: number; ended: boolean }>();
  private readonly items = new Set<string>();
  units = 0;
  full = false;

  constructor(readonly thread: string) { this.reserve(thread); }

  private reserve(id: string) {
    const next = this.units + 64 + id.length;
    if (next > THREAD_BUDGET) this.full = true;
    if (this.full) return false;
    this.units = next;
    return true;
  }

  get position() { return this.turns.size; }
  get empty() { return !this.turns.size && !this.items.size; }

  // 返回本帧之前的事实。完成帧不能把自己拦下，旧终态也不能被迟到的开始撤销。
  turn(id: unknown, ended = false) {
    if (typeof id !== 'string' || !id) return;
    const before = this.turns.get(id);
    if (before) {
      if (ended && !before.ended) this.turns.set(id, { order: before.order, ended });
    } else if (this.reserve(id)) this.turns.set(id, { order: this.position + 1, ended });
    return before;
  }

  item(id: unknown) {
    if (typeof id !== 'string' || !id) return false;
    if (this.items.has(id)) return true;
    if (this.reserve(id)) this.items.add(id);
    return false;
  }
}

// 连接内按线程精确保留已归还的证据。放不下时走现有租约的退役路径，不淘汰别的线程。
type Retired = { threads: Map<string, ThreadHistory>; units: number };
const retired = new WeakMap<Lease['rpc'], Retired>();

function takeHistory(rpc: Lease['rpc'], thread: string) {
  const cache = retired.get(rpc);
  const history = cache?.threads.get(thread);
  if (!cache || !history) return new ThreadHistory(thread);
  cache.threads.delete(thread);
  cache.units -= history.units;
  return history;
}

function saveHistory(rpc: Lease['rpc'], history: ThreadHistory) {
  if (history.full) return false;
  if (history.empty) return true;
  let cache = retired.get(rpc);
  if (!cache) retired.set(rpc, cache = { threads: new Map(), units: 0 });
  if (cache.units + history.units > RETIRED_BUDGET) return false;
  cache.threads.set(history.thread, history);
  cache.units += history.units;
  return true;
}

interface ManualCompact {
  accepted: boolean;
  prior: number;
  end?: { status: string; error?: EngineError };
  item?: { turnId: string; id?: string; linked: boolean; byId?: boolean; done: boolean; failed: boolean };
  ordinary?: boolean;
}

/** Codex 自动压缩触发点：传给命令行的 model_auto_compact_token_limit 与界面上报的 compactAt 共用同一计算（按模型名推断，保持改前一致） */
export function codexAutoCompactLimit(model: string | null | undefined): number | undefined {
  const win = resolveContextWindow({ model }).tokens;
  return win ? compactLimit(win) : undefined;
}

export function configFor(spec: DriverStart, url: string) {
  const sessionSpec = spec.spec;
  const config: Json = {};
  for (const [key, value] of Object.entries(identityEnv(sessionSpec))) config['shell_environment_policy.set.' + key] = value;
  const limit = codexAutoCompactLimit(spec.model);
  if (limit) {
    config.model_auto_compact_token_limit = limit;
    config.model_auto_compact_token_limit_scope = 'total';
  }
  const policy = spec.resources.tools;
  if (sessionSpec.persistence === 'ephemeral') return { ...config, ...textConfig };
  if (policy.only) {
    if (codexNativeHidden(policy, 'exec_command')) config['features.shell_tool'] = false;
    if (codexNativeHidden(policy, 'view_image')) config['features.view_image'] = false;
    if (codexNativeHidden(policy, 'web_search')) config.web_search = 'disabled';
    if (codexNativeHidden(policy, 'spawn_agent')) config['features.multi_agent_v2.disable_native_tools'] = true;
  }
  if (url) {
    const prompt = sessionSpec.policy.interactive &&
      resolvedTools(spec.resources).some(t => approvalIdentity(spec.resources, t.name) !== undefined);
    config['mcp_servers.cosyee'] = { url, tool_timeout_sec: 1800, default_tools_approval_mode: prompt ? 'prompt' : 'approve' };
  }
  for (const s of spec.resources.mcp) {
    const prefix = 'mcp__' + s.name + '__';
    const forServer = (ids: string[]) => ids.filter(id => id.startsWith(prefix)).map(id => id.slice(prefix.length));
    const enabled = policy.only && forServer(policy.only);
    // 外部 MCP 工具归入 other 类别；共享 toolAllowed 不允许按类别禁用时只保留 locked，
    // 外部工具不是 locked，因此禁用 other 等价于整服关闭。
    const otherDisabled = policy.disableCategories?.includes('other');
    config['mcp_servers.' + s.name] = {
      ...(s.transport === 'stdio' ? { command: s.command, args: s.args, env: s.env } : { url: s.url, http_headers: s.headers }),
      ...(otherDisabled ? { enabled: false }
        : enabled ? { enabled_tools: enabled, enabled: !!enabled.length } : {}),
      disabled_tools: forServer(policy.disable ?? []),
      // 交互会话逐次核对宿主工具策略。
      ...(sessionSpec.policy.interactive ? { default_tools_approval_mode: 'prompt' } : {}),
    };
  }
  return config;
}

async function input(spec: DriverStart, messages: DriverMessage[]) {
  const sessionSpec = spec.spec;
  const items: Json[] = [];
  for (const m of messages) {
    for (const block of await expand(spec, m.content)) {
      if (block.type !== 'image') {
        const text = block.type === 'file' ? '@"' + block.path + '"' : block.text;
        items.push({ type: 'text', text, text_elements: [] });
        for (const match of text.matchAll(/@"([^"]+\.(?:png|jpe?g|gif|webp))"/gi)) {
          items.push({ type: 'localImage', path: path.resolve(spec.cwd, match[1]) });
        }
      } else if (block.path && !sessionSpec.launch.inlineImages) {
        items.push({ type: 'localImage', path: path.resolve(spec.cwd, block.path) });
      } else {
        const b = await imageBlock(block, spec.cwd);
        items.push({ type: 'image', url: 'data:' + b.mimeType + ';base64,' + b.data });
      }
    }
  }
  return items;
}

const injection = (text: string) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });

export class CodexSession extends Session {
  private lease?: Lease;
  private get rpc() { return this.lease!.rpc; }
  private get id() { return this.native!.id; }
  private history!: ThreadHistory;
  private historyWarning = false;
  private turnId?: string;
  private readonly inputIds = new Map<string, string[]>();
  private readonly seenItems = new Set<string>();
  private lastId?: string;
  private turnIds = new Map<string, { turnId: string; scope: 'main' | 'compaction' }>();
  private interruptSent = false;
  private turnStartAbort?: AbortController;
  private delegateGrace?: NodeJS.Timeout;
  private delegateStop?: Promise<void>;
  private delegateForceRelease = false;
  private opening = true;
  private legacy = false;
  private delta = new Map<string, string>();
  private output = new Map<string, string>();
  private files = new Set<string>();
  private exits = new Map<string, number>();
  private total?: Json;
  private lastWindow: ContextWindowResult | null = null;
  private manual?: ManualCompact;
  private external: DriverInventory = { tools: [], mcp: [] };

  constructor(ctx: DriverContext, spec: DriverStart, emit: Emit, private pool: CodexPool, private catalog: EngineModel[],
    limits: Limits | undefined, private cleanup: () => void) {
    super('codex', ctx, spec, emit, limits);
    if (spec.model) {
      const limit = codexAutoCompactLimit(spec.model);
      if (limit) this.compactAt = limit;
    }
  }

  async open(signal: AbortSignal, claim: (id: string) => void) {
    const spec = this.spec;
    const ephemeral = this.sessionSpec.persistence === 'ephemeral';
    const purpose = ephemeral ? 'text' : this.sessionSpec.launch.pool === 'task' ? 'delegate' : 'chat';
    const resume = spec.native?.id;
    await this.bridge.listen();
    this.lease = await this.pool.acquire(spec.account, spec.cwd, purpose, signal,
      this.sessionSpec.launch.tuning ? spec.resources.tuning : undefined);
    const hooks = await this.hooks(signal);
    checkCancelled(signal);
    const params = {
      threadId: spec.native?.id, cwd: spec.cwd, model: spec.model, developerInstructions: instructions(spec),
      config: { ...configFor(spec, this.bridge.url), ...hooks }, ...(ephemeral ? { ephemeral: true, environments: [], sandbox: 'read-only' } : {}),
    };
    // resume 的累计用量会早于响应到达。只接收基线，绝不重放历史消息。
    if (resume) {
      if (this.rpc.listeners.has(resume)) throw fault('CONFLICT', '线程正忙');
      this.history = takeHistory(this.rpc, resume);
      this.rpc.listeners.set(resume, this);
    }
    const detach = () => {
      if (resume && this.rpc.listeners.get(resume) === this) this.rpc.listeners.delete(resume);
    };
    // 取消与迟到回复可能在同一调用栈。失败立即摘除，成功则一直保留到线程绑定。
    const result = await this.rpc.call(resume ? 'thread/resume' : 'thread/start', params, 180000, resume ? msg => {
      if (msg?.error || msg?.result?.thread?.id !== resume) detach();
    } : undefined, signal);
    // 响应已被 RPC 接收，await 续体执行前仍可能取消。
    if (signal.aborted) {
      detach();
      this.rpc.onLateResult?.(result);
      throw cancelled(signal);
    }
    const { thread, model } = result;
    if (!resume && thread?.id) {
      if (this.rpc.listeners.has(thread.id)) throw fault('CONFLICT', '线程正忙');
      claim(thread.id);
      this.history = takeHistory(this.rpc, thread.id);
      this.rpc.listeners.set(thread.id, this);
    }
    this.model = model || spec.model || this.model;
    this.legacy = thread?.historyMode === 'legacy';
    this.bind(thread?.id);
    if (resume && Array.isArray(thread.turns)) {
      // 续接可能只含部分历史。所有已见编号排除手动认领，仅明确终态排除自发开始。
      for (const turn of thread.turns) {
        this.history.turn(turn?.id, ['completed', 'interrupted', 'failed'].includes(turn?.status));
        if (Array.isArray(turn?.items)) {
          for (const item of turn.items) {
            if (item?.type === 'contextCompaction') this.history.item(item.id);
            if (this.history.full) break;
          }
        }
        if (this.history.full) break;
      }
    }
    this.opening = false;
    await this.discover(signal);
    if (this.closing || this.rpc.closed) throw fault('ENGINE_UNAVAILABLE', '进程已退出');
  }

  /** 只放行我们自己的结果钩子；用户和项目自带的钩子照旧不运行，任何一步不确定就整个关掉 */
  private async hooks(signal: AbortSignal): Promise<Json | undefined> {
    if (!this.pool.hooked.has(this.rpc)) return;
    const off = { 'features.hooks': false };
    if (!this.ctx.host.toolResult || !this.bridge.permits('tool_result_search')) return off;
    const list = await this.rpc.call('hooks/list', { cwds: [this.spec.cwd] }, 5000, undefined, signal).catch(() => null);
    const found: Json[] = (list?.data ?? []).flatMap((d: Json) => d.hooks ?? []);
    const own = found.filter(h => h.source === 'sessionFlags');
    if (own.length !== 1 || !own[0].currentHash || found.some(h => h.isManaged)) return off;
    this.bridge.shape = (call, stop) => this.shape(call, stop);
    return { 'hooks.state': Object.fromEntries(found.map(h =>
      [h.key, h === own[0] ? { trusted_hash: h.currentHash } : { enabled: false }])) };
  }

  private async shape({ name, output, id }: Json, signal: AbortSignal) {
    if (!this.bridge.permits('tool_result_search')) return null;
    const parts: Json[] = typeof output === 'string' ? [{ type: 'text', text: output }] : output?.content;
    if (!Array.isArray(parts) || parts.some(p => p?.type !== 'text' || typeof p.text !== 'string')) return null;
    // 有结构化结果时，模型看到的是它，而不是文字块。
    const text = output.structuredContent == null ? parts.map(p => p.text).join('\n') : JSON.stringify(output.structuredContent);
    const exitCode = this.exits.get(id);
    return shorten(this.ctx.host, { sessionId: this.spec.sessionId, turnId: this.bridge.turnId, toolUseId: id,
      toolName: String(name), text, exitCode, isError: !!output.isError || !!exitCode }, signal);
  }

  private async discover(signal?: AbortSignal) {
    const external: DriverInventory = { tools: [], mcp: [] };
    await this.listExternal(external, signal);
    this.external = external;
  }

  private async listExternal(external: DriverInventory, signal?: AbortSignal) {
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const res: Json | null = await this.rpc.call('mcpServerStatus/list', { threadId: this.id, cursor }, 5000,
        undefined, signal).catch(() => null);
      if (!res) return;
      for (const server of res.data ?? res.servers ?? []) {
        if (!server.name || server.name === 'cosyee') continue;
        const toolIds: string[] = [];
        const list = Array.isArray(server.tools) ? server.tools : Object.keys(server.tools ?? {});
        for (const t of list) {
          const name = typeof t === 'string' ? t : t?.name;
          if (!name) continue;
          const id = 'mcp__' + server.name + '__' + name;
          external.tools.push({ id, name, category: 'other', source: 'mcp', server: server.name, visible: true });
          toolIds.push(id);
        }
        external.mcp.push({ name: server.name, state: 'connected', source: 'session', toolIds });
      }
      if (!res.nextCursor || cursor === res.nextCursor) return;
      cursor = res.nextCursor;
    }
  }

  override async inventory() {
    const inv = await super.inventory();
    inv.tools.push(...this.external.tools);
    inv.mcp.push(...this.external.mcp);
    return inv;
  }

  override async configure(p: DriverPatch) {
    const model = this.catalog.find(m => m.id === (p.model ?? this.spec.model));
    if (model && p.effort && !model.efforts.includes(p.effort)) {
      p = { ...p, effort: model.defaultEffort ?? model.efforts[0] ?? null };
    }
    const fields = await super.configure(p);
    if (fields.tools && !fields.tools.error && this.external.tools.some(t => !this.bridge.permitsExternal(t.id, t.server!))) {
      fields.tools.enforced = false;
    }
    return fields;
  }

  async prompt(t: Prompt) {
    this.checkIdle();
    const hidden = t.messages.filter(m => m.source === 'system');
    const normal = t.messages.filter(m => m.source !== 'system');
    let blocks = await input(this.spec, normal.length ? normal : hidden);
    const model = this.spec.model || this.model;
    const entry = this.catalog.find(m => m.id === model);
    if (entry?.images === false && blocks.some(b => b.type !== 'text')) throw fault('UNSUPPORTED', '模型不接受图片');
    const textOnly = this.sessionSpec.persistence === 'ephemeral' || Boolean(this.sessionSpec.launch.textOnly);
    const requested = this.spec.effort;
    const effort = requested && (!entry || entry.efforts.includes(requested)) ? requested : entry?.defaultEffort ?? entry?.efforts[0];
    this.checkIdle();
    this.reset(t);
    const modelChanged = model !== this.model;
    this.model = model;
    this.effort = effort;
    if (modelChanged) {
      this.lastWindow = null;
      this.compactAt = undefined;
      const win = this.resolveWindow(null);
      this.contextUpdate(this.contextValue?.usedTokens ?? null, win.tokens, win.source);
    }
    this.emit({ kind: 'settings', data: { model, effort } });
    try {
      if (hidden.length && normal.length) {
        const items = hidden.flatMap(m => m.content.flatMap(c => c.type === 'text' ? [injection(c.text)] : []));
        try { await this.rpc.call('thread/inject_items', { threadId: this.id, items }); }
        catch { blocks = [...await input(this.spec, hidden), ...blocks]; }
      }
      if (this.turn !== t) return;
      if (this.cancelled) return this.finish();
      const ac = new AbortController();
      this.turnStartAbort = ac;
      const clientUserMessageId = (normal[0] ?? hidden[0]).messageId;
      this.inputIds.set(clientUserMessageId, t.messages.map(m => m.messageId));
      const { turn } = await this.rpc.call('turn/start', {
        threadId: this.id, cwd: this.spec.cwd, input: blocks, model, effort,
        clientUserMessageId,
        approvalPolicy: textOnly || !this.sessionSpec.policy.interactive || this.bridge.unattended ? 'never' : 'untrusted', approvalsReviewer: 'user',
        sandboxPolicy: textOnly ? { type: 'readOnly', networkAccess: false } :
          { type: 'dangerFullAccess' },
        ...(textOnly ? { environments: [] } : {}),
      }, undefined, undefined, ac.signal);
      if (this.turnStartAbort === ac) this.turnStartAbort = undefined;
      if (this.turn === t && !this.turnId) {
        if (!turn?.id) throw fault('ENGINE_UNAVAILABLE', '缺少 Codex 回合编号');
        this.accept(turn.id);
      }
    } catch (e) {
      if (this.turn !== t) return;
      if (this.started) this.finish('failed', e);
      else { this.rejected(); throw e; }
    }
  }

  protected override finish(reason?: string, error?: unknown) {
    this.delta.clear();
    super.finish(reason, error);
  }

  private reset(prompt?: Prompt, spontaneous = false) {
    clearTimeout(this.delegateGrace);
    this.delegateGrace = undefined;
    this.turnStartAbort = undefined;
    this.lastId = this.turnId;
    this.turnId = undefined;
    this.interruptSent = false;
    this.delta.clear();
    this.inputIds.clear();
    this.seenItems.clear();
    this.files.clear();
    this.output.clear();
    this.exits.clear();
    this.manual = undefined;
    this.begin(prompt, spontaneous);
  }

  protected override rejected() {
    clearTimeout(this.delegateGrace);
    this.delegateGrace = undefined;
    this.turnStartAbort = undefined;
    super.rejected();
  }

  private accept(id: string, completed = false) {
    if (this.turnId) return;
    clearTimeout(this.delegateGrace);
    this.delegateGrace = undefined;
    this.turnId = id;
    if (id && this.turn) {
      this.history.turn(id);
      this.turnIds.delete(id);
      this.turnIds.set(id, { turnId: this.turn.turnId, scope: this.compacting ? 'compaction' : 'main' });
      if (this.turnIds.size > 256) {
        const oldest = this.turnIds.keys().next().value;
        if (oldest !== undefined) this.turnIds.delete(oldest);
      }
    }
    this.start(id);
    if (this.cancelled || this.failed) {
      this.watch('cancel');
      if (!completed) this.cancel();
    }
  }

  async steer(m: DriverMessage) {
    const expectedTurnId = this.turnId;
    if (!this.turn || !expectedTurnId || this.compacting || this.cancelled) throw notSent(fault('CONFLICT', '没有可插话的回合'));
    const blocks = await input(this.spec, [m]).catch(e => { throw notSent(e); });
    if (!this.turn || this.turnId !== expectedTurnId || this.cancelled) throw notSent(fault('CONFLICT', '没有可插话的回合'));
    this.inputIds.set(m.messageId, [m.messageId]);
    try {
      await this.rpc.call('turn/steer', { threadId: this.id, expectedTurnId, input: blocks, clientUserMessageId: m.messageId });
    } catch (error) {
      if (this.turnId === expectedTurnId) this.inputIds.delete(m.messageId);
      throw error;
    }
    this.emit({ kind: 'steer.consumed', data: { messageId: m.messageId } });
  }

  protected override waitForId() { return this.compacting && !this.turnId; }

  protected cancel() {
    if (!this.turnId || this.interruptSent || this.manual?.end) return;
    this.interruptSent = true;
    void this.rpc.call('turn/interrupt', { threadId: this.id, turnId: this.turnId }, 5000).catch(() => {});
  }

  /** 仅委派会话取消急停：无回合号时等 500ms 宽限期，到期独占结束进程、共享退役并中止本次 turn/start。 */
  cancelDelegate() {
    if (!this.sessionSpec.launch.fastCancel || !this.turn) return;
    if (this.turnId) {
      void this.interrupt();
      return;
    }
    if (this.delegateGrace || this.delegateStop) return;
    this.cancelled = true;
    this.bridge.cancel();
    this.delegateGrace = setTimeout(() => {
      this.delegateGrace = undefined;
      this.onDelegateGraceTimeout();
    }, 500);
    this.delegateGrace.unref?.();
  }

  private onDelegateGraceTimeout() {
    if (!this.turn || this.turnId || !this.lease) return;
    this.delegateForceRelease = true;
    this.lease.retire();
    const info = this.lease.processInfo();
    const exclusive = info?.exclusive === true && info.sole?.() === true;
    if (exclusive) {
      const rpc = this.rpc;
      this.delegateStop = (async () => {
        try { rpc.proc.child.stdin?.end(); } catch { /* 进程可能已关闭输入 */ }
        let timer: NodeJS.Timeout | undefined;
        const exited = await Promise.race([
          rpc.proc.exited.then(() => true, () => false),
          new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), 250);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
        if (!exited) await rpc.stop().catch(() => {});
        if (this.turn) {
          const abort = this.turnStartAbort;
          this.finish();
          abort?.abort(cancelled());
        }
      })();
    } else {
      if (this.native && this.rpc.listeners.get(this.id) === this) {
        this.rpc.listeners.delete(this.id);
      }
      const abort = this.turnStartAbort;
      this.finish();
      abort?.abort(cancelled());
    }
  }

  async compact({ focus, operationId }: DriverCompactOptions) {
    if (this.spec.spec.persistence === 'ephemeral') throw fault('UNSUPPORTED', '文本会话不支持压缩');
    this.checkIdle();
    this.operation = operationId === undefined ? {} : { operationId };
    this.reset();
    const current = this.turn;
    const run = async () => {
      if (this.history.full) throw fault('ENGINE_UNAVAILABLE', HISTORY_FULL);
      if (focus?.trim()) await this.rpc.call('thread/inject_items', {
        threadId: this.id, items: [injection('本次上下文压缩请重点保留以下内容\n' + focus.trim())],
      });
      if (this.turn !== current) return;
      if (this.cancelled || this.failed) return this.finish();
      // 注入期间还没有压缩命令。应答为空对象，通知可能先于应答，拒绝不能被提前到达的成功覆盖。
      if (this.history.full) throw fault('ENGINE_UNAVAILABLE', HISTORY_FULL);
      const command: ManualCompact = { accepted: false, prior: this.history.position };
      this.manual = command;
      await this.rpc.call('thread/compact/start', { threadId: this.id }, undefined, msg => {
        if (this.turn !== current) return;
        if (!msg || msg.error) { this.manual = undefined; return; }
        command.accepted = true;
        if (command.end) this.complete(command.end.status, command.end.error);
      });
    };
    void run().catch(e => { if (this.turn === current) this.finish('failed', e); });
  }

  async request(method: string, p: Json) {
    const allow = this.sessionSpec.persistence !== 'ephemeral' && !!this.turn && !this.cancelled && (!p.turnId || p.turnId === this.turnId);
    const yes = allow && !this.sessionSpec.launch.textOnly;
    switch (method) {
      case SR.commandApproval: return { decision: yes && p.command ? 'accept' : 'decline' };
      case SR.fileApproval: return { decision: yes && this.files.has(p.itemId) ? 'accept' : 'decline' };
      case SR.permissionsApproval: return { permissions: yes ? p.permissions ?? {} : {}, scope: 'turn' };
      case SR.legacyExecApproval:
      case SR.legacyPatchApproval: return { decision: yes && this.sessionSpec.policy.approveLegacyPatch ? 'approved' : 'denied' };
      case SR.userInput: {
        const questions: Json[] = p.questions ?? [];
        if (!allow || questions.some(q => q.isSecret)) return { answers: {} };
        this.watch('tool');
        const reply = await this.bridge.ask({ kind: 'question', questions: questions.map(q => ({
          header: q.header, question: q.question, options: q.options ?? [],
        })) }, p.itemId);
        return { answers: reply.kind === 'answer' ? Object.fromEntries(questions.map(q => [q.id,
          { answers: reply.answers[q.question] ? [reply.answers[q.question]] : [] }])) : {} };
      }
      case SR.elicitation:
        if (p._meta?.codex_approval_kind === 'mcp_tool_call') {
          const name = p._meta.tool_name;
          const id = 'mcp__' + p.serverName + '__' + name;
          const approved = p.serverName === 'cosyee' ? allow && this.bridge.permits(name) :
            allow && this.bridge.permitsExternal(id, p.serverName);
          return { action: approved ? 'accept' : 'decline',
            content: null, _meta: null };
        }
        return { content: null, _meta: null, ...(allow ? await this.bridge.elicit(p) : { action: 'decline' }) };
      default: throw fault('UNSUPPORTED', '未知反向请求');
    }
  }

  update(method: string, p: Json) {
    if (p.threadId != null && p.threadId !== this.native?.id) return;
    const id = p.turnId ?? p.turn?.id;
    const compactItem = (method === N.itemStarted || method === N.itemCompleted) && p.item?.type === 'contextCompaction';
    const reused = compactItem && this.history.item(p.item.id);
    const candidate = this.manual?.item;
    if (compactItem && !this.manual?.end && candidate?.id && p.item.id === candidate.id && id && id !== candidate.turnId) {
      // 已绑定后又看到另一轮使用同一条目号，缺轮号的完成通知也不再可信。
      candidate.linked = false;
    }
    const completed = method === N.turnCompleted;
    const previous = completed || id !== this.turnId ? this.history.turn(id, completed) : undefined;
    if (this.history.full && !this.historyWarning) {
      this.historyWarning = true;
      try { this.ctx.log('warn', HISTORY_FULL); } catch { /* 日志失败不影响普通输入 */ }
    }
    if (method === N.threadTokenUsage && p.tokenUsage?.last) {
      const u = p.tokenUsage;
      const mapped = !!id && this.turnIds.has(id);
      const current = !!this.turn && id === this.turnId;
      if (mapped && !current) {
        this.lateTokens(u, id!);
        if (this.turn) return;
        this.rememberTotal(u);
        return;
      }
      if (!this.turn) {
        this.rememberTotal(u);
        return;
      }
    }
    if (this.opening || this.closing && !this.turn) return;
    if (method === N.threadClosed) { this.gone(fault('ENGINE_UNAVAILABLE', 'Codex 线程已关闭')); return; }
    if (method === N.turnStarted && previous?.ended) return;
    if (!this.turn && method === N.turnStarted && id && id !== this.turnId && id !== this.lastId &&
        !this.turnIds.has(id) && !this.history.full) {
      this.reset(undefined, true);
    }
    if (!this.turn || id && id === this.lastId) {
      if (method === N.threadTokenUsage && p.tokenUsage?.last && id && this.turnIds.has(id)) this.lateTokens(p.tokenUsage, id);
      return;
    }
    if (id && this.turnId && id !== this.turnId) {
      if (method === N.threadTokenUsage && p.tokenUsage?.last && this.turnIds.has(id)) this.lateTokens(p.tokenUsage, id);
      return;
    }
    if (this.compacting) {
      const command = this.manual;
      if (!command || command.end !== undefined) return;
      if (this.history.full) {
        const error = fault('ENGINE_UNAVAILABLE', HISTORY_FULL).error;
        if (command.accepted) this.complete('failed', error);
        else command.end = { status: 'failed', error };
        return;
      }
      if (id != null && (typeof id !== 'string' || !id)) return;
      if (p.turn?.id != null && p.turn.id !== id) return;
      if (id && !this.turnId) {
        // 命令前的任何证据都排除此轮。孤立终态也封住本次命令内后到的同轮重放。
        if (previous && (previous.order <= command.prior || previous.ended)) return;
        // 部分通知序列先给条目。只有明确同轮的后续通知才能确认，已经结束的回合不再中断。
        if (command.item?.turnId === id && (completed || method === N.threadTokenUsage || method === N.error)) {
          this.accept(id, completed);
        }
      }
      if (method === N.turnStarted || method === N.turnCompleted) {
        if (!id) return;
        if (command.item && command.item.turnId !== id && method === N.turnStarted) command.item = undefined;
        if (Array.isArray(p.turn?.items) && p.turn.items.some((v: Json) =>
          v?.type === 'userMessage' || v?.type === 'agentMessage')) command.ordinary = true;
      }
      if (method === N.agentMessageDelta) command.ordinary = true;
      if (method === N.itemStarted || method === N.itemCompleted) {
        if (compactItem) return this.compactItem(command, id, p.item, method === N.itemCompleted, reused);
        if (p.item?.type === 'userMessage' || p.item?.type === 'agentMessage') command.ordinary = true;
      }
    }
    if (method === N.turnStarted) {
      this.accept(id);
      if (id && id === this.turnId && Array.isArray(p.turn?.items)) {
        for (const item of p.turn.items) if (item.type === 'userMessage') this.enter(item);
      }
      return;
    }
    if (!this.turnId) return;
    // 缺 started 的旧流也要记住，避免插话后迟到的 started 重开同一条目。
    if ((method === N.agentMessageDelta || method === N.reasoningSummaryDelta || method === N.reasoningTextDelta) &&
        typeof p.itemId === 'string' && this.seenItems.size < 4096) this.seenItems.add(p.itemId);
    switch (method) {
      case N.agentMessageDelta:
        this.delta.set(p.itemId, (this.delta.get(p.itemId) ?? '') + p.delta);
        this.frame({ type: 'textDelta', text: p.delta, itemId: p.itemId, synthetic: !id || !!p.error });
        break;
      case N.reasoningSummaryDelta:
      case N.reasoningTextDelta: this.frame({ type: 'thinkingDelta', text: p.delta, itemId: p.itemId, synthetic: !id || !!p.error }); break;
      case N.commandOutputDelta:
        this.output.set(p.itemId, ((this.output.get(p.itemId) ?? '') + p.delta).slice(-32768));
        break;
      case N.fileChangePatchUpdated:
        if (parseChanges(p.changes).length) this.files.add(p.itemId);
        break;
      case N.mcpProgress: break;
      case N.itemStarted:
      case N.itemCompleted: {
        const item = p.item;
        if (id === this.turnId && !this.compacting && !this.cancelled && !this.failed) {
          if (item.type === 'userMessage') this.enter(item);
          // completed 和迟到的重复 started 都不能给插话建立新水位。
          else if (typeof item.id === 'string' && item.id && this.seenItems.size < 4096 && !this.seenItems.has(item.id)) {
            this.seenItems.add(item.id);
            if (method === N.itemStarted && !item.error && !item.isSynthetic && item.source !== 'userShell' &&
                ['agentMessage', 'reasoning', 'commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'imageView'].includes(item.type)) {
              this.emit({ kind: 'assistant.started', data: { assistantId: item.id } });
            }
          }
        }
        this.item(item, method === N.itemCompleted, !id || !!item.error || !!item.isSynthetic);
        break;
      }
      case N.threadTokenUsage: this.tokens(p.tokenUsage); break;
      case N.error:
        if (!p.willRetry) this.failed = rpcError(p.error ?? {}).error;
        break;
      case N.turnCompleted: {
        const status = p.turn.status;
        const error = p.turn.error || status === 'failed' ? rpcError(p.turn.error ?? {}).error : undefined;
        if (this.manual && !this.manual.accepted) this.manual.end = { status, error };
        else this.complete(status, error);
        return;
      }
      default: return;
    }
    this.watch();
  }

  private complete(status: string, error?: EngineError) {
    if (status === 'interrupted') this.cancelled = !this.failed;
    this.failed ??= error;
    if (this.manual && !this.cancelled) {
      const { item, ordinary } = this.manual;
      const done = item?.done || (item?.linked && item.byId);
      if (ordinary || !done || item?.failed || status !== 'completed') {
        this.failed ??= fault('ENGINE_UNAVAILABLE', '压缩未完成').error;
      }
    }
    this.manual = undefined;
    this.finish(status);
  }

  private resolveWindow(measured: unknown): ContextWindowResult {
    const catalog = this.catalog.find(m => m.id === this.model)?.contextWindow;
    const next = resolveContextWindow({ measured: typeof measured === 'number' ? measured : null, catalog, model: this.model });
    this.lastWindow = preferContextWindow(this.lastWindow, next);
    return this.lastWindow;
  }

  private tokens(u: Json) {
    if (!u?.last) return;
    const { last, total } = u;
    const win = this.resolveWindow(u.modelContextWindow);
    this.contextUpdate(last.totalTokens ?? null, win.tokens, win.source);
    if (total && this.total && total.totalTokens === this.total.totalTokens && total.inputTokens === this.total.inputTokens) return;
    const delta = (key: string) => {
      const prev = this.total?.[key];
      return Number.isFinite(prev) && total?.[key] >= prev && total.totalTokens > this.total?.totalTokens ?
        total[key] - prev : last[key] ?? null;
    };
    const raw = delta('inputTokens'), cacheRead = delta('cachedInputTokens'), output = delta('outputTokens');
    const input = raw == null ? null : Math.max(0, raw - (cacheRead ?? 0));
    const reasoning = delta('reasoningOutputTokens');
    this.total = total;
    this.usage({ requestId: ['codex', this.id, this.turnId, total?.totalTokens ?? this.turn?.turnId].join(':'),
      input, output, cacheRead, cacheWrite: null, reasoning, final: true });
    this.frame({ type: 'usage', input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: 0,
      contextUsed: last.totalTokens ?? 0, contextWindow: win.source === 'measured' ? win.tokens ?? 0 : 0 });
  }

  private rememberTotal(u: Json) {
    const { last, total } = u;
    const stale = this.total && total && Number.isFinite(total.totalTokens) && Number.isFinite(this.total.totalTokens) &&
      total.totalTokens < this.total.totalTokens;
    if (stale) return;
    this.total = total;
    const win = this.resolveWindow(u.modelContextWindow);
    this.contextUpdate(last.totalTokens ?? null, win.tokens, win.source);
  }

  private lateTokens(u: Json, nativeId: string) {
    const info = this.turnIds.get(nativeId);
    if (!info) return;
    const { last, total } = u;
    const raw = last.inputTokens ?? null;
    const cacheRead = last.cachedInputTokens ?? null;
    const output = last.outputTokens ?? null;
    const input = raw == null ? null : Math.max(0, raw - (cacheRead ?? 0));
    const reasoning = last.reasoningOutputTokens ?? null;
    this.usage({ requestId: ['codex', this.id, nativeId, total?.totalTokens ?? last.totalTokens ?? info.turnId].join(':'),
      turnId: info.turnId, input, output, cacheRead, cacheWrite: null, reasoning, final: true }, info.scope);
  }

  private compactItem(command: ManualCompact, turnId: string | undefined, item: Json, done: boolean, reused: boolean) {
    const id = typeof item.id === 'string' && item.id ? item.id : undefined;
    const failed = ['failed', 'declined'].includes(item.status) || !!item.error;
    const seen = command.item;
    if (!seen) {
      // 旧 CLI 可能只发 completed。此时必须已有 turn/started，条目也必须明确属于该轮。
      if (done && (!this.turnId || turnId !== this.turnId)) return;
      if (!this.turnId && (!turnId || !id)) return;
      command.item = { turnId: this.turnId ?? turnId!, id, linked: !!turnId && !!id && !reused, done, failed };
      return;
    }
    // 缺少 turnId 时只认此前已明确绑定到本轮的同一条目。重复 started 不能撤销 completed。
    if (turnId ? turnId !== seen.turnId : !seen.linked || !id) return;
    if (seen.id && id !== seen.id) return;
    seen.failed ||= failed;
    if (turnId) seen.done ||= done;
    else seen.byId ||= done;
    if (!this.turnId && done) this.accept(seen.turnId);
  }

  private enter(item: Json) {
    const key = item.clientId ?? item.id;
    const messageIds = this.inputIds.get(key);
    if (!messageIds || item.isSynthetic || item.error || item.status === 'failed') return;
    this.inputIds.delete(key);
    this.emit({ kind: 'input.entered', data: { messageIds } });
  }

  private item(item: Json, done: boolean, synthetic: boolean) {
    const { id, type, action } = item;
    const failed = ['failed', 'declined'].includes(item.status) || !!item.error;
    const tool = (key: string, name: string, input: Json, output = '') => {
      if (!this.activeTools.has(key) || type === 'webSearch') this.frame({ type: 'toolStart', id: key, name, input, itemId: id,
        synthetic: synthetic || item.source === 'userShell' || (done && !this.activeTools.has(key)) });
      if (done) this.frame({ type: 'toolEnd', id: key, output, isError: failed || !!item.exitCode });
    };
    switch (type) {
      case 'contextCompaction':
        if (!failed) this.frame(done ? { type: 'compactEnd' } : { type: 'compactStart' });
        this.emit({ kind: 'compaction', data: { trigger: 'auto', phase: failed ? 'failed' : done ? 'done' : 'running' } });
        break;
      case 'agentMessage':
        if (done) {
          const sent = this.delta.get(id) ?? '';
          this.delta.delete(id);
          if (typeof item.text === 'string' && item.text.length > sent.length && item.text.startsWith(sent)) {
            this.frame({ type: 'textDelta', text: item.text.slice(sent.length), itemId: id, synthetic: synthetic || failed });
          }
        }
        break;
      case 'commandExecution': {
        const { name, command } = unwrapShellCommand(item.command ?? '');
        tool(id, type, { command, shell: name }, item.aggregatedOutput ?? this.output.get(id));
        if (done) this.output.delete(id);
        // 完成通知先于结果钩子到达
        if (done && Number.isInteger(item.exitCode)) this.exits.set(id, item.exitCode);
        break;
      }
      case 'fileChange': {
        const changes = parseChanges(item.changes);
        if (changes.length) this.files.add(id);
        changes.forEach((c, i) => tool(changes.length > 1 ? id + ':' + i : id, type, fileToolShape([c]).input, item.status));
        break;
      }
      case 'mcpToolCall': tool(id, 'mcp__' + item.server + '__' + item.tool, item.arguments ?? {}, mcpOutput(item)); break;
      case 'webSearch': tool(id, type, action?.type === 'openPage' || action?.type === 'findInPage' ?
        { url: action.url, prompt: action.pattern } : { query: item.query || action?.query }); break;
      case 'imageView': tool(id, type, { path: item.path }, '[图片]'); break;
    }
  }

  private async point(at: { anchor?: string; dropTurns: number }, missing?: () => void) {
    this.checkIdle();
    if (!at.dropTurns && !at.anchor) return;
    const cursors = new Set<string>();
    let previous: string | undefined;
    let index = 0;
    let target: { target: string; previous?: string } | undefined;
    // 有锚点时直接定位，运行时的回合数还包括手动压缩和自发轮。
    const tail: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Json = await this.rpc.call('thread/turns/list', { threadId: this.id, cursor, limit: 100,
        sortDirection: 'asc', itemsView: 'full' });
      for (const t of page.data) {
        if (!t.id || t.status === 'inProgress' || !Array.isArray(t.items) || (t.itemsView && t.itemsView !== 'full')) {
          throw fault('CONFLICT', '原生历史不可用');
        }
        if (t.items.some((v: Json) => v.type === 'userMessage')) {
          if (at.anchor === t.id) target = { target: t.id, previous };
          if (!at.anchor) tail[index++ % (at.dropTurns + 1)] = t.id;
        }
        previous = t.id;
      }
      if (page.nextCursor && (!page.data.length || cursors.has(page.nextCursor))) throw fault('CONFLICT', '原生历史分页异常');
      cursor = page.nextCursor;
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (target) return target;
    // 已完整读过历史，不是读不出来。
    if (at.anchor && missing) { missing(); return; }
    if (at.anchor || index < at.dropTurns) throw fault('CONFLICT', '无法对齐原生历史');
    return { target: tail[(index + 1) % (at.dropTurns + 1)], previous: tail[index % (at.dropTurns + 1)] };
  }

  async rewind(at: { anchor?: string; dropTurns: number }) {
    if (this.legacy) throw fault('UNSUPPORTED', '旧版线程不支持回退');
    const point = await this.point(at);
    if (!point) throw fault('INVALID_ARGUMENT', '缺少回退目标');
    const result = await this.rpc.call('thread/revert', { threadId: this.id, beforeTurnId: point.target });
    if (result.thread?.id !== this.id) throw fault('CONFLICT', '回退线程不匹配');
    this.total = undefined;
    this.turnIds.clear();
    this.lastWindow = null;
    this.contextUpdate(null, null);
    return this.native!;
  }

  async rewound(at: { anchor?: string; dropTurns: number }) {
    let gone = false;
    if (at.anchor) await this.point(at, () => { gone = true; });
    return gone;
  }

  async fork(at: { anchor?: string; dropTurns: number }) {
    const point = await this.point(at);
    if (point && !point.previous) throw fault('UNSUPPORTED', '第一轮之前不能分叉');
    const worker = await this.pool.open(this.spec.account, this.spec.cwd);
    try {
      const { thread } = await worker.call('thread/fork', { threadId: this.id, lastTurnId: point?.previous });
      if (!thread?.id || thread.id === this.id) throw fault('ENGINE_UNAVAILABLE', '分叉失败');
      return { kind: 'thread', id: thread.id };
    } finally { await worker.stop(); }
  }

  processInfo(): EngineProcessInfo | null {
    return this.lease?.processInfo() ?? null;
  }

  protected async release(force: boolean) {
    try {
      if (this.delegateStop) await this.delegateStop;
      if (!this.lease) return;
      if (this.delegateForceRelease) {
        force = true;
        if (this.native && this.rpc.listeners.get(this.id) === this) {
          this.rpc.listeners.delete(this.id);
        }
      } else if (this.native && this.rpc.listeners.get(this.id) === this) {
        this.rpc.listeners.delete(this.id);
        if (!this.rpc.closed && (this.sessionSpec.launch.pool === 'task' || this.sessionSpec.persistence === 'ephemeral')) {
          await this.rpc.call('thread/unsubscribe', { threadId: this.id }, 5000).catch(() => { force = true; });
        }
      }
      // release(true) 只停止接收新租约，现有租户正常归还后才停进程。
      if (this.history && !this.rpc.closed && !saveHistory(this.rpc, this.history)) force = true;
      await this.lease.release(force);
    } finally { this.cleanup(); }
  }
}

export function abortCodexDelegate(live: unknown): void {
  if (live instanceof CodexSession) live.cancelDelegate();
}

export function createCodexDriver(ctx: DriverContext, opts: CodexOptions = {}): EngineDriver {
  const pool = new CodexPool(ctx, opts.cli, opts.idleMs, opts.directKey);
  opts.onPool?.(pool);
  type Catalog = { at: number; list: Promise<EngineModel[]>; ready?: EngineModel[]; waiters: Set<Waiter<EngineModel[]>> };
  const catalog = new Map<string, Catalog>();
  let modelTicket = 0;
  const latestModelTicket = new Map<string, number>();
  const invalidateCatalog = (id?: string) => {
    if (id) {
      latestModelTicket.set(id, ++modelTicket);
      catalog.delete(id);
    } else {
      modelTicket++;
      latestModelTicket.clear();
      catalog.clear();
    }
  };
  pool.onInvalidate = invalidateCatalog;
  const starting = new Map<AbortController, { account: string; done: Promise<void> }>();
  const releasing = new Map<string | undefined, Promise<void>>();
  const sessions = new Map<CodexSession, string>();
  const writers = new Map<string, CodexSession>();
  const probe = async <T>(a: DriverAccount, fn: (rpc: Lease['rpc']) => Promise<T>, signal?: AbortSignal) => {
    if (releasing.has(undefined) || releasing.has(a.accountId)) throw cancelled();
    const lease = await pool.acquire(a, ctx.workDir, 'probe', signal);
    try { return await fn(lease.rpc); } finally { await lease.release(); }
  };
  async function drain(id?: string) {
    const closing: Promise<void>[] = [];
    for (const [controller, entry] of starting) {
      if (id && entry.account !== id) continue;
      controller.abort(cancelled());
      closing.push(entry.done);
    }
    for (const [session, account] of sessions) if (!id || account === id) closing.push(session.close());
    try { await Promise.all(closing); }
    finally {
      invalidateCatalog(id);
      await pool.release(id);
    }
  }
  function release(id?: string) {
    const active = releasing.get(undefined) ?? releasing.get(id);
    if (active) return active;
    const task = drain(id).finally(() => releasing.delete(id));
    releasing.set(id, task);
    return task;
  }
  return {
    async probe() {
      try { return { available: true, cliVersion: (await locate(ctx, 'codex', opts.cli)).version }; }
      catch { return { available: false, reason: '未安装 Codex' }; }
    },
    async models(a, o) {
      const hit = !o?.fresh ? catalog.get(a.accountId) : undefined;
      if (hit && Date.now() - hit.at < 60000) return hit.list;
      const ticket = ++modelTicket;
      latestModelTicket.set(a.accountId, ticket);
      const entry: Catalog = { at: Date.now(), list: probe(a, models), waiters: new Set() };
      catalog.set(a.accountId, entry);
      try {
        const ready = await entry.list;
        if (latestModelTicket.get(a.accountId) === ticket) {
          entry.at = Date.now();
          entry.ready = ready;
          catalog.set(a.accountId, entry);
        } else if (catalog.get(a.accountId) === entry) {
          catalog.delete(a.accountId);
        }
        for (const waiter of entry.waiters) waiter.resolve(ready);
        return ready;
      } catch (e) {
        if (catalog.get(a.accountId) === entry) catalog.delete(a.accountId);
        for (const waiter of entry.waiters) waiter.reject(e);
        throw e;
      }
    },
    async quota(a, { signal } = {}) {
      const rawAccGen = await ctx.host.call('accountGeneration', {}, { signal }).catch(() => null);
      const accountGen = typeof rawAccGen === 'number' && Number.isInteger(rawAccGen) ? rawAccGen : undefined;
      return probe(a, async rpc => {
        const { account } = await rpc.call('account/read', { refreshToken: false }, undefined, undefined, signal);
        if (account?.type === 'apiKey') return null;
        const raw = await rpc.call('account/rateLimits/read', {}, undefined, undefined, signal);
        signal?.throwIfAborted();
        void ctx.host.call('observeRateLimits', accountGen !== undefined ? { raw, generation: accountGen } : raw).catch(() => {});
        return limits(raw);
      }, signal);
    },
    async inspect(a, op, signal) {
      if (op === 'account') {
        return probe(a, async rpc => parseAccount(await rpc.call('account/read', { refreshToken: false }, undefined, undefined, signal)), signal);
      }
      if (op === 'rateLimits') {
        return probe(a, async rpc => {
          const { account } = await rpc.call('account/read', { refreshToken: false }, undefined, undefined, signal);
          if (account?.type === 'apiKey') return null;
          return rpc.call('account/rateLimits/read', {}, undefined, undefined, signal);
        }, signal);
      }
      throw fault('UNSUPPORTED', '不支持该探测操作');
    },
    async inventory(_a, { resources }) {
      validate('codex', resources, resources.tools.only?.length === 0);
      return inventory(ctx, 'codex', resources);
    },
    async start(spec, emit) {
      validate('codex', spec.resources, spec.spec.persistence === 'ephemeral');
      const account = spec.account.accountId;
      if (releasing.has(undefined) || releasing.has(account)) throw cancelled();
      const attempt = currentStartSignal();
      const controller = new AbortController();
      const signal = attempt ? AbortSignal.any([attempt, controller.signal]) : controller.signal;
      let finish!: () => void;
      starting.set(controller, { account, done: new Promise(resolve => { finish = resolve; }) });
      try {
        const cached = catalog.get(account);
        const list = cached ? cached.ready ?? await waitFor(cached.waiters, signal) : [];
        checkCancelled(signal);
        let writer: string | undefined;
        const claim = (id: string) => {
          const key = account + ':' + id;
          if (writers.has(key)) throw fault('CONFLICT', '线程正忙');
          writers.set(key, session);
          writer = key;
        };
        const session = new CodexSession(ctx, { ...spec }, emit, pool, list, opts.limits, () => {
          sessions.delete(session);
          if (writer && writers.get(writer) === session) writers.delete(writer);
        });
        if (spec.native) claim(spec.native.id);
        try {
          await session.open(signal, claim);
          checkCancelled(signal);
          sessions.set(session, account);
          return session;
        } catch (e) { return await session.failStart(e); }
      } finally {
        starting.delete(controller);
        finish();
      }
    },
    release, dispose: () => release(),
  };
}
