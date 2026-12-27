import { randomUUID } from 'node:crypto';
import {
  ENGINE_CONTRACT_VERSION, REQUIRED_CAPS, applyEngineEvent, createEngineSessionState,
  isLockedTool,
  type AccountRef, type CapabilityOps, type ConfigureResult, type ConfigureSession, type EgressInfo,
  type EngineAccountInfo, type EngineDescriptor, type EngineEvent, type EngineEventMap, type EngineMcpInfo,
  type EngineMessage, type EngineModel, type EngineReply, type EngineSessionInfo, type EngineSessionState,
  type EngineSkillInfo, type EngineToolInfo, type EngineTurnEnd, type EngineTurnEventKind, type EventCursor, type HistoryPage,
  type HistoryQuery, type OpenSession, type ResourcePolicy, type SendResult, type ToolCategory,
} from '@cosyee/shared';
import {
  EngineFault, fault, type Engine, type EngineAdapter, type EngineRegistry, type EngineSession, type RegistryChange, type ResourceScope,
} from '../contract.js';
import type { ConformanceFixture, ModelRequest, ScriptStep } from '../conformance/fixture.js';
import { blockEditForReadOnly, toolAllowed, type EffectiveToolPolicy } from '../resources/tools.js';
import { buildSessionSpec } from '../spec.js';
import { installFixtureProfile } from './specFixture.js';

type MockCap = 'steer' | 'ask' | 'plan' | 'background' | 'quota' | 'effort' | 'images';
const defaults: MockCap[] = ['steer', 'ask', 'plan', 'background', 'quota', 'effort', 'images'];
const machine = 'test-machine';
const type = 'scripted';
const unavailableAccount: AccountRef = { machine, type, accountId: 'disabled' };
// 模拟注册只取适配器的描述信息，所有回合仍由内存剧本驱动。
type MockAdapter = Pick<EngineAdapter, 'type' | 'label' | 'icon'>;

function mergePolicy(base: ResourcePolicy, patch?: ResourcePolicy): ResourcePolicy {
  const next: ResourcePolicy = {
    tools: patch?.tools ?? base.tools,
    skills: { ...base.skills, ...patch?.skills },
    mcp: patch?.mcp ?? base.mcp,
  };
  if (patch && 'readOnly' in patch) {
    if (patch.readOnly !== undefined) next.readOnly = patch.readOnly;
  } else if (base.readOnly !== undefined) {
    next.readOnly = base.readOnly;
  }
  return next;
}

class MockEngine implements Engine {
  readonly type: string;
  private readonly accountList: EngineAccountInfo[];
  readonly machine = machine;
  readonly sessions = new Map<string, MockSession>();
  readonly scripts: ScriptStep[][] = [];
  readonly released = new Set<string>();
  readonly catalog: EngineModel[];
  egress: EgressInfo = { mode: 'direct', state: 'ok' };
  request: ModelRequest | null = null;
  private resources: ResourcePolicy = {};
  private disposed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly adapter: MockAdapter, readonly caps: MockCap[], readonly eventLimit: number,
    readonly notify: (change: RegistryChange) => void,
    private readonly onUnregister: () => void,
  ) {
    this.type = adapter.type;
    installFixtureProfile(this.type);
    this.accountList = ['first', 'second', unavailableAccount.accountId].map((id, i) => ({
      ref: { machine, type: this.type, accountId: id }, label: id, isDefault: i === 0,
      state: id === unavailableAccount.accountId ? 'disabled' : 'ready',
    }));
    this.catalog = ['small', 'large'].map((id, i) => ({
      id, label: id, isDefault: i === 0, images: caps.includes('images'),
      efforts: caps.includes('effort') ? ['low', 'high'] : [],
      defaultEffort: caps.includes('effort') ? 'low' : undefined,
    }));
  }

  check() {
    if (this.disposed) throw fault('ENGINE_UNAVAILABLE', '引擎已销毁');
  }

  online() {
    this.check();
    if (this.closing) throw fault('ENGINE_UNAVAILABLE', '引擎正在注销');
    if (this.egress.state !== 'ok') throw fault('EGRESS_BLOCKED', '出口未放行');
  }

  async describe(): Promise<EngineDescriptor> {
    this.check();
    return {
      type: this.type, machine, label: this.adapter.label, icon: this.adapter.icon,
      available: true, contractVersion: ENGINE_CONTRACT_VERSION,
      capabilities: [...REQUIRED_CAPS, ...this.caps].map((id) => ({ id, version: 1 })),
    };
  }

  async accounts() {
    this.check();
    return structuredClone(this.accountList);
  }

  resolve(ref = this.accountList[0].ref) {
    const found = this.accountList.find((a) => a.ref.accountId === ref.accountId);
    if (ref.machine !== machine || ref.type !== this.type || !found) {
      throw fault('ACCOUNT_NOT_FOUND', '指定账号不存在');
    }
    if (found.state !== 'ready') throw fault('ACCOUNT_UNAVAILABLE', '指定账号不可用');
    return { ...found.ref };
  }

  async models(o?: { account?: AccountRef }) {
    this.online();
    this.resolve(o?.account);
    return structuredClone(this.catalog);
  }

  async quota(ref?: AccountRef) {
    this.online();
    const account = this.resolve(ref);
    return this.caps.includes('quota')
      ? { account, windows: [{ id: 'day', label: '当日', usedPercent: null }], asOf: Date.now() }
      : null;
  }

  async policy() {
    this.check();
    return structuredClone(this.resources);
  }

  async setPolicy(policy: ResourcePolicy) {
    this.check();
    this.resources = structuredClone(policy);
  }

  session(id: string) {
    this.check();
    const session = this.sessions.get(id);
    if (!session) throw fault('SESSION_NOT_FOUND', '会话不存在');
    return session;
  }

  inventory(scope: ResourceScope) {
    this.check();
    const s = scope.sessionId ? this.session(scope.sessionId) : undefined;
    if (!s) this.resolve(scope.account);
    const { ephemeral, unattended, resources } = s?.options ?? {};
    const policy = mergePolicy(ephemeral ? {} : this.resources, resources);
    const toolPolicy: EffectiveToolPolicy = { ...policy.tools };
    if (unattended) toolPolicy.unattended = true;
    if (ephemeral) toolPolicy.only ??= [];
    const spec = buildSessionSpec({
      engine: this.type,
      mode: s?.options.kind ?? 'chat',
      cwd: s?.options.cwd ?? scope.cwd ?? '',
      account: { type: this.type, machine: this.machine, accountId: '' },
      unattended,
      ephemeral,
      toolPolicy: policy.tools,
      readOnly: policy.readOnly,
      tuning: policy.tuning,
    });
    const readOnlyBlocked = blockEditForReadOnly(policy.readOnly, spec);
    const tools: EngineToolInfo[] = [];
    const add = (name: string, category: ToolCategory, server?: string) => {
      const enabled = !(readOnlyBlocked && category === 'edit')
        && toolAllowed(toolPolicy, name, category, isLockedTool(name, this.type));
      tools.push({
        id: name, name, category, server, source: server ? 'mcp' : 'builtin',
        enabled, visible: s?.live ? enabled : null,
      });
    };
    add('Read', 'read');
    add('Edit', 'edit');
    add('Shell', 'shell');
    if (this.caps.includes('ask')) add('AskUserQuestion', 'ask');
    if (this.caps.includes('plan')) add('ExitPlanMode', 'plan');
    const mcp: EngineMcpInfo[] = [];
    const servers = new Set(ephemeral ? [] : ['example']);
    for (const spec of policy.mcp?.add ?? []) servers.add(spec.name);
    for (const name of policy.mcp?.remove ?? []) servers.delete(name);
    for (const name of servers) {
      const id = 'mcp__' + name + '__lookup';
      add(id, 'read', name);
      mcp.push({ name, source: name === 'example' ? 'project' : 'session', state: 'connected', toolIds: [id] });
    }
    const skills: EngineSkillInfo[] = ['review', 'explain'].map((id, i) => ({
      id, name: id, source: i ? 'user' : 'project',
      mode: policy.skills?.[id] ?? (ephemeral ? 'off' : 'on'),
    }));
    return { tools, skills, mcp };
  }

  async tools(scope: ResourceScope) { return this.inventory(scope).tools; }
  async skills(scope: ResourceScope) { return this.inventory(scope).skills; }
  async mcp(scope: ResourceScope) { return this.inventory(scope).mcp; }

  async open(o: OpenSession) {
    this.online();
    const id = o.sessionId ?? randomUUID();
    if (this.sessions.has(id)) throw fault('CONFLICT', '会话已存在');
    if (!o.cwd || !id) throw fault('INVALID_ARGUMENT', '缺少工作目录或会话编号');
    const model = this.catalog.find((m) => m.id === (o.model ?? this.catalog[0].id));
    if (!model) throw fault('MODEL_UNAVAILABLE', '模型不可用');
    if (o.effort !== undefined && !model.efforts.includes(o.effort)) {
      throw fault(model.efforts.length ? 'INVALID_ARGUMENT' : 'UNSUPPORTED', '不支持该思考强度');
    }
    const account = this.resolve(o.account);
    const spec = buildSessionSpec({
      engine: this.type,
      mode: o.kind ?? 'chat',
      sessionId: id,
      cwd: o.cwd,
      account,
      unattended: o.unattended,
      ephemeral: o.ephemeral,
      toolPolicy: o.resources?.tools,
      readOnly: o.resources?.readOnly,
      tuning: o.resources?.tuning,
    });
    const session = new MockSession(this, id, {
      ...structuredClone(o),
      account,
      model: model.id,
      effort: o.effort ?? model.defaultEffort,
      unattended: !spec.policy.interactive,
      ephemeral: spec.persistence === 'ephemeral',
    });
    this.sessions.set(id, session);
    session.changed();
    return session;
  }

  unregister(): Promise<void> {
    // 先缓存 Promise 再进入 close，监听者重入注销时也能拿到同一个 Promise。
    return this.closing ??= Promise.resolve().then(() => this.closeSessions());
  }

  private async closeSessions() {
    // close 会移除临时会话，保留这一批句柄，全部收尾后再统一失效。
    const sessions = [...this.sessions.values()];
    await Promise.all(sessions.filter((s) => s.live).map((s) => s.close()));
    for (const session of sessions) session.invalidate();
    this.sessions.clear();
    this.scripts.length = 0;
    this.released.clear();
    this.request = null;
    this.disposed = true;
    this.onUnregister();
  }
}

type Options = OpenSession & { account: AccountRef; model: string };
type HistoryRow = { type: string; uuid: string; message: { role: string; content: unknown }; meta?: EngineMessage['meta'] };
type Turn = NonNullable<HistoryPage['turns']>[number];

class MockSession implements EngineSession {
  readonly machine = machine;
  live = false;
  private invalid?: 'SESSION_CLOSED' | 'SESSION_NOT_FOUND';
  private readonly createdAt = Date.now();
  private activeAt = this.createdAt;
  private readonly epoch = randomUUID();
  private seq = 0;
  private revision = 0;
  private mirror: EngineSessionState;
  private readonly buffer: EngineEvent[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly seen = new Set<string>();
  private readonly rows: HistoryRow[] = [];
  private readonly turns: { start: number; turn: Turn }[] = [];
  private readonly details = new Map<string, unknown>();
  private steps: ScriptStep[] = [];
  private position = 0;
  private text?: string;
  private messageCount = 0;
  private request?: ModelRequest;
  private task?: string;
  private draining?: () => void;
  beforeClose?: () => Promise<void>;

  constructor(readonly engine: MockEngine, readonly sessionId: string, readonly options: Options) {
    this.mirror = createEngineSessionState({
      settings: { model: options.model, effort: options.effort ?? null, revision: 0 },
      egress: engine.egress,
    });
  }

  private check() {
    if (this.invalid) throw fault(this.invalid, this.invalid === 'SESSION_CLOSED' ? '引擎已注销' : '会话已删除');
    this.engine.check();
  }

  describe(): EngineSessionInfo {
    this.check();
    const { account, cwd, kind, parent, title, model, effort, ephemeral } = this.options;
    return structuredClone({
      sessionId: this.sessionId, account, cwd, kind: kind ?? 'chat', parent, title, model, effort,
      status: this.mirror.status, createdAt: this.createdAt, lastActiveAt: this.activeAt,
      resumable: !ephemeral, epoch: this.epoch, lastSeq: this.seq, egress: this.mirror.egress,
    });
  }

  changed() {
    if (!this.options.ephemeral) this.engine.notify({ kind: 'session', machine, info: this.describe() });
  }

  async info() { return this.describe(); }

  state() {
    this.check();
    return structuredClone(this.mirror);
  }

  private emit<K extends keyof EngineEventMap>(
    kind: K, data: EngineEventMap[K], ...ids: K extends EngineTurnEventKind ? [turnId: string] : []
  ) {
    const turnId = ids[0] ?? this.mirror.turn?.turnId;
    const event = {
      v: 1, sessionId: this.sessionId, epoch: this.epoch, seq: ++this.seq, ts: Date.now(), turnId, kind, data,
    } as EngineEvent;
    this.activeAt = event.ts;
    this.mirror = applyEngineEvent(this.mirror, event);
    this.buffer[(event.seq - 1) % this.engine.eventLimit] = event;
    if (kind === 'message') this.messageCount++;
    for (const notify of this.listeners) notify();
  }

  private snapshot(): EngineEvent {
    const turnId = this.mirror.turn?.turnId;
    const turnMessages: unknown[] = [];
    if (turnId) {
      for (let i = this.seq - this.buffer.length; i < this.seq; i++) {
        const e = this.buffer[i % this.engine.eventLimit];
        if (e.kind === 'message' && e.turnId === turnId) turnMessages.push(e.data);
      }
    }
    return {
      v: 1, sessionId: this.sessionId, epoch: this.epoch, seq: this.seq, ts: Date.now(), turnId,
      kind: 'snapshot', data: {
        state: this.mirror, turnMessages, truncated: !!turnId && turnMessages.length < this.messageCount,
        historyVersion: this.version(),
      },
    };
  }

  async *events(after?: EventCursor, { signal }: { signal?: AbortSignal } = {}): AsyncIterable<EngineEvent> {
    this.check();
    let seq = after?.epoch === this.epoch ? after.seq : -1;
    while (!signal?.aborted && (!this.invalid || seq < this.seq)) {
      // seq 是已读水位。恰好在最旧一条之前时，仍然可以完整补发。
      if (!Number.isSafeInteger(seq) || seq < this.seq - this.buffer.length || seq > this.seq) {
        seq = this.seq;
        yield structuredClone(this.snapshot());
      } else if (seq < this.seq) {
        yield structuredClone(this.buffer[seq++ % this.engine.eventLimit]);
      } else {
        await new Promise<void>((resolve) => {
          const wake = () => {
            signal?.removeEventListener('abort', wake);
            this.listeners.delete(wake);
            resolve();
          };
          this.listeners.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
      }
    }
  }

  async warm() {
    this.check();
    this.engine.online();
    if (!this.live) {
      this.live = true;
      this.emit('status', { status: 'idle' });
      this.changed();
    }
  }

  private user(message: EngineMessage, mode: 'start' | 'next') {
    const { messageId: id, content, meta, source = 'user' } = message;
    const text = content.map((c) => c.type === 'text' ? c.text : c.path ?? '').join('');
    this.emit('message', { type: 'cosyee_user', id, text, content, meta, source, mode, at: Date.now() });
    if (!this.options.ephemeral) this.rows.push({ type: 'user', uuid: id, message: { role: 'user', content }, meta });
  }

  private begin(message?: EngineMessage) {
    this.live = true;
    const turn = {
      turnId: randomUUID(), startedAt: Date.now(), startedBy: message ? 'message' as const : 'engine' as const,
      messageIds: message ? [message.messageId] : [],
    };
    this.steps = this.engine.scripts.shift() ?? [];
    this.position = this.messageCount = 0;
    this.text = undefined;
    if (!this.options.ephemeral) this.turns.push({ start: this.rows.length, turn });
    this.emit('turn.start', turn, turn.turnId);
    this.emit('status', { status: 'running' });
    if (message) this.user(message, 'start');
    const { tools, skills } = this.engine.inventory(this);
    const { systemPrompt = '', model, effort } = this.options;
    this.request = {
      tools: tools.filter((t) => t.visible).map((t) => t.name),
      skills: skills.filter((s) => s.mode === 'on' || (s.mode === 'user-invocable-only'
        && message?.content.some((c) => c.type === 'text' && c.text.split(/\s+/)[0] === '/' + s.name)))
        .map((s) => s.name),
      systemPrompt, model, effort, messages: message ? [message] : [],
    };
    this.engine.request = this.request;
    this.emit('usage', {
      requestId: randomUUID(), scope: 'main', at: Date.now(), model,
      input: null, output: null, cacheRead: null, cacheWrite: null,
    });
    this.emit('context', { asOf: Date.now(), usedTokens: null, windowTokens: null, percent: null, estimated: false });
    this.changed();
    return turn.turnId;
  }

  private frame(role: 'user' | 'assistant', block: Record<string, unknown>) {
    const row = { type: role, uuid: randomUUID(), message: { role, content: [block] } };
    this.emit('message', row);
    if (!this.options.ephemeral) this.rows.push(row);
  }

  /** 所有终态只走这里。清除当前回合后，迟到的放行、答复或中断都无法再收尾。 */
  private finish(end: EngineTurnEnd) {
    if (!this.mirror.turn) return;
    for (const r of this.mirror.requests) {
      this.emit('request.closed', { requestId: r.requestId, reason: 'interrupted' });
    }
    this.emit('turn.end', { text: this.text, ...end }, this.mirror.turn.turnId);
    if (!this.options.ephemeral) this.turns.at(-1)!.turn = this.mirror.lastTurn!;
    this.emit('status', { status: 'idle', error: end.error });
    this.steps = [];
    this.request = undefined;
    if (this.mirror.settings.revision !== this.revision) this.settings();
    this.draining?.();
    this.changed();
  }

  private background(state: 'running' | 'done' | 'stopped') {
    if (this.task && this.engine.caps.includes('background')) {
      this.emit('background', { tasks: [{ taskId: this.task, state }] });
    }
    if (state !== 'running') this.task = undefined;
  }

  private dequeue(id: string) {
    const items = this.mirror.queue;
    const item = items.find((m) => m.messageId === id);
    if (item) this.emit('queue', { items: items.filter((m) => m.messageId !== id) });
    return item;
  }

  release(id: string) {
    const step = this.steps[this.position];
    if (step?.kind === 'gate' && step.id === id) this.advance();
  }

  /** 暂停点只保存剧本位置。没有轮询、睡眠或悬空的剧本 Promise。 */
  advance() {
    while (this.live && (this.mirror.turn || !this.draining) && this.engine.egress.state === 'ok') {
      if (!this.mirror.turn) {
        if (this.task) {
          this.background('done');
          this.begin();
        } else if (this.mirror.queue.length) {
          this.begin(this.dequeue(this.mirror.queue[0].messageId));
        } else return;
      }
      if (this.mirror.requests.length) return;
      const step = this.steps[this.position++] ?? { kind: 'end' };
      switch (step.kind) {
        case 'gate':
          if (!this.engine.released.delete(step.id)) {
            this.position--;
            return;
          }
          break;
        case 'text':
          this.text = step.text;
          this.frame('assistant', { type: 'text', text: step.text });
          break;
        case 'tool': {
          const id = randomUUID();
          const { name, input = {}, result } = step;
          const allowed = this.request!.tools.includes(name)
            && this.engine.inventory(this).tools.some((t) => t.name === name && t.enabled);
          const content = allowed ? result : '工具已禁用';
          this.emit('phase', { phase: 'tool', toolUseId: id });
          this.frame('assistant', { type: 'tool_use', id, name, input });
          this.frame('user', { type: 'tool_result', tool_use_id: id, content, is_error: !allowed });
          if (!this.options.ephemeral) this.details.set(id, { name, input, content });
          this.emit('phase', { phase: null });
          break;
        }
        case 'question':
        case 'plan': {
          const category = step.kind === 'question' ? 'ask' : 'plan';
          if (!this.engine.inventory(this).tools.some((t) => t.category === category && t.enabled)) {
            this.finish({ outcome: 'error', error: fault('UNSUPPORTED', '交互工具不可用').error });
            return;
          }
          this.emit('request', { ...step, at: Date.now(), requestId: randomUUID() });
          return;
        }
        case 'background':
          this.task = step.taskId;
          this.background('running');
          break;
        case 'fail':
          this.finish({ outcome: 'error', error: fault(step.code, '模型请求失败', {
            retryAt: step.retryAt, retryable: step.retryAt !== undefined,
          }).error });
          return;
        case 'crash': {
          const error = fault('ENGINE_UNAVAILABLE', '引擎异常退出').error;
          this.finish({ outcome: 'error', error });
          this.exit('crashed', error);
          return;
        }
        case 'end':
          this.finish({ outcome: 'ok' });
          break;
      }
    }
  }

  async send(input: EngineMessage): Promise<SendResult> {
    this.check();
    const { messageId, mode = 'queue' } = input;
    if (this.seen.has(messageId)) return { state: 'duplicate' };
    this.engine.online();
    if (this.draining) throw fault('SESSION_CLOSED', '会话正在关闭');
    if (!messageId || !input.content.length) throw fault('INVALID_ARGUMENT', '缺少消息编号或内容');
    if ((mode === 'steer' && !this.engine.caps.includes('steer'))
      || (input.content.some((c) => c.type === 'image') && !this.engine.caps.includes('images'))) {
      throw fault('UNSUPPORTED', '不支持该消息类型或发送方式');
    }
    const message = structuredClone(input);
    this.seen.add(messageId);
    if (this.mirror.turn) {
      if (mode === 'queue') {
        this.emit('queue', { items: [...this.mirror.queue, { ...message, mode, at: Date.now() }] });
        return { state: 'queued' };
      }
      if (mode === 'steer') {
        this.user(message, 'next');
        this.request!.messages.push(message);
        this.engine.request = this.request!;
        return { state: 'steered', turnId: this.mirror.turn.turnId };
      }
      this.finish({ outcome: 'interrupted' });
    }
    const turnId = this.begin(message);
    this.advance();
    return { state: 'started', turnId };
  }

  async unqueue(id: string) {
    this.check();
    return !!this.dequeue(id);
  }

  async sendNow(id: string): Promise<SendResult> {
    this.check();
    this.engine.online();
    if (this.draining) throw fault('SESSION_CLOSED', '会话正在关闭');
    const item = this.dequeue(id);
    if (!item) throw fault('INVALID_ARGUMENT', '消息不在队列中');
    this.finish({ outcome: 'interrupted' });
    const turnId = this.begin(item);
    this.advance();
    return { state: 'started', turnId };
  }

  async interrupt(o?: { turnId?: string }) {
    this.check();
    if (!this.mirror.turn || (o?.turnId !== undefined && o.turnId !== this.mirror.turn.turnId)) return false;
    this.finish({ outcome: 'interrupted' });
    this.advance();
    return true;
  }

  async reply(id: string, reply: EngineReply) {
    this.check();
    const r = this.mirror.requests.find((r) => r.requestId === id);
    if (!r) return { ok: false, reason: 'stale' };
    const valid = r.kind === 'question' ? ['answer', 'skip'] : ['approve', 'revise'];
    if (!valid.includes(reply.kind)) return { ok: false, reason: 'invalid' };
    this.emit('request.closed', { requestId: id, reason: 'answered' });
    this.advance();
    return { ok: true };
  }

  private settings() {
    this.emit('settings', { model: this.options.model, effort: this.options.effort ?? null, revision: this.revision });
  }

  async configure(patch: ConfigureSession): Promise<ConfigureResult> {
    this.check();
    const p = structuredClone(patch);
    const fields: ConfigureResult['fields'] = {};
    const effective = this.mirror.turn ? 'next-turn' : 'now';
    const o = this.options;
    if (p.model !== undefined) {
      const model = this.engine.catalog.find((m) => m.id === p.model);
      if (model) {
        o.model = model.id;
        fields.model = { effective, actual: o.model };
      } else fields.model = { effective, error: fault('MODEL_UNAVAILABLE', '模型不可用').error };
    }
    if (p.effort !== undefined) {
      const model = this.engine.catalog.find((m) => m.id === o.model)!;
      const effort = p.effort ?? model.defaultEffort;
      if (effort && model.efforts.includes(effort)) {
        o.effort = effort;
        fields.effort = { effective, actual: effort };
      } else {
        const code = model.efforts.length ? 'INVALID_ARGUMENT' : 'UNSUPPORTED';
        fields.effort = { effective, error: fault(code, '不支持该思考强度').error };
      }
    }
    if (p.account) {
      try {
        this.engine.online();
        const ref = this.engine.resolve(p.account);
        if (this.mirror.turn) throw fault('CONFLICT', '运行中不能换账号');
        o.account = ref;
        fields.account = { effective, actual: ref.accountId };
      } catch (e) {
        if (!(e instanceof EngineFault)) throw e;
        fields.account = { effective, error: e.error };
      }
    }
    if (p.resources) {
      o.resources = mergePolicy(o.resources ?? {}, p.resources);
      for (const key of ['tools', 'skills', 'mcp'] as const) {
        if (p.resources[key]) fields[key] = { effective, enforced: true };
      }
    }
    for (const key of ['systemPrompt', 'title'] as const) {
      if (p[key] === undefined) continue;
      o[key] = p[key];
      fields[key] = { effective: key === 'title' ? 'now' : effective, actual: p[key] };
    }
    if (Object.values(fields).some((f) => !f.error)) {
      this.revision++;
      if (!this.mirror.turn) this.settings();
      this.changed();
    }
    return { revision: this.revision, fields };
  }

  private version() {
    return this.rows.length + '-' + this.turns.length + (this.turns.at(-1)?.turn.outcome ?? '');
  }

  async history(q: HistoryQuery = {}): Promise<HistoryPage> {
    this.check();
    const version = this.version();
    if (q.since === version && !q.locate && q.before === undefined) return { version, unchanged: true, entries: [] };
    const end = Math.min(this.rows.length, Math.max(0, (q.before ?? Infinity) - 1));
    let endTurn = this.turns.length;
    while (endTurn && this.turns[endTurn - 1].start >= end) endTurn--;
    let startTurn = endTurn;
    if (q.locate) {
      const index = this.rows.findIndex(({ uuid, message }, i) => i < end && (uuid === q.locate ||
        (Array.isArray(message.content) && message.content.some((b) => b.type === 'tool_use' && b.id === q.locate))));
      if (index < 0) return { version, entries: [] };
      while (startTurn && this.turns[startTurn - 1].start > index) startTurn--;
      startTurn = Math.max(0, startTurn - 1);
    } else if (typeof q.turns === 'number') {
      startTurn = Math.max(0, endTurn - Math.max(1, q.turns));
    } else if (!q.turns && q.limit) {
      while (startTurn && this.turns[startTurn - 1].start >= end - q.limit) startTurn--;
      if (startTurn === endTurn && startTurn) startTurn--;
    } else startTurn = 0;
    const start = Math.min(end, this.turns[startTurn]?.start ?? 0);
    return structuredClone({
      version, entries: this.rows.slice(start, end), hasMore: start > 0,
      range: {
        startLine: start < end ? start + 1 : 0, endLine: start < end ? end : 0, startTurn, endTurn,
        totalEntries: this.rows.length, totalTurns: this.turns.length,
      },
      turns: this.turns.slice(startTurn, endTurn).map((t) => t.turn),
    });
  }

  async toolDetail(id: string) {
    this.check();
    return structuredClone(this.details.get(id) ?? null);
  }

  async context() {
    this.check();
    return structuredClone(this.mirror.context);
  }

  async invoke<C extends keyof CapabilityOps, O extends keyof CapabilityOps[C]>(
    cap: C, op: O, payload: CapabilityOps[C][O] extends { in: infer I } ? I : never,
  ): Promise<CapabilityOps[C][O] extends { out: infer R } ? R : never>;
  async invoke(cap: string, op: string, payload: unknown): Promise<unknown> {
    this.check();
    if (cap === 'plan' && op === 'set' && this.engine.caps.includes('plan')) {
      this.emit('settings', { permissionMode: (payload as { on: boolean }).on ? 'plan' : 'auto' });
      return {};
    }
    if (cap === 'background' && op === 'stop' && this.engine.caps.includes('background')) {
      const ok = this.task === (payload as { taskId: string }).taskId;
      if (ok) this.background('stopped');
      return { ok };
    }
    throw fault('UNSUPPORTED', '引擎不支持该操作');
  }

  setEgress(egress: EgressInfo) {
    this.emit('egress', egress);
    if (egress.state !== 'ok' && this.live) {
      const error = fault('EGRESS_BLOCKED', '出口未放行').error;
      this.finish({ outcome: 'error', error });
      this.exit('egress', error);
    }
  }

  private exit(reason: string, error?: EngineTurnEnd['error']) {
    this.live = false;
    this.background('stopped');
    this.emit('closed', { reason, error, resumable: !this.options.ephemeral });
    this.changed();
    if (this.options.ephemeral) this.destroy();
  }

  async close(o?: { drain?: boolean }) {
    this.check();
    if (o?.drain && this.mirror.turn) {
      if (this.draining) throw fault('CONFLICT', '会话正在关闭');
      await new Promise<void>((resolve) => { this.draining = resolve; });
      this.draining = undefined;
      if (!this.live) return;
    }
    if (this.beforeClose) await this.beforeClose();
    if (!this.live && this.mirror.status === 'exited') return;
    this.finish({ outcome: 'interrupted' });
    this.exit('closed');
  }

  invalidate() {
    this.invalid = 'SESSION_CLOSED';
    for (const wake of this.listeners) wake();
  }

  destroy() {
    if (this.invalid) return;
    if (this.live) {
      this.finish({ outcome: 'interrupted' });
      this.live = false;
      this.emit('closed', { reason: 'closed', resumable: false });
    }
    this.invalid = 'SESSION_NOT_FOUND';
    this.engine.sessions.delete(this.sessionId);
    for (const wake of this.listeners) wake();
    if (!this.options.ephemeral) {
      this.engine.notify({ kind: 'session.removed', machine, sessionId: this.sessionId });
    }
  }

  async remove() {
    this.check();
    this.destroy();
  }
}

export function createMockFixture(
  { caps = defaults, eventLimit = 128 }: { caps?: MockCap[]; eventLimit?: number } = {},
): ConformanceFixture {
  if (!Number.isSafeInteger(eventLimit) || eventLimit < 1) throw fault('INVALID_ARGUMENT', '缓冲容量必须为正整数');
  const engines = new Map<string, MockEngine>();
  const watchers = new Set<(change: RegistryChange) => void>();
  let disposing: Promise<void> | undefined;
  const check = (target = machine) => {
    if (disposing) throw fault('ENGINE_UNAVAILABLE', '注册中心已销毁');
    if (target !== machine) throw fault('ENGINE_UNAVAILABLE', '机器不存在');
  };
  const notify = (change: RegistryChange) => {
    for (const watcher of watchers) watcher(structuredClone(change));
  };
  const current = (id = type) => {
    const engine = engines.get(id);
    if (!engine) throw fault('ENGINE_UNAVAILABLE', '引擎未注册');
    return engine;
  };
  const registry = {
    machine,
    register(adapter: MockAdapter) {
      check();
      if (engines.has(adapter.type)) throw fault('CONFLICT', '引擎已注册');
      // close 全部完成前保留类型占位，重复注册仍报 CONFLICT。
      const engine = new MockEngine(adapter, caps, eventLimit, notify, () => {
        engines.delete(engine.type);
        notify({ kind: 'engines', machine });
      });
      engines.set(engine.type, engine);
      notify({ kind: 'engines', machine });
      return () => engine.unregister();
    },
    async machines() { check(); return [machine]; },
    async list(target) {
      check(target);
      return Promise.all([...engines.values()].map((engine) => engine.describe()));
    },
    async get(id, target) {
      check(target);
      return current(id);
    },
    async session(id, target) {
      check(target);
      for (const engine of engines.values()) {
        if (engine.sessions.has(id)) return engine.session(id);
      }
      throw fault('SESSION_NOT_FOUND', '会话不存在');
    },
    async sessions(filter = {}, target) {
      check(target);
      const result: EngineSessionInfo[] = [];
      for (const engine of engines.values()) {
        if (filter.type && filter.type !== engine.type) continue;
        for (const session of engine.sessions.values()) {
          if (session.options.ephemeral || (filter.live && !session.live)) continue;
          const s = session.describe();
          if ((!filter.accountId || filter.accountId === s.account.accountId)
            && (!filter.cwd || filter.cwd === s.cwd) && (!filter.kind || filter.kind === s.kind)
            && (!filter.parentId || filter.parentId === s.parent?.sessionId)) result.push(s);
        }
      }
      return result;
    },
    watch(cb) {
      check();
      watchers.add(cb);
      return () => watchers.delete(cb);
    },
    dispose() {
      return disposing ??= Promise.all([...engines.values()].map((engine) => engine.unregister()))
        .then(() => watchers.clear());
    },
  } satisfies EngineRegistry;
  const adapter = { type, label: '模拟引擎', icon: 'test' };
  let unregister = registry.register(adapter);
  return {
    registry, type, cwd: '/mock/project', unavailableAccount: { ...unavailableAccount },
    script(steps) { current().scripts.push(structuredClone(steps)); },
    release(id) {
      const engine = current();
      engine.released.add(id);
      for (const session of engine.sessions.values()) session.release(id);
    },
    lastRequest: () => structuredClone(current().request),
    setEgress(state) {
      const engine = current();
      engine.egress = { mode: 'proxy', state };
      for (const session of engine.sessions.values()) session.setEgress(engine.egress);
    },
    holdClose(sessionId) {
      const session = current().session(sessionId);
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const resume = new Promise<void>((resolve) => { release = resolve; });
      session.beforeClose = () => {
        enter();
        return resume;
      };
      return { entered, release };
    },
    disposeEngine: () => unregister(),
    registerEngine() { unregister = registry.register(adapter); },
    dispose: () => registry.dispose(),
  };
}
