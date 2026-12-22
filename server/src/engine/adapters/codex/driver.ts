import path from 'node:path';
import { contextWindowOf, type EngineModel } from '@cosyee/shared';
import { N, SR } from '../../../delegate/codexProtocol.js';
import { fault, type DriverAccount, type DriverCompactOptions, type DriverContext, type DriverInventory, type DriverMessage,
  type DriverPatch, type DriverStart, type EngineDriver } from '../../contract.js';
import { currentStartSignal } from '../../shared/startScope.js';
import { caller, codexNativeHidden, expand, imageBlock, instructions, inventory, validate, type Emit } from './common/resources.js';
import { cancelled, checkCancelled, locate, rpcError, waitFor, type Cli, type Json, type Waiter } from './common/rpc.js';
import { Session, type Limits, type Prompt } from './common/session.js';
import { shorten } from '../../shared/toolOutput.js';
import { fileToolShape, mcpOutput, parseChanges, unwrapShellCommand } from './items.js';
import { CodexPool, limits, models, textConfig } from './pool.js';

export interface CodexOptions { cli?: Cli; limits?: Limits; idleMs?: number }
type Lease = Awaited<ReturnType<CodexPool['acquire']>>;

// 按窗口比例取，小窗口模型的压缩线不会超过窗口。
const compactLimit = (win: number) => Math.floor(win * 0.9);

function configFor(spec: DriverStart, url: string) {
  const config: Json = {
    'shell_environment_policy.set.COSYEE_SESSION_ID': spec.sessionId,
    'shell_environment_policy.set.COSYEE_BROWSER_CALLER': caller(spec.sessionId),
  };
  if (spec.kind === 'delegate') config['shell_environment_policy.set.COSYEE_TASK_ID'] = spec.sessionId;
  const win = contextWindowOf(spec.model ?? '');
  if (win) {
    config.model_auto_compact_token_limit = compactLimit(win);
    config.model_auto_compact_token_limit_scope = 'total';
  }
  const policy = spec.resources.tools;
  if (spec.ephemeral) return { ...config, ...textConfig };
  if (policy.only) {
    if (codexNativeHidden(policy, 'exec_command')) config['features.shell_tool'] = false;
    if (codexNativeHidden(policy, 'view_image')) config['features.view_image'] = false;
    if (codexNativeHidden(policy, 'web_search')) config.web_search = 'disabled';
    if (codexNativeHidden(policy, 'spawn_agent')) config['features.multi_agent_v2.disable_native_tools'] = true;
  }
  if (url) config['mcp_servers.cosyee'] = { url, tool_timeout_sec: 1800, default_tools_approval_mode: 'approve' };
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
    };
  }
  return config;
}

async function input(spec: DriverStart, messages: DriverMessage[]) {
  const items: Json[] = [];
  for (const m of messages) {
    for (const block of await expand(spec, m.content)) {
      if (block.type !== 'image') {
        const text = block.type === 'file' ? '@"' + block.path + '"' : block.text;
        items.push({ type: 'text', text, text_elements: [] });
        for (const match of text.matchAll(/@"([^"]+\.(?:png|jpe?g|gif|webp))"/gi)) {
          items.push({ type: 'localImage', path: path.resolve(spec.cwd, match[1]) });
        }
      } else if (block.path && spec.kind !== 'delegate') {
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

class CodexSession extends Session {
  private lease?: Lease;
  private get rpc() { return this.lease!.rpc; }
  private get id() { return this.native!.id; }
  private turnId?: string;
  private lastId?: string;
  private turnIds = new Map<string, { turnId: string; scope: 'main' | 'compaction' }>();
  private interruptSent = false;
  private opening = true;
  private legacy = false;
  private delta = new Set<string>();
  private output = new Map<string, string>();
  private files = new Set<string>();
  private exits = new Map<string, number>();
  private total?: Json;
  private compactItem = false;
  private external: DriverInventory = { tools: [], mcp: [] };

  constructor(ctx: DriverContext, spec: DriverStart, emit: Emit, private pool: CodexPool, private catalog: EngineModel[],
    limits: Limits | undefined, private cleanup: () => void) {
    super('codex', ctx, spec, emit, limits);
    if (spec.model) { const win = contextWindowOf(spec.model); if (win) this.compactAt = compactLimit(win); }
  }

  async open(signal: AbortSignal, claim: (id: string) => void) {
    const spec = this.spec;
    const purpose = spec.ephemeral ? 'text' : spec.kind === 'delegate' ? 'delegate' : 'chat';
    const resume = spec.native?.id;
    await this.bridge.listen();
    this.lease = await this.pool.acquire(spec.account, spec.cwd, purpose, signal);
    const hooks = await this.hooks(signal);
    checkCancelled(signal);
    const params = {
      threadId: spec.native?.id, cwd: spec.cwd, model: spec.model, developerInstructions: instructions(spec),
      config: { ...configFor(spec, this.bridge.url), ...hooks }, ...(spec.ephemeral ? { ephemeral: true, environments: [], sandbox: 'read-only' } : {}),
    };
    // resume 的累计用量会早于响应到达。只接收基线，绝不重放历史消息。
    if (resume) {
      if (this.rpc.listeners.has(resume)) throw fault('CONFLICT', '线程正忙');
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
      this.rpc.listeners.set(thread.id, this);
    }
    this.model = model || spec.model || this.model;
    this.legacy = thread?.historyMode === 'legacy';
    this.bind(thread?.id);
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

  private async discover(signal: AbortSignal) {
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
          this.external.tools.push({ id, name, category: 'other', source: 'mcp', server: server.name, visible: true });
          toolIds.push(id);
        }
        this.external.mcp.push({ name: server.name, state: 'connected', source: 'session', toolIds });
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
    const textOnly = this.spec.ephemeral;
    const requested = this.spec.effort;
    const effort = requested && (!entry || entry.efforts.includes(requested)) ? requested : entry?.defaultEffort ?? entry?.efforts[0];
    if (!textOnly && normal.length && this.spec.kind === 'chat') {
      const reminders = await this.reminders();
      if (reminders.length) hidden.unshift({ messageId: 'cosyee-hidden:' + t.turnId, source: 'system',
        content: reminders.map(text => ({ type: 'text', text })) });
    }
    this.checkIdle();
    this.reset(t);
    this.model = model;
    this.effort = effort;
    this.emit({ kind: 'settings', data: { model, effort } });
    try {
      if (hidden.length && normal.length) {
        const items = hidden.flatMap(m => m.content.flatMap(c => c.type === 'text' ? [injection(c.text)] : []));
        try { await this.rpc.call('thread/inject_items', { threadId: this.id, items }); }
        catch { blocks = [...await input(this.spec, hidden), ...blocks]; }
      }
      if (this.turn !== t) return;
      if (this.cancelled) return this.finish();
      const { turn } = await this.rpc.call('turn/start', {
        threadId: this.id, cwd: this.spec.cwd, input: blocks, model, effort,
        clientUserMessageId: (normal[0] ?? hidden[0]).messageId,
        approvalPolicy: textOnly || this.bridge.unattended ? 'never' : 'untrusted', approvalsReviewer: 'user',
        sandboxPolicy: textOnly ? { type: 'readOnly', networkAccess: false } :
          { type: this.bridge.readOnly ? 'readOnly' : 'dangerFullAccess' },
        ...(textOnly ? { environments: [] } : {}),
      });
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

  private reset(prompt?: Prompt, spontaneous = false) {
    this.lastId = this.turnId;
    this.turnId = undefined;
    this.interruptSent = false;
    this.delta.clear();
    this.files.clear();
    this.output.clear();
    this.exits.clear();
    this.compactItem = false;
    this.begin(prompt, spontaneous);
  }

  private accept(id: string) {
    if (this.turnId) return;
    this.turnId = id;
    if (id && this.turn) {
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
      this.cancel();
    }
  }

  async steer(m: DriverMessage) {
    const expectedTurnId = this.turnId;
    if (!this.turn || !expectedTurnId || this.compacting || this.cancelled) throw fault('CONFLICT', '没有可插话的回合');
    const blocks = await input(this.spec, [m]);
    await this.rpc.call('turn/steer', { threadId: this.id, expectedTurnId, input: blocks, clientUserMessageId: m.messageId });
    this.emit({ kind: 'steer.consumed', data: { messageId: m.messageId } });
  }

  protected override waitForId() { return this.compacting && !this.turnId; }

  protected cancel() {
    if (!this.turnId || this.interruptSent) return;
    this.interruptSent = true;
    void this.rpc.call('turn/interrupt', { threadId: this.id, turnId: this.turnId }, 5000).catch(() => {});
  }

  async compact({ focus, operationId }: DriverCompactOptions) {
    if (this.spec.ephemeral) throw fault('UNSUPPORTED', '文本会话不支持压缩');
    this.checkIdle();
    this.operation = operationId === undefined ? {} : { operationId };
    this.reset();
    const current = this.turn;
    const run = async () => {
      if (focus?.trim()) await this.rpc.call('thread/inject_items', {
        threadId: this.id, items: [injection('本次上下文压缩请重点保留以下内容\n' + focus.trim())],
      });
      if (this.turn !== current) return;
      if (this.cancelled) return this.finish();
      await this.rpc.call('thread/compact/start', { threadId: this.id });
    };
    void run().catch(e => { if (this.turn === current) this.finish('failed', e); });
  }

  async request(method: string, p: Json) {
    const allow = !this.spec.ephemeral && !!this.turn && !this.cancelled && (!p.turnId || p.turnId === this.turnId);
    const yes = allow && !this.bridge.readOnly;
    switch (method) {
      case SR.commandApproval: return { decision: yes && p.command ? 'accept' : 'decline' };
      case SR.fileApproval: return { decision: yes && this.files.has(p.itemId) ? 'accept' : 'decline' };
      case SR.permissionsApproval: return { permissions: yes ? p.permissions ?? {} : {}, scope: 'turn' };
      case SR.legacyExecApproval:
      case SR.legacyPatchApproval: return { decision: yes && this.spec.kind === 'delegate' ? 'approved' : 'denied' };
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
          const approved = p.serverName === 'cosyee' ? allow && this.bridge.permits(name) :
            yes && this.bridge.permitsExternal('mcp__' + p.serverName + '__' + name, p.serverName);
          return { action: approved ? 'accept' : 'decline',
            content: null, _meta: null };
        }
        return { content: null, _meta: null, ...(allow ? await this.bridge.elicit(p) : { action: 'decline' }) };
      default: throw fault('UNSUPPORTED', '未知反向请求');
    }
  }

  update(method: string, p: Json) {
    const id = p.turnId ?? p.turn?.id;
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
    if (!this.turn && method === N.turnStarted && id && id !== this.turnId && id !== this.lastId) this.reset(undefined, true);
    if (!this.turn || id && id === this.lastId) {
      if (method === N.threadTokenUsage && p.tokenUsage?.last && id && this.turnIds.has(id)) this.lateTokens(p.tokenUsage, id);
      return;
    }
    if (id && this.turnId && id !== this.turnId) {
      if (method === N.threadTokenUsage && p.tokenUsage?.last && this.turnIds.has(id)) this.lateTokens(p.tokenUsage, id);
      return;
    }
    if (method === N.turnStarted) { this.accept(id); return; }
    if (!this.turnId) return;
    switch (method) {
      case N.agentMessageDelta:
      case N.planDelta:
        this.delta.add(p.itemId);
        this.frame({ type: 'textDelta', text: p.delta });
        break;
      case N.reasoningSummaryDelta:
      case N.reasoningTextDelta: this.frame({ type: 'thinkingDelta', text: p.delta }); break;
      case N.turnPlanUpdated:
        this.frame({ type: 'toolStart', id: 'plan-' + id, name: 'TodoWrite', input: { todos: p.plan?.map((s: Json) =>
          ({ content: s.step, status: s.status === 'inProgress' ? 'in_progress' : s.status })) } });
        this.frame({ type: 'toolEnd', id: 'plan-' + id, output: p.explanation ?? '', isError: false });
        break;
      case N.commandOutputDelta:
        this.output.set(p.itemId, ((this.output.get(p.itemId) ?? '') + p.delta).slice(-32768));
        break;
      case N.fileChangePatchUpdated:
        if (parseChanges(p.changes).length) this.files.add(p.itemId);
        break;
      case N.mcpProgress: break;
      case N.itemStarted:
      case N.itemCompleted: this.item(p.item, method === N.itemCompleted); break;
      case N.threadTokenUsage: this.tokens(p.tokenUsage); break;
      case N.error:
        if (!p.willRetry) this.failed = rpcError(p.error ?? {}).error;
        break;
      case N.turnCompleted:
        if (p.turn.status === 'interrupted') this.cancelled = !this.failed;
        if (p.turn.error || p.turn.status === 'failed') this.failed ??= rpcError(p.turn.error ?? {}).error;
        if (this.compacting && !this.cancelled && (!this.compactItem || p.turn.status !== 'completed')) {
          this.failed ??= fault('ENGINE_UNAVAILABLE', '压缩未完成').error;
        }
        this.finish(p.turn.status);
        return;
      default: return;
    }
    this.watch();
  }

  private tokens(u: Json) {
    if (!u?.last) return;
    const { last, total } = u;
    this.contextUpdate(last.totalTokens ?? null, u.modelContextWindow ?? null);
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
      contextUsed: last.totalTokens ?? 0, contextWindow: u.modelContextWindow ?? 0 });
  }

  private rememberTotal(u: Json) {
    const { last, total } = u;
    const stale = this.total && total && Number.isFinite(total.totalTokens) && Number.isFinite(this.total.totalTokens) &&
      total.totalTokens < this.total.totalTokens;
    if (stale) return;
    this.total = total;
    this.contextUpdate(last.totalTokens ?? null, u.modelContextWindow ?? null);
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

  private item(item: Json, done: boolean) {
    const { id, type, action } = item;
    const failed = ['failed', 'declined'].includes(item.status) || !!item.error;
    const tool = (key: string, name: string, input: Json, output = '') => {
      if (!this.activeTools.has(key) || type === 'webSearch') this.frame({ type: 'toolStart', id: key, name, input });
      if (done) this.frame({ type: 'toolEnd', id: key, output, isError: failed || !!item.exitCode });
    };
    switch (type) {
      case 'contextCompaction':
        if (this.compacting) this.compactItem = done && !failed;
        else {
          if (!failed) this.frame(done ? { type: 'compactEnd' } : { type: 'compactStart' });
          this.emit({ kind: 'compaction', data: { trigger: 'auto', phase: failed ? 'failed' : done ? 'done' : 'running' } });
        }
        break;
      case 'agentMessage':
      case 'plan':
        if (done && !this.delta.has(id) && item.text) this.frame({ type: 'textDelta', text: item.text });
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

  private async point(at: { anchor?: string; dropTurns: number }) {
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
    this.contextUpdate(null, null);
    return this.native!;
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

  protected async release(force: boolean) {
    try {
      if (!this.lease) return;
      if (this.native && this.rpc.listeners.get(this.id) === this) {
        this.rpc.listeners.delete(this.id);
        if (!this.rpc.closed && (this.spec.kind === 'delegate' || this.spec.ephemeral)) {
          await this.rpc.call('thread/unsubscribe', { threadId: this.id }, 5000).catch(() => { force = true; });
        }
      }
      await this.lease.release(force);
    } finally { this.cleanup(); }
  }
}

export function createCodexDriver(ctx: DriverContext, opts: CodexOptions = {}): EngineDriver {
  const pool = new CodexPool(ctx, opts.cli, opts.idleMs);
  type Catalog = { at: number; list: Promise<EngineModel[]>; ready?: EngineModel[]; waiters: Set<Waiter<EngineModel[]>> };
  const catalog = new Map<string, Catalog>();
  const starting = new Map<AbortController, { account: string; done: Promise<void> }>();
  const releasing = new Map<string | undefined, Promise<void>>();
  const sessions = new Map<CodexSession, string>();
  const writers = new Map<string, CodexSession>();
  const probe = async <T>(a: DriverAccount, fn: (rpc: Lease['rpc']) => Promise<T>) => {
    if (releasing.has(undefined) || releasing.has(a.accountId)) throw cancelled();
    const lease = await pool.acquire(a, ctx.workDir, 'probe');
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
      if (id) catalog.delete(id);
      else catalog.clear();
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
    async models(a) {
      const hit = catalog.get(a.accountId);
      if (hit && Date.now() - hit.at < 60000) return hit.list;
      const entry: Catalog = { at: Date.now(), list: probe(a, models), waiters: new Set() };
      catalog.set(a.accountId, entry);
      try {
        entry.ready = await entry.list;
        for (const waiter of entry.waiters) waiter.resolve(entry.ready);
        return entry.ready;
      } catch (e) {
        if (catalog.get(a.accountId) === entry) catalog.delete(a.accountId);
        for (const waiter of entry.waiters) waiter.reject(e);
        throw e;
      }
    },
    async quota(a) {
      const hit = pool.rates.get(a.accountId);
      if (hit && Date.now() - hit.at < 60000) return hit.windows;
      return probe(a, async rpc => {
        const { account } = await rpc.call('account/read', { refreshToken: false });
        if (account?.type === 'apiKey') return null;
        const windows = limits(await rpc.call('account/rateLimits/read', {}));
        if (windows) pool.rates.set(a.accountId, { windows, at: Date.now() });
        return windows;
      });
    },
    async inventory(_a, { resources }) {
      validate('codex', resources, resources.tools.only?.length === 0);
      return inventory(ctx, 'codex', resources);
    },
    async start(spec, emit) {
      validate('codex', spec.resources, spec.ephemeral);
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
        } catch (e) { await session.close(); throw e; }
      } finally {
        starting.delete(controller);
        finish();
      }
    },
    release, dispose: () => release(),
  };
}
