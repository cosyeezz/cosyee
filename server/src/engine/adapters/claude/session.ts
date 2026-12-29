import { appendHandoff, classifyBackgroundTask, HANDOFF_BLOCK, preferContextWindow, resolveContextWindow, type ConfigField, type ConfigFieldResult, type ContextWindowResult, type EngineBackgroundTask,
  type EngineContextUsage, type EngineModel, type EngineReply, type EngineTurnEnd, type EngineUsage, type ReplyResult } from '@cosyee/shared';
import { fault, notSent, toEngineError, type DriverCompactOptions, type DriverContext, type DriverEvent, type DriverMessage, type DriverPatch,
  type DriverSession, type DriverStart, type NativeSessionRef } from '../../contract.js';
import type { SessionSpec } from '../../spec.js';
import { PLAN_APPROVED_NOTE, sanitizeQuestions } from '../../shared/planReply.js';
import { launch, warn, type ClaudeCli } from './cli.js';
import { contextFrom, failure, modelsFrom, quotaFrom, usageFrom } from './protocol.js';
import { inventory, policy, sdkRequest, toolId, userFrame, type Json, type Policy } from './resources.js';
import { mainCalls, retireCalls, type BoundStart, type MainCalls } from '../../shared/mainCalls.js';
import { declaredReadOnly, PLAN_MCP_DENIED } from '../../resources/planMcp.js';
import { RECALL_TOOL, shorten } from '../../shared/toolOutput.js';
import { outputSlot } from './toolOutput.js';

type Emit = (event: DriverEvent) => void;

export interface ClaudeIdleOptions {
  idleMs?: number;
  probeIdleMs?: number;
  scheduler?: {
    upsertKeyed(job: {
      id: string; owner: `session:${string}`; title: string;
      group: 'session'; lane: 'memory'; cost: 'low';
      schedule: { kind: 'delay'; delayMs: number }; run(): void;
    }, key: string): string;
    unregister(id: string): void;
  };
  /** 宿主后台任务和委派，另加驱动自己追踪的 CLI 任务。 */
  hasBackground?(sessionId: string): boolean;
}

export class ClaudeSession implements DriverSession {
  native: NativeSessionRef | null;
  models: EngineModel[] = [];
  private cli!: ClaudeCli;
  private readonly sessionSpec: SessionSpec;
  private current: Policy;
  private boot!: Policy['defs'];
  private initTools?: string[];
  private hubSource?: { used: boolean };
  private turn?: { calls?: MainCalls; id: string; interrupted: boolean; text?: string; limit?: Json; compacted?: boolean };
  private lastContext: EngineContextUsage | null = null;
  private lastWindow: ContextWindowResult | null = null;
  /** 上一次 CLI get_settings 报告的实际模型；用于和下一次报告比对，避免别名与全名误判为切换模型 */
  private lastReportedModel?: string;
  /** 主代理正在流式输出的那次请求 */
  private streamed?: EngineUsage;
  private readonly cards = new Map<string, Json>();
  /** 已换成截短版的工具结果原文，等结果消息到了还给界面 */
  private readonly originals = new Map<string, string>();
  private readonly calls = new Map<string, { controller: AbortController; rpcId: unknown }>();
  private readonly steering = new Set<string>();
  private readonly tasks = new Map<string, EngineBackgroundTask>();
  private readonly taskTools = new Map<string, Json>();
  /** 子代理 assistant 消息里的 tool_use id，用于把 MCP 调用标记为 subagent。 */
  private readonly subagentTools = new Set<string>();
  private readonly usageOwners = new Map<string, Pick<EngineUsage, 'turnId' | 'scope' | 'toolUseId'>>();
  private timer?: NodeJS.Timeout;
  private idle?: () => void;
  private idleKey?: string;
  private probe = true;
  private draining?: () => void;
  private closing?: Promise<void>;
  private stopping = false;
  private waiting?: EngineTurnEnd;
  private exited = false;
  private terminal?: Extract<DriverEvent, { kind: 'exit' }>['data'];
  private replacing?: ClaudeCli;
  private compacting?: { trigger: 'manual' | 'auto'; operationId?: string };
  private rotating?: Promise<void>;
  private settingsRead = 0;
  private modelGeneration = 0;
  private reportedOverride?: string;
  private lastSkillOverrides?: Json;
  private planMode = false;
  private handoffNoted = false;
  private modeRequests = 0;
  private pendingNotes: string[] = [];
  private pendingCompact?: string;
  private compactDeferred = false;

  constructor(private ctx: DriverContext, readonly spec: DriverStart, private emit: Emit,
    private readonly idleOptions: ClaudeIdleOptions = {}) {
    this.native = spec.native ?? null;
    this.sessionSpec = spec.spec;
    this.current = policy(spec);
  }

  get launched() { return !!this.cli; }

  async open(compact = false) {
    const source = (this.spec as BoundStart)[mainCalls] ? { used: false } : undefined;
    this.hubSource = source;
    const cli = await launch(this.ctx, { ...this.spec, native: this.native ?? undefined }, compact,
      msg => { if (!source || this.hubSource === source) this.frame(msg); }, proc => {
        if (proc === this.cli && proc !== this.replacing) this.exit();
      }, proc => {
        if (proc === this.cli) this.end(this.stopping);
      });
    this.lastSkillOverrides = undefined;
    this.cli = cli;
    this.initTools = undefined;
    this.boot = this.current.defs;
    try {
      if (cli.setupError) throw cli.setupError;
      const init = await cli.request('initialize', {
        sdkMcpServers: this.current.defs.length ? ['cosyee'] : [],
        hooks: {
          PreToolUse: [{ hookCallbackIds: ['tool-policy'] }],
          PreCompact: [{ matcher: 'auto', hookCallbackIds: ['before-compact'] }],
          SessionStart: [{ matcher: 'compact', hookCallbackIds: ['after-compact'] }],
          UserPromptSubmit: [{ hookCallbackIds: ['prompt-context'] }],
          PostToolUse: [{ hookCallbackIds: ['tool-context'] }],
          PostToolBatch: [{ hookCallbackIds: ['tool-batch'] }],
        },
      });
      this.models = modelsFrom(init);
      if (this.reportedOverride !== undefined) {
        // 新进程按 spec.model 启动，上一进程自行切换的模型和它的窗口都作废；首次报告只作新基准。
        this.reportedOverride = undefined;
        this.lastReportedModel = undefined;
        this.emitModelChangedContext();
      }
      this.checkModel(this.spec.model, this.spec.effort);
      await this.restrictMcp();
      if (this.planMode) await this.plan(true);
      void cli.request('set_max_thinking_tokens', { thinking_display: 'summarized' }).catch(() => {});
      if (this.sessionSpec.visibility === 'sidebar') void this.refreshSettings();
      if (!compact) this.armIdle();
    } catch (error) {
      this.retireHub();
      await cli.stop().catch(() => cli.report('Claude 启动清理失败'));
      throw error;
    }
    return this;
  }

  private checkModel(id?: string, effort?: string | null) {
    const model = this.models.find(m => id ? m.id === id : m.isDefault);
    // 委派沿用主会话的模型写法，可能不在菜单里，由命令行校验。
    if (this.sessionSpec.launch.modelCheck === 'skip') return model;
    // 一次性调用允许 CLI 解析菜单外别名；已知模型仍校验强度。
    if (!model && this.sessionSpec.launch.modelCheck === 'alias') return;
    if (id && this.models.length && !model) throw fault('MODEL_UNAVAILABLE', '当前账号不支持所选模型');
    if (effort && model && !model.efforts.includes(effort)) throw fault('UNSUPPORTED', '当前模型不支持该思考强度');
    return model;
  }

  // --tools 只筛内置工具。外部服务没有整表白名单参数，先查出同服务其余工具，
  // 写入 deny 并回读实际上下文。无法确认时禁止发送首条消息。
  private async restrictMcp() {
    const { only, disableCategories } = this.spec.resources.tools;
    if (!only && this.sessionSpec.policy.interactive && !disableCategories?.length) return;
    const servers = Object.keys(this.current.servers).filter(name => name !== 'cosyee');
    if (!servers.length) return;
    const status = await this.cli.request('mcp_status');
    const { mcp } = inventory({}, status, this.current);
    const deny = new Set(this.current.deny);
    for (const name of servers) {
      const server = mcp.find(s => s.name === name);
      if (server?.state !== 'connected' || !server.toolIds.length) throw fault('UNSUPPORTED', '无法确认 MCP 工具白名单');
      for (const id of server.toolIds) if (!this.current.allows(id)) deny.add(id);
    }
    if (deny.size !== this.current.deny.length) {
      await this.cli.request('apply_flag_settings', { settings: { permissions: { deny: [...deny] } } });
    }
    const seen = inventory(await this.cli.request('get_context_usage'), status, this.current);
    if (seen.tools.some(t => !this.current.allows(t.id))) throw fault('UNSUPPORTED', 'Claude 未能隐藏白名单外工具');
  }

  async quota(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const cancel = () => { void this.close().catch(() => {}); };
    signal?.addEventListener('abort', cancel, { once: true });
    try { return quotaFrom(await this.cli.request('get_usage')); }
    finally { signal?.removeEventListener('abort', cancel); }
  }

  async inventory() {
    const [raw, status] = await Promise.all([
      this.cli.request('get_context_usage'), this.cli.request('mcp_status'),
    ]);
    return inventory(raw, status, this.current, this.initTools);
  }

  async context() {
    if (this.exited) return this.lastContext;
    const cli = this.cli, gen = this.modelGeneration;
    const raw = await cli.request('get_context_usage');
    if (cli !== this.cli || gen !== this.modelGeneration || this.exited) return this.lastContext;
    this.lastContext = contextFrom(raw);
    if (this.lastContext.windowTokens != null) {
      this.lastWindow = preferContextWindow(this.lastWindow, { tokens: this.lastContext.windowTokens, source: 'measured' });
    }
    return this.lastContext;
  }

  async rawContext(): Promise<Json | null> {
    if (this.exited) return null;
    const cli = this.cli, gen = this.modelGeneration;
    const raw = await cli.request('get_context_usage');
    if (cli !== this.cli || gen !== this.modelGeneration || this.exited) return raw;
    this.lastContext = contextFrom(raw);
    if (this.lastContext.windowTokens != null) {
      this.lastWindow = preferContextWindow(this.lastWindow, { tokens: this.lastContext.windowTokens, source: 'measured' });
    }
    return raw;
  }

  async mcpStatus(): Promise<Json> {
    if (this.exited) return {};
    return await this.cli.request('mcp_status');
  }

  async toggleMcp(serverName: string, enabled: boolean): Promise<Json> {
    if (this.exited) throw fault('SESSION_CLOSED', 'Claude 会话已关闭');
    return await this.cli.request('mcp_toggle', { serverName, enabled });
  }

  async rawSettings(background = false): Promise<Json | null> {
    if (this.exited) return null;
    // 自动采集只需技能状态，复用就绪/切换回读；主动刷新始终询问当前 CLI。
    if (background) return { effective: { skillOverrides: this.lastSkillOverrides } };
    const cli = this.cli, read = this.settingsRead;
    const result = await cli.request('get_settings');
    if (cli === this.cli && read === this.settingsRead) this.lastSkillOverrides = result.effective?.skillOverrides;
    return result;
  }

  async applyFlagSettings(settings: Json): Promise<Json> {
    if (this.exited) throw fault('SESSION_CLOSED', 'Claude 会话已关闭');
    const cli = this.cli, read = ++this.settingsRead;
    try {
      return await cli.request('apply_flag_settings', { settings });
    } catch (error) {
      this.emit({ kind: 'notice', data: { level: 'warn', message: '运行中同步设置失败，重启会话后生效' } });
      throw error;
    } finally {
      // 拒绝也会作废在途回读；只有最后一次操作负责重新确认状态。
      if (cli === this.cli && read === this.settingsRead && !this.stopping && !this.exited) await this.refreshSettings();
    }
  }

  /** 让命令行把标题写进自己的会话记录，命令行里续接时看到的名字才一致。 */
  async rename(title: string): Promise<void> {
    if (this.exited) throw fault('SESSION_CLOSED', 'Claude 会话已关闭');
    await this.cli.request('rename_session', { title, source: 'host', session_id: this.native?.id ?? this.spec.sessionId });
  }

  private begin(id: string, messageIds: string[]) {
    this.clearIdle();
    this.probe = false;
    this.turn = { id, interrupted: false };
    if (this.hubSource) this.hubSource.used = true;
    const data = { turnId: id, messageIds, anchor: messageIds[0],
      startedBy: messageIds.length ? 'message' as const : 'engine' as const, startedAt: Date.now() };
    this.emit({ kind: 'turn.start', data });
    const bind = (this.spec as BoundStart)[mainCalls];
    if (bind && this.turn?.id === id) this.turn.calls = bind(data);
  }

  private async prepare(messages: DriverMessage[]) {
    const model = this.checkModel(this.spec.model);
    const frame = await userFrame(messages, this.spec, model?.images !== false);
    const hasUser = messages.some(m => m.source === 'user');
    let noted = false;
    if (this.planMode && !this.handoffNoted) {
      let offset = 0;
      for (const message of messages) {
        let target = -1;
        if (message.source === 'user') {
          for (let i = 0; i < message.content.length; i++) {
            if (message.content[i].type === 'text') target = offset + i;
          }
        }
        offset += message.content.length;
        if (target >= 0) {
          const part = frame.message.content[target];
          if (part?.type === 'text' && typeof part.text === 'string') {
            part.text = appendHandoff(part.text);
            noted = true;
          }
          break;
        }
      }
    }
    return { frame, noted, hasUser };
  }

  async prompt(turn: { turnId: string; messages: DriverMessage[] }) {
    if (this.rotating) await this.rotating;
    // 展开 Skill 要异步读取文件，不能等到 write 成功才撤掉回收。
    this.clearIdle();
    try {
      // 原始流无可信轮号。管家每轮独占一个 CLI 输入源，复用 driver 和原生会话。
      if (this.hubSource?.used && !this.turn && !this.closing && !this.stopping && !this.exited) {
        this.hubSource = undefined;
        try { await (this.rotating = this.replace(false)); }
        catch (error) { await this.rotationFailed(); throw error; }
        finally { this.rotating = undefined; }
        this.clearIdle();
      }
      const { frame, noted, hasUser } = await this.prepare(turn.messages);
      if (this.exited || this.closing || this.stopping) throw fault('SESSION_CLOSED', 'Claude 会话已关闭');
      if (this.turn) throw fault('CONFLICT', 'Claude 正在执行上一轮');
      this.cli.write(frame);
      if (noted) this.handoffNoted = true;
      else if (!this.planMode && hasUser) this.handoffNoted = false;
    } catch (error) {
      this.armIdle();
      throw error;
    }
    if (!this.native && this.spec.spec.persistence !== 'ephemeral') {
      this.native = { kind: 'claude', id: this.spec.sessionId };
      this.emit({ kind: 'native', data: this.native });
    }
    this.begin(turn.turnId, turn.messages.map(m => m.messageId));
  }

  async steer(message: DriverMessage) {
    const turn = this.turn;
    const { frame, noted, hasUser } = await this.prepare([message]).catch(e => { throw notSent(e); });
    if (!turn || this.turn !== turn || turn.interrupted || this.compacting) throw notSent(fault('CONFLICT', '当前无法插话'));
    this.steering.add(message.messageId);
    try {
      this.cli.write({ ...frame, priority: 'next' });
      if (noted) this.handoffNoted = true;
      else if (!this.planMode && hasUser) this.handoffNoted = false;
    } catch (error) {
      this.steering.delete(message.messageId);
      throw error;
    }
  }

  async retract(messageId: string) {
    if (!this.steering.has(messageId)) return false;
    const result = await this.cli.request('cancel_async_message', { message_uuid: messageId });
    if (result.cancelled !== true) return false;
    this.steering.delete(messageId);
    return true;
  }

  async interrupt() {
    if (!this.turn || this.turn.interrupted) return;
    this.turn.interrupted = true;
    this.turn.calls = undefined;
    this.cancel('interrupted');
    // 压缩进程可能尚未启动，不能向旧进程发送中断再继续写入 /compact。
    if (this.compacting?.trigger === 'manual') {
      this.interruptStop();
      return;
    }
    this.timeout(() => this.interruptStop(), 5000);
    void this.cli.request('interrupt', {}, 5000).catch(() => {});
  }

  /** 查目录与推断时使用的模型名：CLI 自行切模型时优先用 CLI 报告的模型，避免回退到旧 spec.model 的目录，也不改写 spec.model。 */
  private activeModel(fallback?: string) {
    return this.reportedOverride ?? this.spec.model ?? fallback;
  }

  /** 确认实际模型变化时递增模型代际、清旧窗口，并按新模型目录/推断（无则未知）发一次 context 事件，不带旧 percent/compactAt */
  private emitModelChangedContext() {
    const prev = this.lastContext;
    const model = this.activeModel();
    this.modelGeneration++;
    this.lastWindow = null;
    const catalog = this.models.find(m => m.id === model)?.contextWindow;
    const win = resolveContextWindow({ catalog, model });
    this.lastWindow = win.tokens !== null ? win : null;
    this.lastContext = contextFrom(
      { totalTokens: prev?.usedTokens ?? null, maxTokens: win.tokens },
      prev?.estimated ?? true,
      win.source,
    );
    this.emit({ kind: 'context', data: this.lastContext });
  }

  private async refreshSettings(clearOnModelChange = true) {
    const cli = this.cli, read = ++this.settingsRead;
    const response = await cli.request('get_settings').catch(() => null);
    // 就绪时异步查询，不能让旧进程或较早请求覆盖切换后的状态。
    if (cli !== this.cli || read !== this.settingsRead || this.stopping) return;
    this.lastSkillOverrides = response?.effective?.skillOverrides;
    const a = response?.applied;
    if (!a) {
      this.emit({ kind: 'notice', data: { level: 'warn', code: 'ULTRACODE', message: '无法确认超强模式的实际状态' } });
      return;
    }
    if (typeof a.model === 'string') {
      // 首次收到只记录、不清；之后拿本次 CLI 报告与上次报告比，不同才清并发新模型 context（避免别名 vs 全名误清）。
      // 不改写 this.spec.model，防止 CLI 报告不在 models 目录的模型名导致下一轮 prepare() 校验被拒。
      if (clearOnModelChange && this.lastReportedModel !== undefined && a.model !== this.lastReportedModel) {
        this.reportedOverride = a.model;
        this.emitModelChangedContext();
      }
      this.lastReportedModel = a.model;
    }
    const data = {
      ...(typeof a.model === 'string' && { model: a.model }),
      ...(typeof a.effort === 'string' && { effort: a.effort }),
      ...(typeof a.ultracode === 'boolean' && { ultracode: a.ultracode }),
      ...(typeof a.ultracodeAvailable === 'boolean' && { ultracodeAvailable: a.ultracodeAvailable }),
    };
    this.emit({ kind: 'settings', data });
    return data;
  }

  async configure(patch: DriverPatch) {
    const fields: Partial<Record<ConfigField, ConfigFieldResult>> = {};
    const prevModel = this.spec.model;
    const prevReported = this.lastReportedModel;
    if (patch.resources) {
      const next = { ...this.spec, resources: patch.resources };
      const desired = policy(next);
      this.current = desired;
      this.spec.resources = next.resources;
      // PreToolUse 与 SDK 立即收紧，运行时在空闲后重建以更新模型工具定义。
      fields.tools = { effective: 'next-start', enforced: true };
      fields.skills = { effective: 'next-start' };
      fields.mcp = { effective: 'next-start' };
      await this.cli.request('apply_flag_settings', { settings: { permissions: { deny: desired.deny } } })
        .catch(() => this.emit({ kind: 'notice', data: { level: 'warn', message: 'Claude 将在重启后刷新工具列表' } }));
    }
    if (patch.systemPrompt !== undefined) {
      this.spec.systemPrompt = patch.systemPrompt;
      fields.systemPrompt = { effective: 'next-start' };
    }
    if (patch.model !== undefined) {
      try {
        this.checkModel(patch.model);
        await this.cli.request('set_model', { model: patch.model });
        this.spec.model = patch.model;
        fields.model = { effective: 'next-turn' };
      } catch (error) {
        fields.model = { effective: 'next-turn', error: toEngineError(error) };
      }
    }
    const flags: Json = {};
    if (patch.effort !== undefined) {
      try {
        this.checkModel(this.spec.model, patch.effort);
        flags.effortLevel = patch.effort;
      } catch (error) {
        fields.effort = { effective: 'next-turn', error: toEngineError(error) };
      }
    }
    if (patch.ultracode !== undefined) flags.ultracode = patch.ultracode;
    const hasFlags = Object.keys(flags).length > 0;
    let rejected = false;
    if (hasFlags) {
      try {
        await this.cli.request('apply_flag_settings', { settings: flags });
      } catch (error) {
        rejected = true;
        const failure = { effective: 'next-turn' as const, error: toEngineError(error) };
        if (patch.ultracode !== undefined) fields.ultracode = failure;
        else fields.effort = failure;
      }
    }
    if (hasFlags || fields.model && !fields.model.error) {
      const actual = await this.refreshSettings(!(fields.model && !fields.model.error));
      if (fields.model && !fields.model.error) {
        const hadOverride = this.reportedOverride !== undefined;
        this.reportedOverride = undefined;
        const nextModel = actual?.model ?? this.spec.model;
        fields.model.actual = this.spec.model = nextModel;
        // 有过上次 CLI 报告且本次也拿到报告时，按两次实际报告比对（同一模型的别名/全名互换不清）；
        // 首次改模型尚无上次报告时，按请求的模型与原 spec.model 比对；若之前被 CLI 自行改过则也视为变化。
        const changed = prevReported !== undefined && actual?.model !== undefined
          ? actual.model !== prevReported
          : patch.model !== prevModel || hadOverride;
        if (changed) {
          if (actual?.model === undefined) this.lastReportedModel = undefined;
          this.emitModelChangedContext();
        }
      }
      if ('effortLevel' in flags && !fields.effort) {
        this.spec.effort = actual?.effort ?? (rejected ? this.spec.effort : patch.effort);
        fields.effort = { effective: 'next-turn', actual: this.spec.effort ?? undefined };
      }
      if (patch.ultracode !== undefined && !fields.ultracode) {
        fields.ultracode = { effective: 'next-turn', ...(actual?.ultracode !== patch.ultracode && {
          error: fault('CONFLICT', '超强模式未生效').error,
        }) };
      }
    }
    return fields;
  }

  async plan(on: boolean) {
    if (!this.spec.spec.policy.interactive) throw fault('UNSUPPORTED', '无人答复会话不能使用计划审批');
    this.modeRequests++;
    try {
      await this.cli.request('set_permission_mode', { mode: on ? 'plan' : 'bypassPermissions' });
      this.planMode = on;
      if (!on) this.handoffNoted = false;
      this.emit({ kind: 'settings', data: { permissionMode: on ? 'plan' : 'auto' } });
    } finally {
      this.modeRequests--;
    }
  }

  private addPendingNote(note: string) {
    if (note && !this.pendingNotes.includes(note)) this.pendingNotes.push(note);
  }

  private enterPlanMode() {
    if (this.planMode) return;
    this.planMode = true;
    this.handoffNoted = true;
    this.addPendingNote(HANDOFF_BLOCK);
    this.emit({ kind: 'settings', data: { permissionMode: 'plan' } });
  }

  private syncCliMode(cliMode: unknown) {
    if (typeof cliMode !== 'string' || this.modeRequests > 0) return;
    if (cliMode === 'plan') {
      this.enterPlanMode();
    } else if (this.planMode) {
      this.planMode = false;
      this.handoffNoted = false;
      this.emit({ kind: 'settings', data: { permissionMode: 'auto' } });
    }
  }

  async reply(id: string, reply: EngineReply): Promise<ReplyResult> {
    const request = this.cards.get(id);
    if (!request) return { ok: false, reason: 'stale' };
    const plan = request.tool_name === 'ExitPlanMode';
    if (plan !== (reply.kind === 'approve' || reply.kind === 'revise')) return { ok: false, reason: 'invalid' };
    let response: Json;
    if (reply.kind === 'answer') {
      const a = reply.answers;
      if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.values(a).every(v => typeof v === 'string')) {
        return { ok: false, reason: 'invalid' };
      }
      response = { behavior: 'allow', updatedInput: { ...request.input, answers: { ...a } } };
    } else if (reply.kind === 'skip') {
      response = {
        behavior: 'deny',
        message: reply.message || 'The user chose not to answer these questions. Continue with your best judgment.',
      };
    } else if (reply.kind === 'approve') {
      response = { behavior: 'allow', updatedInput: request.input };
    } else {
      const fb = typeof reply.feedback === 'string' ? reply.feedback.trim() : '';
      const files = fb.includes('@"')
        ? '\n\nFiles referenced as @"path" (including pasted images) were attached by the user; read them with the Read tool.'
        : '';
      response = {
        behavior: 'deny',
        message: fb
          ? `The user did not approve the plan. Their feedback:\n${fb}${files}`
          : 'The user did not approve the plan. Revise the plan, or ask the user what to change.',
      };
    }
    this.cli.respond(id, response);
    this.drop(id, 'answered');
    if (reply.kind === 'approve') {
      this.handoffNoted = false;
      this.addPendingNote(PLAN_APPROVED_NOTE);
      this.switchPlan(false);
    }
    return { ok: true };
  }

  private switchPlan(on: boolean) {
    void this.plan(on).catch(() => this.emit({ kind: 'notice', data: { level: 'warn', message: '未能同步 Claude 计划模式' } }));
  }

  private drop(id: string, reason: string) {
    if (this.cards.delete(id)) this.emit({ kind: 'request.closed', data: { requestId: id, reason } });
    this.calls.get(id)?.controller.abort();
    this.calls.delete(id);
  }

  private cancel(reason: string) {
    for (const id of this.cards.keys()) this.drop(id, reason);
    for (const id of this.calls.keys()) this.drop(id, reason);
  }

  private reverse(id: string, req: Json) {
    const cli = this.cli;
    const input = req.input ?? {};
    const deny = { behavior: 'deny', message: '当前会话禁用了此工具' };
    switch (req.subtype) {
      case 'hook_callback': {
        const callback = req.callback_id;
        if (callback === 'before-compact') {
          void this.beforeCompact(cli, id, input);
          return;
        }
        if (callback === 'after-compact') {
          void this.afterCompact(cli, id);
          return;
        }
        if (callback === 'prompt-context') {
          this.respondHook(cli, id, 'UserPromptSubmit', this.takePendingContext());
          return;
        }
        if (callback === 'tool-context') {
          void this.afterTool(cli, id, input);
          return;
        }
        if (callback === 'tool-batch') {
          void this.afterBatch(cli, id, input);
          return;
        }
        const refuse = (reason: string) => cli.respond(id, { hookSpecificOutput: { hookEventName: 'PreToolUse',
          permissionDecision: 'deny', permissionDecisionReason: reason } });
        if (callback !== 'tool-policy') return cli.respond(id, {});
        if (!this.current.allows(input.tool_name)) return refuse(deny.message);
        // 命令行在计划模式里对外部 MCP 只是转来询问，而宿主不逐次弹授权，所以由这里决定。
        const planning = typeof input.permission_mode === 'string' ? input.permission_mode === 'plan' : this.planMode;
        const ask = planning && /^mcp__(?!cosyee__)/.test(input.tool_name);
        void this.gate().then(async stop => {
          const reason = stop || (ask && !await this.declaredReadOnly(cli, input.tool_name) ? PLAN_MCP_DENIED : '');
          const updatedInput = !reason && input.tool_name === 'Bash' ? await this.rewrite(input) : null;
          try {
            if (reason) refuse(reason);
            else cli.respond(id, updatedInput ? { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput } } : {});
          } catch { /* 进程已退出 */ }
        });
        return;
      }
      case 'can_use_tool': {
        const name = req.tool_name;
        if (!this.current.allows(name) || this.turn?.interrupted) return cli.respond(id, deny);
        if (name === 'AskUserQuestion') {
          const questions = Array.isArray(input.questions) ? sanitizeQuestions(input.questions) : [];
          if (!questions.length) return cli.respond(id, { behavior: 'allow', updatedInput: input });
          const base = { requestId: id, toolUseId: req.tool_use_id, at: Date.now() };
          this.cards.set(id, req);
          this.emit({ kind: 'request', data: { ...base, kind: 'question', questions } });
          return;
        }
        if (name === 'ExitPlanMode') {
          const base = { requestId: id, toolUseId: req.tool_use_id, at: Date.now() };
          this.cards.set(id, req);
          this.emit({ kind: 'request', data: { ...base, kind: 'plan', plan: typeof input.plan === 'string' ? input.plan : '',
            planFilePath: typeof input.planFilePath === 'string' ? input.planFilePath : undefined } });
          return;
        }
        cli.respond(id, { behavior: 'allow', updatedInput: input });
        if (name === 'EnterPlanMode') this.enterPlanMode();
        return;
      }
      case 'mcp_message': {
        if (req.server_name !== 'cosyee' || !req.message) break;
        if (req.message.method === 'notifications/cancelled') {
          for (const [key, pending] of this.calls) {
            if (pending.rpcId === req.message.params?.requestId) this.drop(key, 'cancelled');
          }
          return cli.respond(id, {});
        }
        if ((this.spec as BoundStart)[mainCalls] && this.turn?.interrupted && req.message.method === 'tools/call') {
          return cli.respond(id, { mcp_response: { jsonrpc: '2.0', id: req.message.id,
            error: { code: -32601, message: '回合已中断' } } });
        }
        const controller = new AbortController();
        this.calls.set(id, { controller, rpcId: req.message.id });
        const subagent = typeof req.tool_use_id === 'string' && this.subagentTools.has(req.tool_use_id);
        const calls = this.turn?.calls;
        const invoke = () => sdkRequest(this.ctx.host, req.message, this.current,
          { sessionId: this.spec.sessionId, turnId: this.turn?.id, toolUseId: req.tool_use_id, subagent },
          controller.signal, this.boot);
        const guarded = !!(this.spec as BoundStart)[mainCalls] && req.message.method === 'tools/call';
        const request = guarded ? calls?.run(req, controller.signal, invoke) : invoke();
        void Promise.resolve(request).then(result => {
          if (this.calls.get(id)?.controller !== controller || !this.calls.delete(id)) return;
          const denied = guarded && !result;
          cli.respond(id, { mcp_response: denied ? { jsonrpc: '2.0', id: req.message.id,
            error: { code: -32601, message: '未提供该工具或方法' } } : result });
        }).catch(() => { if (this.calls.get(id)?.controller === controller) this.drop(id, 'cancelled'); });
        return;
      }
    }
    cli.respond(id);
  }

  /** 每次现查，服务重连后工具声明可能变化；查不到或归属不明按会改动处理。 */
  private async declaredReadOnly(cli: ClaudeCli, id: string) {
    try {
      const status = await cli.request('mcp_status', {}, 5000);
      const matched: Json[] = [];
      for (const server of status.mcpServers ?? []) {
        if (typeof server?.name !== 'string' || !server.name || server.name === 'cosyee') continue;
        const prefix = toolId(server.name, '');
        if (!id.startsWith(prefix)) continue;
        const toolName = id.slice(prefix.length);
        for (const tool of server.tools ?? []) {
          if (typeof tool?.name === 'string' && (tool.name === toolName || tool.name === id)) {
            matched.push(tool);
          }
        }
      }
      return matched.length > 0 && matched.every(declaredReadOnly);
    } catch {
      return false;
    }
  }

  /** 自动压缩前先问宿主有没有清单；有时暂缓一次压缩，清单经下次上下文注入。 */
  /** 宿主要求停下时给出理由，例如正在换号或重启 */
  private async gate(): Promise<string> {
    try {
      const result = await this.ctx.host.call('toolGate', {}, { sessionId: this.spec.sessionId });
      return typeof result === 'string' ? result : '';
    } catch { return ''; } // 出错就放行
  }

  /** 宿主改写后的 Bash 参数。只换参数，不带权限决定 */
  private async rewrite(input: Json): Promise<Json | null> {
    try {
      const result = await this.ctx.host.call('rewriteCommand',
        { tool_name: 'Bash', tool_input: input.tool_input, session_id: input.session_id, cwd: input.cwd }, { sessionId: this.spec.sessionId });
      return result && typeof result === 'object' ? result as Json : null;
    } catch { return null; } // 出错就照原样执行
  }

  private async beforeCompact(cli: ClaudeCli, id: string, input: Json) {
    if (input.trigger === 'manual' || this.compacting?.trigger === 'manual') {
      cli.respond(id, {});
      return;
    }
    if (this.compactDeferred || this.compacting) {
      this.startCompaction('auto');
      cli.respond(id, {});
      return;
    }
    let text: string | null = null;
    try {
      const result = await this.ctx.host.call('compactContext',
        { phase: 'before', planMode: this.planMode }, { sessionId: this.spec.sessionId });
      if (typeof result === 'string' && result) text = result;
    } catch { /* 出错就放行 */ }
    if (this.exited || this.stopping || this.cli !== cli) return;
    if (text) {
      this.compactDeferred = true;
      this.pendingCompact = text;
      try {
        cli.respond(id, { decision: 'block', reason: 'host will compact after checklist' });
      } catch { /* 进程已退出 */ }
      return;
    }
    this.startCompaction('auto');
    try {
      cli.respond(id, {});
    } catch { /* 进程已退出 */ }
  }

  private async afterCompact(cli: ClaudeCli, id: string) {
    let text: string | null = null;
    try {
      const result = await this.ctx.host.call('compactContext',
        { phase: 'after', planMode: this.planMode }, { sessionId: this.spec.sessionId });
      if (typeof result === 'string' && result) text = result;
    } catch { /* 出错就不介入 */ }
    const parts: string[] = [];
    if (text) parts.push(text);
    if (this.planMode && !text?.includes(HANDOFF_BLOCK)) parts.push(HANDOFF_BLOCK);
    const combined = parts.join('\n\n');
    try {
      cli.respond(id, combined ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: combined } } : {});
    } catch { /* 进程已退出 */ }
  }

  private takePendingContext() {
    const parts: string[] = [];
    if (this.pendingCompact) {
      parts.push(this.pendingCompact);
      this.pendingCompact = undefined;
    }
    if (this.pendingNotes.length) {
      parts.push(...this.pendingNotes);
      this.pendingNotes = [];
    }
    return parts.length ? { additionalContext: parts.join('\n\n') } : undefined;
  }

  private respondHook(cli: ClaudeCli, id: string, event: string, output?: Json) {
    try {
      cli.respond(id, output ? { hookSpecificOutput: { hookEventName: event, ...output } } : {});
    } catch { /* 进程已退出 */ }
  }

  /** 工具执行完：过大的结果换成截短版；压缩后的内容和一次性说明只给主代理，不给引擎内的子代理。 */
  private async afterTool(cli: ClaudeCli, id: string, input: Json) {
    const subagent = input.agent_id || !!input.parent_tool_use_id;
    const slot = this.ctx.host.toolResult && this.current.allows(RECALL_TOOL) ? outputSlot(input.tool_response) : null;
    const text = slot && await shorten(this.ctx.host, { sessionId: this.spec.sessionId, turnId: this.turn?.id,
      toolUseId: input.tool_use_id, subagent, toolName: String(input.tool_name), text: slot.text, storedPath: slot.storedPath });
    if (this.exited || this.cli !== cli) return;
    const output = { ...(subagent ? undefined : this.takePendingContext()), ...(text && { updatedToolOutput: slot!.put(text) }) };
    if (text && input.tool_use_id) {
      this.originals.set(input.tool_use_id, slot!.text);
      if (this.originals.size > 64) this.originals.delete(this.originals.keys().next().value!);
    }
    this.respondHook(cli, id, 'PostToolUse', Object.keys(output).length ? output : undefined);
  }

  /** 一批工具执行完，宿主可附一句提醒。引擎内子代理的不算 */
  private async afterBatch(cli: ClaudeCli, id: string, input: Json) {
    let text: unknown;
    const calls = Array.isArray(input.tool_calls) ? input.tool_calls.flatMap((call: Json) =>
      typeof call?.tool_name === 'string' ? [{ name: call.tool_name, input: call.tool_input }] : []) : [];
    if (calls.length && !input.agent_id && !input.parent_tool_use_id) {
      try { text = await this.ctx.host.call('toolBatch', calls, { sessionId: this.spec.sessionId }); }
      catch { /* 出错就不提醒 */ }
    }
    this.respondHook(cli, id, 'PostToolBatch', typeof text === 'string' && text ? { additionalContext: text } : undefined);
  }

  /** 截短只给模型看，界面仍显示原文 */
  private restoreOutput(msg: Json): Json {
    const content = msg.message?.content;
    if (!this.originals.size || !Array.isArray(content)) return msg;
    let changed = false;
    const next = content.map((block: Json) => {
      const text = block?.type === 'tool_result' ? this.originals.get(block.tool_use_id) : undefined;
      if (text === undefined) return block;
      changed = true;
      this.originals.delete(block.tool_use_id);
      const rest = Array.isArray(block.content) ? block.content.filter((c: Json) => c?.type !== 'text') : [];
      return { ...block, content: [{ type: 'text', text }, ...rest] };
    });
    return changed ? { ...msg, message: { ...msg.message, content: next } } : msg;
  }

  private frame(msg: Json) {
    if (this.exited || this.stopping) return;
    if (msg.type === 'control_request') return this.reverse(msg.request_id, msg.request);
    if (msg.type === 'control_cancel_request') return this.drop(msg.request_id, 'cancelled');
    if (msg.type === 'command_lifecycle' || msg.isReplay) {
      const messageId = msg.command_uuid ?? msg.uuid;
      if ((msg.state === 'started' || msg.isReplay) && this.steering.delete(messageId)) {
        this.emit({ kind: 'steer.consumed', data: { messageId } });
      } else if (['cancelled', 'discarded', 'refused'].includes(msg.state)) {
        this.steering.delete(messageId);
      }
      return;
    }
    if (msg.type === 'system' && msg.subtype === 'init') {
      this.initTools = msg.tools;
      // 续轮 init 可能先于正文。刷新旧截止时间，正式开轮时由 begin 撤销。
      if (this.idle && !msg.parent_tool_use_id) this.armIdle();
    }
    const usage = msg.type === 'assistant' ? usageFrom(msg, !!this.compacting) : null;
    if (usage) {
      const owner = this.usageOwners.get(usage.requestId);
      // 迟到的 usage 更新只修正原请求，不启动续轮或污染当前回合的正文与上下文。
      if (owner && owner.turnId !== this.turn?.id) {
        this.emit({ kind: 'usage', data: { ...usage, ...owner } });
        return;
      }
    }
    if (!this.turn && (msg.type === 'assistant' || msg.type === 'stream_event') && !msg.parent_tool_use_id) {
      if (this.hubSource?.used) return;
      this.begin(crypto.randomUUID(), []);
    }
    if (msg.type === 'assistant' || (msg.type === 'stream_event' && msg.event?.type === 'content_block_start')) {
      this.turn?.calls?.observe(msg);
    }
    if (msg.type === 'result' && (!this.turn || msg.parent_tool_use_id)) return;
    if (this.waiting && !this.turn?.interrupted && !msg.parent_tool_use_id && ['stream_event', 'assistant'].includes(msg.type)) {
      clearTimeout(this.timer);
      this.waiting = undefined;
    }
    if (msg.type === 'system') this.system(msg);
    if (msg.type === 'assistant') this.assistant(msg, usage);
    if (msg.type === 'rate_limit_event' && this.turn) this.turn.limit = msg.rate_limit_info;
    if (msg.type === 'stream_event' && !msg.parent_tool_use_id && this.turn) {
      const e = msg.event;
      if (e?.type === 'content_block_start') {
        const b = e.content_block;
        this.emit({ kind: 'phase', data: { phase: b?.name ?? b?.type ?? null, toolUseId: b?.id } });
        if (b?.type === 'text') this.turn.text = '';
      }
      if (e?.type === 'message_start') this.streamed = undefined;
      if (e?.type === 'message_delta') this.finalUsage(e.usage);
      if (e?.delta?.type === 'text_delta') this.turn.text = (this.turn.text ?? '') + e.delta.text;
    }
    this.emit({ kind: 'message', data: msg.type === 'user' ? this.restoreOutput(msg) : msg });
    if (msg.type === 'result') this.result(msg);
  }

  /** 流式结束时的累计用量才是终值；没给的项沿用开头的值 */
  private finalUsage(u?: Json) {
    const last = this.streamed;
    this.streamed = undefined;
    if (!last || last.final || !u?.output_tokens) return;
    this.emit({ kind: 'usage', data: { ...last, at: Date.now(), output: u.output_tokens, input: u.input_tokens || last.input,
      cacheRead: u.cache_read_input_tokens || last.cacheRead, cacheWrite: u.cache_creation_input_tokens || last.cacheWrite,
      final: true } });
  }

  private assistant(msg: Json, usage: EngineUsage | null) {
    if (msg.parent_tool_use_id) this.recordSubagentTools(msg);
    if (usage) {
      if (this.turn) {
        usage.turnId = this.turn.id;
        const { turnId, scope, toolUseId } = usage;
        this.usageOwners.set(usage.requestId, { turnId, scope, toolUseId });
        if (this.usageOwners.size > 256) this.usageOwners.delete(this.usageOwners.keys().next().value!);
      }
      this.emit({ kind: 'usage', data: usage });
      if (!msg.parent_tool_use_id) this.streamed = usage;
    }
    if (msg.parent_tool_use_id || !this.turn) return;
    if (usage && usage.input != null) {
      const model = this.activeModel(usage.model);
      const catalog = this.models.find(m => m.id === model)?.contextWindow;
      const resolved = preferContextWindow(this.lastWindow, resolveContextWindow({ catalog, model }));
      this.lastWindow = resolved;
      const totalTokens = usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.output ?? 0);
      this.lastContext = contextFrom({ totalTokens, maxTokens: resolved.tokens }, true, resolved.source);
      this.emit({ kind: 'context', data: this.lastContext });
    }
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    for (const c of content) {
      if (c.type === 'text' && !msg.isApiErrorMessage) this.turn.text = c.text;
      if (c.type === 'tool_use' && ['Bash', 'Monitor', 'Agent'].includes(c.name)) {
        this.taskTools.set(c.id, { toolName: c.name, toolInput: { command: c.input?.command } });
        if (this.taskTools.size > 256) this.taskTools.delete(this.taskTools.keys().next().value!);
      }
    }
  }

  private recordSubagentTools(msg: Json) {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    for (const c of content) {
      if (c?.type !== 'tool_use' || typeof c.id !== 'string' || !c.id) continue;
      this.subagentTools.add(c.id);
    }
    while (this.subagentTools.size > 500) this.subagentTools.delete(this.subagentTools.keys().next().value!);
  }

  private system(msg: Json) {
    if (msg.parent_tool_use_id) return;
    if (msg.subtype === 'api_retry' && this.sessionSpec.launch.textOnly && this.turn && !this.turn.interrupted) {
      const status = msg.error_status;
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) {
        return;
      }
      const code = msg.error === 'authentication_failed' ? ' authentication_failed' : '';
      const retry = `HTTP ${status}${code}`;
      if (status < 500 && status !== 429) {
        this.retireHub();
        this.finish({
          outcome: 'error',
          error: fault(
            status === 401 || status === 403 ? 'AUTH_REQUIRED' : 'ENGINE_UNAVAILABLE',
            `上游拒绝请求（${retry}）`,
            { detail: { apiRetry: true } },
          ).error,
        });
        void this.cli.stop().catch(() => {});
      } else {
        this.emit({ kind: 'notice', data: { level: 'warn', code: 'api_retry', message: retry } });
      }
      return;
    }
    if (msg.subtype === 'status') {
      this.syncCliMode(msg.permissionMode);
      return;
    }
    if (msg.subtype === 'compact_boundary') {
      this.compactDeferred = false;
      this.pendingCompact = undefined;
      this.startCompaction('auto');
      if (this.turn) this.turn.compacted = true;
      const metadata = msg.compact_metadata ?? {};
      this.lastContext = contextFrom({ totalTokens: metadata.post_tokens, maxTokens: this.lastContext?.windowTokens }, false, this.lastWindow?.source);
      this.emit({ kind: 'context', data: this.lastContext });
      if (this.compacting?.trigger === 'auto') this.endCompaction();
      return;
    }
    const add = (task: Json) => {
      if (typeof task?.task_id !== 'string') return;
      const awaited = classifyBackgroundTask({ ...this.taskTools.get(task.tool_use_id), taskType: task.task_type }) === 'awaited';
      this.tasks.set(task.task_id, { taskId: task.task_id, state: 'running', toolUseId: task.tool_use_id,
        description: task.description, kind: task.task_type, awaited });
    };
    switch (msg.subtype) {
      case 'background_tasks_changed': {
        const ids = new Set<string>();
        for (const t of msg.tasks ?? []) {
          ids.add(t.task_id);
          if (!this.tasks.has(t.task_id)) add(t);
        }
        for (const id of this.tasks.keys()) if (!ids.has(id)) this.tasks.delete(id);
        break;
      }
      case 'task_started': add(msg); break;
      case 'task_updated':
        if (!['completed', 'failed', 'killed', 'cancelled', 'stopped'].includes(msg.patch?.status)) return;
        this.tasks.delete(msg.task_id);
        break;
      case 'task_notification': this.tasks.delete(msg.task_id); break;
      default: return;
    }
    this.emit({ kind: 'background', data: { tasks: [...this.tasks.values()] } });
    if (this.waiting && !this.turn?.interrupted && ![...this.tasks.values()].some(t => t.awaited)) {
      const end = this.waiting;
      this.timeout(() => this.finish(end), 20_000);
    }
  }

  private result(msg: Json) {
    const turn = this.turn!;
    const failed = msg.is_error || String(msg.subtype).startsWith('error');
    const reason = typeof msg.stop_reason === 'string' ? msg.stop_reason : undefined;
    const end: EngineTurnEnd = { outcome: 'ok', rawReason: reason, text: turn.text, compacted: turn.compacted };
    if (turn.interrupted || reason === 'aborted') end.outcome = 'interrupted';
    else if (failed) {
      end.outcome = 'error';
      end.error = failure(msg, turn.limit);
    } else if (typeof msg.result === 'string' && !this.compacting) end.text = msg.result || turn.text;
    const catalog = msg.modelUsage?.[this.activeModel() ?? '']?.contextWindow;
    if (this.lastContext && typeof catalog === 'number' && Number.isFinite(catalog) && catalog > 0) {
      const resolved = preferContextWindow(this.lastWindow, resolveContextWindow({ catalog }));
      this.lastWindow = resolved;
      if (resolved.tokens !== this.lastContext.windowTokens || resolved.source !== this.lastContext.windowSource) {
        this.lastContext = contextFrom({ totalTokens: this.lastContext.usedTokens, maxTokens: resolved.tokens }, this.lastContext.estimated, resolved.source);
        this.emit({ kind: 'context', data: this.lastContext });
      }
    }
    // 等待型后台任务可能在 result 后继续输出，常驻任务允许后续自行开轮。
    const awaited = [...this.tasks.values()].some(t => t.awaited);
    if (end.outcome === 'ok' && !this.compacting && (awaited || this.steering.size)) {
      // CLI 可以先给出上一段的 result 再回显刚入队的插话。
      this.waiting = end;
      this.timeout(() => this.finish(end), awaited ? 15 * 60_000 : 20_000);
      return;
    }
    if (this.compacting?.trigger === 'manual') {
      if (end.outcome === 'ok' && !turn.compacted) {
        end.outcome = 'error';
        end.error = fault('ENGINE_UNAVAILABLE', 'Claude 未确认压缩完成').error;
      }
      // 恢复普通进程后才释放队列。排空关闭时无需再启动。
      if (!this.closing) {
        this.rotating = this.replace(false).then(() => {
          if (!this.stopping) this.finish(end);
        }).catch(() => this.rotationFailed());
        return;
      }
    }
    this.finish(end);
  }

  private finish(end: EngineTurnEnd) {
    if (!this.turn) return;
    clearTimeout(this.timer);
    this.cancel(end.outcome === 'interrupted' ? 'interrupted' : 'closed');
    if (this.compacting) this.endCompaction(end.error ?? (!this.turn.compacted || end.outcome !== 'ok'
      ? fault('ENGINE_UNAVAILABLE', 'Claude 未确认压缩完成').error : undefined));
    this.turn = undefined;
    this.waiting = undefined;
    this.steering.clear();
    this.taskTools.clear();
    let dropped = false;
    for (const [id, task] of this.tasks) {
      if (task.awaited) {
        this.tasks.delete(id);
        dropped = true;
      }
    }
    if (dropped && !this.exited) this.emit({ kind: 'background', data: { tasks: [...this.tasks.values()] } });
    this.emit({ kind: 'turn.end', data: end });
    this.draining?.();
    this.draining = undefined;
    this.armIdle();
  }

  private startCompaction(trigger: 'manual' | 'auto', operationId?: string) {
    if (this.compacting) return;
    this.compacting = { trigger, operationId };
    this.emit({ kind: 'compaction', ...(operationId !== undefined && { operationId }),
      data: { phase: 'running', trigger, beforeTokens: this.lastContext?.usedTokens } });
  }

  private endCompaction(error?: EngineTurnEnd['error']) {
    if (!this.compacting) return;
    const { trigger, operationId } = this.compacting;
    this.emit({ kind: 'compaction', ...(operationId !== undefined && { operationId }),
      data: { phase: error ? 'failed' : 'done', trigger, error, afterTokens: this.lastContext?.usedTokens } });
    this.compacting = undefined;
  }

  private retireHub() {
    (this.spec as BoundStart)[retireCalls]?.();
  }

  private async rotationFailed() {
    this.retireHub();
    const cli = this.cli;
    cli.report('Claude 压缩进程切换失败');
    this.end(this.stopping);
    // 写入 /compact 也可能失败。已发起的停止复用同一次结果。
    await cli.stop().catch(() => {});
    if (cli.closed) this.exit();
  }

  private async replace(compact: boolean) {
    this.replacing = this.cli;
    try { await this.cli.stop(); }
    finally { this.replacing = undefined; }
    if (!this.stopping && !this.exited && (compact || !this.closing)) await this.open(compact);
  }

  async compact({ focus, operationId }: DriverCompactOptions) {
    if (this.exited || this.closing || this.stopping) throw fault('SESSION_CLOSED', 'Claude 会话已关闭');
    if (!this.native) throw fault('SESSION_NOT_FOUND', '尚无可压缩的会话');
    if (this.turn || this.compacting || this.tasks.size) throw fault('CONFLICT', '当前会话仍有任务运行');
    this.begin(crypto.randomUUID(), []);
    this.startCompaction('manual', operationId);
    // 只有压缩进程允许原生斜杠命令。先等原写入者退出，完成后恢复普通进程。
    this.rotating = this.replace(true).then(() => {
      if (this.stopping || this.exited) return;
      const text = '/compact' + (focus ? ' ' + focus : '');
      this.cli.write({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: [{ type: 'text', text }] } });
    }).catch(() => this.rotationFailed());
  }

  async rewind(to: { anchor?: string; dropTurns: number }) {
    if (!this.native || !to.anchor) throw fault('UNSUPPORTED', 'Claude 回退需要消息锚点');
    const result = await this.cli.request('rewind_conversation', { target_message_uuid: to.anchor, interrupt_if_running: !!this.turn });
    if (!result.rewound) throw fault('UNSUPPORTED', 'Claude 未确认回退');
    return this.native;
  }

  // 命令行没有只查不改的接口。回退到同一条消息重复执行结果相同，目标已不在上下文时会明确答复未回退。
  async rewound(to: { anchor?: string; dropTurns: number }) {
    if (!this.native || !to.anchor) return false;
    await this.cli.request('rewind_conversation', { target_message_uuid: to.anchor });
    return true;
  }

  async fork(at: { anchor?: string; dropTurns: number }) {
    if (!this.native || this.turn) throw fault('CONFLICT', '请在 Claude 会话空闲时分叉');
    if (at.dropTurns && !at.anchor) throw fault('UNSUPPORTED', 'Claude 分叉需要消息锚点');
    return await this.ctx.host.call('fork', { native: this.native, cwd: this.spec.cwd, anchor: at.anchor },
      { sessionId: this.spec.sessionId }) as NativeSessionRef;
  }

  private timeout(fn: () => void, ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(fn, ms);
    this.timer.unref();
  }

  private clearIdle() {
    const cancel = this.idle;
    this.idle = undefined;
    if (!cancel) return;
    const failed = () => warn(this.ctx, 'Claude 空闲回收注销失败');
    try {
      const result: unknown = cancel();
      if (result) void Promise.resolve(result).catch(failed);
    } catch { failed(); }
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.exited || this.closing || this.stopping || this.turn) return;
    const { scheduler, hasBackground, probeIdleMs = 60_000, idleMs = 30 * 60_000 } = this.idleOptions;
    const delayMs = Math.max(1, this.probe ? probeIdleMs : idleMs);
    const { sessionId } = this.spec;
    let cancel: () => void;
    const run = () => {
      if (this.idle !== cancel) return;
      this.clearIdle();
      if (this.exited || this.closing || this.stopping || this.turn) return;
      try {
        if (this.tasks.size || this.cards.size || this.calls.size || this.compacting) return this.armIdle();
        const busy: unknown = hasBackground?.(sessionId);
        if (busy) {
          // 宿主约定同步返回。意外的异步结果同样按未确认处理。
          if (typeof busy !== 'boolean') void Promise.resolve(busy).catch(() =>
            warn(this.ctx, '无法确认 Claude 后台任务状态，延后回收'));
          return this.armIdle();
        }
      } catch {
        warn(this.ctx, '无法确认 Claude 后台任务状态，延后回收');
        return this.armIdle();
      }
      return this.close().catch(() => this.cli.report('Claude 空闲回收失败'));
    };
    if (scheduler) {
      const id = scheduler.upsertKeyed({
        id: 'session.claude.idle-reclaim', owner: `session:${sessionId}`, title: 'Claude 会话空闲回收',
        group: 'session', lane: 'memory', cost: 'low', schedule: { kind: 'delay', delayMs }, run,
      }, this.idleKey ??= `${sessionId}:${crypto.randomUUID()}`);
      cancel = () => scheduler.unregister(id);
    } else {
      // 独立 engine-host 没有启动宿主的调度器。
      const timer = setTimeout(run, delayMs);
      timer.unref();
      cancel = () => clearTimeout(timer);
    }
    this.idle = cancel;
  }

  // 连接不可用时先结算回合。只有当前写入者真正退出后才能发 exit 释放账号闸门。
  private end(closed: boolean) {
    this.retireHub();
    if (!this.terminal) {
      this.stopping = true;
      const message = this.exited ? 'Claude 进程意外退出' : 'Claude 进程连接已断开';
      const error = closed ? undefined : fault('ENGINE_UNAVAILABLE', message, { retryable: true }).error;
      this.terminal = { reason: closed ? 'closed' : 'crashed', error };
      clearTimeout(this.timer);
      this.clearIdle();
      this.subagentTools.clear();
      this.cancel('closed');
    }
    if (this.exited && this.tasks.size) {
      this.tasks.clear();
      this.emit({ kind: 'background', data: { tasks: [] } });
    }
    if (this.turn) this.finish(closed || this.turn.interrupted
      ? { outcome: 'interrupted', text: this.turn.text }
      : { outcome: 'error', text: this.turn.text, error: this.terminal.error });
    return this.terminal;
  }

  private exit() {
    if (this.exited) return;
    this.exited = true;
    this.emit({ kind: 'exit', data: this.end(this.stopping) });
  }

  async closeAfterFailure() {
    await this.close().catch(() => this.cli.report('Claude 会话清理失败'));
  }

  close(o?: { drain?: boolean }): Promise<void> {
    this.retireHub();
    if (this.closing) return this.closing;
    const drain = !!o?.drain;
    if (!drain) this.stopping = true;
    // 先发布关闭回执，再撤卡、摘调度和调用外部停止，允许监听器重入。
    this.closing = Promise.resolve().then(() => this.shutdown(drain));
    this.clearIdle();
    return this.closing;
  }

  private async shutdown(drain: boolean) {
    if (drain && this.turn) await new Promise<void>(resolve => { this.draining = resolve; });
    await this.abort();
  }

  private interruptStop() {
    void this.abort().catch(() => this.cli.report('Claude 中断停止失败'));
  }

  private async abort() {
    this.retireHub();
    this.stopping = true;
    if (this.turn) this.turn.interrupted = true;
    this.cancel('closed');
    try {
      await this.rotating;
      await this.cli.stop();
    } finally {
      this.end(true);
      if (this.cli.closed) this.exit();
    }
  }
}
