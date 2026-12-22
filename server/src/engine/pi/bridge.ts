import { scheduler } from '../../scheduler/index.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Operation } from '../../capabilities/activity.js';
import { searchText, searchTool } from '../../capabilities/bridge.js';
import { hostName } from '../../capabilities/catalog.js';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { canonicalCosyeeToolName, type ToolProfile } from '@cosyee/shared';
import type { AppToolContext } from '../host/appTools.js';
import { gateReason } from '../../claude/notices.js';
import { SearchStreak } from '../../claude/searchStreak.js';
import { SESSION_SEND_TOOL, sessionSendOkText } from '../../collab/sessionMsg.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import { mcpForSession, RECORD_DECISION_TOOL, REQUEST_COMPACTION_TOOL } from '../../delegate/mcp.js';
import { searchStreakReminder } from '../../delegate/texts.js';
import type { Json } from '../../transcript.js';
import { registerEngineMcp, engineRpc } from '../kit/mcpBridge.js';
import { appDelegateContext } from '../host/appToolsDelegate.js';
import { planReason } from '../kit/plan.js';
import { ccTool } from '../kit/toolNames.js';
import type { PiEngine } from './index.js';
import { RECORD_NOTE_TOOL } from '../../notes/index.js';
import { requestAppCompaction } from '../host/decisions.js';
import { decisionText } from '../kit/tools.js';
import { EngineFault, type CosyeeToolResult } from '../contract.js';
import { hostedName } from '../tools/hosted.js';
import { NativeHostTools } from '../tools/native.js';

const unconfirmed = 'Pi 工具权限已在宿主更新，扩展未确认可见性，请重新打开会话';
const missingSearch = 'Pi 缺少按需工具能力，部分工具未注册';

function result(text: string, isError = false) {
  return { content: [{ type: 'text', text }], isError };
}

export interface PiBridgeListenOptions {
  bootProfile?: Pick<ToolProfile, 'disabledTools' | 'disabledAgents'>;
  canonicalOrder?: string[];
}

export class PiBridge {
  private server?: WebSocketServer;
  private client?: WebSocket;
  private mcp?: ReturnType<typeof registerEngineMcp>;
  private handler?: ReturnType<typeof mcpForSession>;
  private catalog?: NativeHostTools;
  private readonly calls = new Map<number, AbortController>();
  private revision = 0;
  private readonly liveCall = new AsyncLocalStorage<{ signal: AbortSignal; op?: Operation }>();
  private readonly unsubscribe?: () => void;
  private applying: Promise<void> = Promise.resolve();
  settled() { return this.applying; }
  private disabled = new Set<string>();
  private ready = false;
  private acks = new Map<string, (error?: string, receipt?: Json) => void>();
  private jobs: DelegateJobs;
  private canonicalOrder: string[] = [];
  readonly search = new SearchStreak();
  tools: string[] = [];
  activeTools: string[] = [];

  constructor(private engine: PiEngine, private init: AppToolContext['init'], private accountDir: string) {
    this.jobs = init.delegateJobs ?? new DelegateJobs({ onEvents: events => events.forEach(e => engine.pushExternal(e)) });
    this.unsubscribe = init.capabilities?.onRefresh(() => { this.applying = this.refreshTools(); });
  }

  runningTools(): string[] {
    return this.mcp?.runningTools() ?? [];
  }

  get toolState() {
    if (!this.catalog || this.engine.isClosing) return;
    return { ...this.catalog.status(), withheld: [...this.catalog.withheld], driver: { ...this.catalog.capabilities } };
  }

  private blocked(name: string) {
    if (hostName(name) && this.init.capabilities && !this.init.capabilities.permitsTool(name)) {
      return 'Tool disabled in current session.';
    }
    if (hostedName(name) && !this.catalog?.permits(name)) return 'Tool disabled in current session.';
  }

  private disconnect() {
    this.ready = false;
    this.catalog?.close();
    this.catalog = undefined;
    for (const call of this.calls.values()) call.abort();
    this.calls.clear();
    this.disabled.clear();
    for (const finish of this.acks.values()) finish('Pi extension disconnected');
    this.tools = [];
    this.activeTools = [];
  }

  async listen(opts: PiBridgeListenOptions = {}) {
    const { engine, init, jobs } = this;
    this.canonicalOrder = opts.canonicalOrder ? [...opts.canonicalOrder] : [];
    const token = randomBytes(32).toString('hex');
    const server = this.server = new WebSocketServer({
      host: '127.0.0.1', port: 0,
      verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
        req.headers['sec-websocket-protocol'] === token && !req.headers.origin,
    });
    this.mcp = registerEngineMcp(init.sessionId, {
      exposureEngine: 'pi',
      gate: name => this.blocked(name),
      vaultDeps: init.vaultDeps,
      jobs, ctx: () => appDelegateContext(init, engine.config), immediate: false, intentTools: true,
      host: {
        enterPlanMode: () => engine.enterPlanMode(),
        openCard: card => {
          const op = this.liveCall.getStore()?.op;
          if (!op) return engine.openCard(card);
          op.waiting();
          return engine.openCard(card).then(reply => {
            // 只观察当前调用的结构化回执，正文仍由 kit 原样处理。
            if (!('pending' in reply)) op.answered('outcome' in reply ? reply.outcome : reply.behavior);
            return reply;
          });
        },
      },
      skills: () => engine.skills(),
      bootProfile: opts.bootProfile,
      profile: () => ({
        disabledTools: engine.effectiveDisabled(),
        disabledAgents: [...(init.disabledAgents?.() ?? [])],
      }),
      extra: [
        ...(init.capabilities ? [{def:searchTool, call:async (args:Json) => {
          const abort = this.liveCall.getStore()?.signal;
          if (!abort || !init.capabilities) throw Error('当前调用不属于此会话');
          return result(await searchText(init.capabilities,args,abort,async names => {
            if (this.catalog?.capabilities.discovery !== 'native') return;
            abort.throwIfAborted();
            await this.refreshTools(names);
          }));
        }}] : []),
        { def: SESSION_SEND_TOOL, call: async args => {
          const res = await init.sessionSend?.(init.sessionId, args);
          return res?.ok ? result(sessionSendOkText(res)) : result(res?.error ?? '会话间消息暂不可用', true);
        } },
        { def: init.decisions ? RECORD_NOTE_TOOL : RECORD_DECISION_TOOL, call: async args => {
          if (init.decisions) return init.decisions.record_decision({ sessionId: init.sessionId, name: 'record_decision', args });
          const text = args.all ?? args.text;
          if (typeof text !== 'string') return result('Missing decision', true);
          const res = engine.recordDecision(text, args.all !== undefined);
          return res.ok ? result(decisionText(res.count, args.all !== undefined)) : result(res.error, true);
        } },
        { def: REQUEST_COMPACTION_TOOL, call: async args => {
          if (init.decisions) return requestAppCompaction(init.decisions,
            { sessionId: init.sessionId, name: 'request_compaction', args }, init, () => engine.requestCompaction());
          const focus = typeof args?.focus === 'string' ? args.focus : '';
          engine.requestCompaction();
          if (init.compression) return result(init.compression.request(focus));
          init.advisor?.request(focus);
          return result('Compaction requested.');
        } },
      ],
    });
    this.handler = mcpForSession(init.sessionId);
    server.on('connection', ws => {
      if (engine.isClosing || this.client?.readyState === WebSocket.OPEN) return ws.terminate();
      if (this.client) this.disconnect();
      this.client = ws;
      this.tools = [];
      this.activeTools = [];
      ws.on('error', err => {
        if (this.client === ws && !engine.isClosing) {
          engine.setGateAlert(`Pi 扩展网关异常: ${err instanceof Error ? err.message : String(err)}`);
        }
        ws.terminate();
      });
      ws.on('close', () => {
        if (this.client !== ws) return;
        this.client = undefined;
        this.disconnect();
        if (!engine.isClosing) {
          engine.setGateAlert('Pi 扩展网关连接已断开，工具门禁可能失效');
        }
      });
      ws.on('message', data => {
        if (ws !== this.client) return;
        let msg: Json;
        try { msg = JSON.parse(data.toString()); } catch { return ws.terminate(); }
        if (!msg || typeof msg !== 'object') return ws.terminate();
        if (msg.ack) {
          return this.acks.get(msg.ack)?.(msg.error, msg);
        }
        // Cancellation reuses the call id. Only the original request owns its reply.
        if (msg.method === 'cancel') {
          this.calls.get(msg.id)?.abort();
          return;
        }
        const send = (body: Json) => {
          if (ws === this.client && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: msg.id, ...body }));
        };
        this.handle(msg, update => send({ update })).then(
          value => send({ result: value }), error => send({ error: String(error) }),
        );
      });
    });
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Pi WS 未启动');
    return { COSYEE_PI_WS: 'ws://127.0.0.1:' + addr.port, COSYEE_PI_TOKEN: token };
  }

  private reportActive(names: unknown) {
    const active = Array.isArray(names) && names.every(n => typeof n === 'string') ? [...names] : undefined;
    this.activeTools = active ?? [];
    this.catalog?.visible(active);
  }

  private confirmActive(names: unknown) {
    if (!this.catalog) return false;
    if (this.catalog.capabilities.visibility === 'reported') {
      if (!Array.isArray(names) || !names.every(n => typeof n === 'string' && n) || new Set(names).size !== names.length) return false;
      const registered = new Set(this.tools);
      // 只与本版已下发的权限比对。回执不是调用授权，也不读取下一代会话的配置。
      if (names.some(n => this.disabled.has(canonicalCosyeeToolName(n)) ||
        (hostedName(n) && (!registered.has(n) || this.catalog?.withheld.includes(canonicalCosyeeToolName(n)))))) return false;
      this.reportActive(names);
    } else this.reportActive(undefined);
    if (this.engine.gateAlert === unconfirmed) this.engine.setGateAlert(this.catalog.withheld.length ? missingSearch : undefined);
    return true;
  }

  private unconfirmedVisibility() {
    this.reportActive(undefined);
    this.engine.setGateAlert(unconfirmed);
  }

  private register(tools: Json[], params: Json) {
    if (this.catalog || !Array.isArray(tools)) throw new Error('Unexpected Pi registration');
    const { engine, init } = this;
    const account = init.account;
    const scope = { engine: 'pi' as const, accountId: account?.id ?? this.accountDir, sessionId: init.sessionId, cwd: init.cwd };
    const dir = account?.dir;
    const caps = init.capabilities;
    caps?.offer(tools.map(t => ({name:t.name, description:t.description, inputSchema:t.inputSchema})),
      engine.skills?.().pluginDir);
    const catalog = this.catalog = new NativeHostTools({
      scope,
      current: () => {
        if (engine.isClosing || dir !== init.account?.dir || engine.accountId !== (init.account?.id ?? null)) return;
        return { engine: 'pi', sessionId: init.sessionId, cwd: init.cwd, accountId: init.account?.id ?? this.accountDir,
          permissionMode: engine.config.permissionMode, policy: { disable: engine.effectiveDisabled() } };
      },
    }, { search: params?.search === true, update: params?.update === true, visibility: params?.visibility === true },
    tools.filter(t => hostedName(t.name)).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema,
      requestedMode: caps?.toolMode(t.name) })));
    const definitions = new Map(catalog.definitions.map(t => [t.name, t]));
    // 仅接管有明确宿主权限声明的工具。其余入口原样交回原驱动。
    const registered: Json[] = [];
    for (const spec of tools) {
      if (!hostedName(spec.name)) registered.push(spec);
      else if (definitions.has(spec.name)) registered.push({ ...spec, ...definitions.get(spec.name), managed: true });
    }
    return { policyVersion: 1, tools: registered };
  }

  private policy(activate: string[] = []) {
    const disabled = [...new Set([
      ...this.catalog?.blocked() ?? [], ...this.engine.effectiveDisabled(),
      ...(this.init.capabilities?.blockedTools() ?? []),
    ])];
    this.disabled = new Set(disabled.map(canonicalCosyeeToolName));
    const modes = this.init.capabilities?.requestedModes();
    return { revision: ++this.revision, disabled, ...(modes && { modes, activate }) };
  }

  async refreshTools(activate: string[] = []) {
    if (!this.ready || !this.catalog || this.engine.isClosing) return;
    this.catalog.refresh();
    const policy = this.policy(activate);
    this.reportActive(undefined);
    try {
      await this.notify({ method: 'toolPolicy', ...policy });
    } catch {
      if (this.ready && policy.revision === this.revision && !this.engine.isClosing) this.unconfirmedVisibility();
    }
  }

  private async handle({ method, params, id }: Json, update: (data: Json) => void) {
    const { engine, init } = this;
    if (method === 'ready') {
      if (this.ready || !this.catalog || !Array.isArray(params?.tools) || params.tools.some((t: unknown) => typeof t !== 'string')) {
        throw new Error('Invalid Pi tool receipt');
      }
      this.tools = [...params.tools];
      this.catalog.receipt(this.tools);
      init.capabilities?.boot(this.tools);
      this.ready = true;
      engine.setGateAlert(this.catalog.withheld.length ? missingSearch : undefined);
      return { canonicalOrder: this.canonicalOrder, ...this.policy() };
    }
    if (method === 'activeTools') {
      if (this.ready && params?.revision === this.revision && !this.confirmActive(params.names)) this.unconfirmedVisibility();
      return {};
    }
    if (method === 'summary') return engine.instructions();
    if (method === 'search' || method === 'gate') {
      const tool = ccTool('pi', params.toolName, params.input);
      if (method === 'search') {
        const hit = this.search.record([tool]);
        return hit && searchStreakReminder(hit.rounds, hit.calls);
      }
      const effectiveDisabled = engine.effectiveDisabled();
      const rawName = String(params?.toolName ?? '');
      const canonName = canonicalCosyeeToolName(rawName);
      const lowerName = rawName.toLowerCase();
      const disabledSet = new Set(effectiveDisabled.map(canonicalCosyeeToolName));
      if (
        disabledSet.has(canonName) ||
        disabledSet.has(lowerName) ||
        disabledSet.has(canonicalCosyeeToolName(lowerName)) ||
        this.blocked(rawName)
      ) {
        return 'Tool disabled in current session.';
      }
      const reason = engine.stopForDrain();
      if (reason) {
        // 交接由 EngineCore 在全部并行工具返回后停止。
        if (!engine.drainingForHandoff) engine.interrupt();
        return reason;
      }
      if (/^(?:subagent|invoke_subagent|define_subagent)$/i.test(tool.name)) return 'Use mcp__cosyee__delegate.';
      return planReason(engine.config.permissionMode, tool) ?? gateReason(tool.name, tool.input, {
        deny: effectiveDisabled, disabledAgents: [...(init.disabledAgents?.() ?? [])],
      });
    }
    if (!this.mcp || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid Pi request');
    if (method === 'tools/list') {
      const client = this.client;
      const res = await engineRpc(this.mcp.token, async () => ({ method, params: {}, id }));
      if (!client || client !== this.client) throw new Error('Pi extension disconnected');
      return this.register((res.body as Json)?.result?.tools, params);
    }
    if (method !== 'tools/call' || !this.ready || !this.catalog || this.calls.has(id) ||
        typeof params?.name !== 'string') throw new Error('Invalid Pi tool call');
    const controller = new AbortController();
    this.calls.set(id, controller);
    try {
      if (this.blocked(params.name)) throw new Error('Tool disabled in current session.');
      if (!hostedName(params.name)) return await this.execute(id, params, controller.signal, update);
      const name = canonicalCosyeeToolName(params.name);
      return await this.catalog.invoke<CosyeeToolResult>({
        id: name, toolUseId: params._meta?.['claudecode/toolUseId'], signal: controller.signal,
      }, signal => {
        const run = (live: AbortSignal, op?: Operation) => this.liveCall.run({ signal: live, op },
          () => this.execute(id, { ...params, name }, live, update));
        if (!init.capabilities || hostedName(name) === searchTool.name) return run(signal);
        return init.capabilities.invoke(name, signal, run);
      });
    } catch (error) {
      if (error instanceof EngineFault && error.code === 'UNSUPPORTED') {
        throw new Error('Tool disabled in current session. Do not automatically retry.');
      }
      throw error;
    } finally {
      if (this.calls.get(id) === controller) this.calls.delete(id);
    }
  }

  private async execute(id: number, params: Json, signal: AbortSignal, update: (data: Json) => void): Promise<CosyeeToolResult> {
    const { mcp, handler, init } = this;
    if (!mcp || !handler || handler !== mcpForSession(init.sessionId)) throw new Error('Bridge unavailable');
    signal.throwIfAborted();
    const cancel = () => { void handler.handle({ method: 'notifications/cancelled', params: { requestId: id } }); };
    signal.addEventListener('abort', cancel, { once: true });
    const toolId = params?._meta?.['claudecode/toolUseId'];
    let last = '';
    const pollId = `session.pi.progress:${randomUUID()}`;
    const timer = toolId && setInterval(() => {
      const tail = this.jobs.list().find(j => j.toolUseId === toolId)?.tail;
      if (tail && tail !== last) update(result(last = tail));
    }, 500);
    if (timer) scheduler.observe({
      id: pollId, title: '推送 Pi 工具进度', group: 'session', intervalMs: 500, owner: `session:${init.sessionId}`,
    });
    try {
      const res = await engineRpc(mcp.token, async () => {
        signal.throwIfAborted();
        return { method: 'tools/call', params, id };
      });
      const body = res.body as Json;
      if (!body?.result) throw new Error(body?.error?.message ?? 'Bridge unavailable');
      return body.result;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (timer) {
        clearInterval(timer);
        scheduler.unobserve(pollId);
      }
    }
  }

  background() {
    return this.jobs.list().filter(j => j.background && ['running', 'resuming'].includes(j.state)).length;
  }

  inject(text: string, steer: boolean, trigger = false) {
    return this.notify({ method: 'inject', text, delivery: steer || trigger ? 'steer' : 'nextTurn', trigger });
  }

  private notify(payload: Json) {
    return new Promise<void>((resolve, reject) => {
      if (this.client?.readyState !== WebSocket.OPEN) return reject(new Error('Pi extension unavailable'));
      const id = randomUUID();
      const timer = setTimeout(() => finish('Pi extension timeout'), 10000);
      const finish = (error?: string, receipt?: Json) => {
        clearTimeout(timer);
        this.acks.delete(id);
        if (error) reject(new Error(error));
        else if (payload.method === 'toolPolicy' && payload.revision === this.revision &&
          (receipt?.revision !== payload.revision || !this.confirmActive(receipt?.activeTools))) {
          reject(new Error('Invalid Pi tool policy receipt'));
        } else resolve();
      };
      this.acks.set(id, finish);
      this.client.send(JSON.stringify({ id, ...payload }));
    });
  }

  close() {
    this.unsubscribe?.();
    this.disconnect();
    if (!this.init.delegateJobs) this.jobs.abortAll();
    this.handler?.abortAll();
    this.mcp?.dispose();
    this.server?.clients.forEach(ws => ws.terminate());
    this.server?.close();
  }
}
