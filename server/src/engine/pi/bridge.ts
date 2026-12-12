import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { DEFAULT_SUBAGENTS, DEFAULT_DELEGATE_MAX_RUNS, isAccountFamily } from '@cosyee/shared';
import type { RunnerInit } from '../../claude/runner.js';
import { gateReason } from '../../claude/notices.js';
import { SearchStreak } from '../../claude/searchStreak.js';
import { SESSION_SEND_TOOL, sessionSendOkText } from '../../collab/sessionMsg.js';
import { sharedAgyBackend } from '../../delegate/acp.js';
import { resolveAgent } from '../../delegate/agents.js';
import { DelegateJobs, type DelegateCtx } from '../../delegate/jobs.js';
import { mcpForSession, RECORD_DECISION_TOOL, REQUEST_COMPACTION_TOOL } from '../../delegate/mcp.js';
import { resolveRoute, routeDefaults, fallbackRoute, nextChainGroup, type RouteDeps } from '../../delegate/routes.js';
import { searchStreakReminder } from '../../delegate/texts.js';
import { baseClaudeHome } from '../../paths.js';
import type { Json } from '../../transcript.js';
import { registerEngineMcp, engineRpc } from '../kit/mcpBridge.js';
import { ccTool } from '../kit/toolNames.js';
import type { PiEngine } from './index.js';

function context(init: RunnerInit, engine: PiEngine): DelegateCtx {
  const backends = init.delegateBackends ?? { agy: sharedAgyBackend() };
  const deps: RouteDeps = {
    backendFor: id => backends[id as keyof typeof backends] ?? null,
    accountsForGroup: group => init.delegateAccounts?.().filter(a => a.group === group).map(a => a.id) ?? ['default'],
    defaultAccountForGroup: group => init.delegateDefaultAccounts?.()[group] ?? null,
  };
  const cfg = init.subagents?.() ?? DEFAULT_SUBAGENTS;
  const def = resolveRoute(cfg, '', deps);
  const agents = { configDir: baseClaudeHome(), cwd: init.cwd, disabled: init.disabledAgents?.('delegate') ?? [] };
  const parent = engine.config;
  return {
    cwd: init.cwd, agents, readOnly: parent.permissionMode === 'plan',
    backend: def?.backend ?? Object.values(backends).find(b => b) ?? sharedAgyBackend(),
    backendFor: deps.backendFor, routeDeps: deps,
    maxRuns: init.accountMaxRuns ? (family, id) =>
      isAccountFamily(family) ? init.accountMaxRuns!(family, id) : DEFAULT_DELEGATE_MAX_RUNS : undefined,
    defaults: def ? routeDefaults(def, '', parent, deps) : null,
    route(name) {
      const agent = resolveAgent(agents, name);
      if (!('error' in agent) && agent.remote?.machine) {
        const backend = deps.backendFor('remote');
        return backend && { backend, accountId: agent.remote.machine, defaults: { model: null, effort: null } };
      }
      const r = resolveRoute(cfg, name, deps);
      return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps) };
    },
    fallbackRoute(name, opts) {
      const r = fallbackRoute(cfg, name, deps, opts);
      return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps), fallbackKind: r.kind };
    },
    chainInfo: (name, group) => nextChainGroup(cfg, name, group, deps),
  };
}

function result(text: string, isError = false) {
  return { content: [{ type: 'text', text }], isError };
}

// 仅放行无 shell 展开、无重定向、无程序执行选项的只读命令。
function safeCommand(command: string) {
  return /^(?:pwd|ls|cat|head|tail|wc|grep|git (?:status|diff|log|show|ls-files))(?: +[a-zA-Z0-9_./:-]+)*$/.test(command.trim())
    && !/ (?:--(?:ext-diff|textconv|output|exec|open-files-in-pager)|-O)/.test(command);
}

export class PiBridge {
  private server?: WebSocketServer;
  private client?: WebSocket;
  private mcp?: ReturnType<typeof registerEngineMcp>;
  private acks = new Map<string, (error?: string) => void>();
  private jobs: DelegateJobs;
  readonly search = new SearchStreak();
  tools: string[] = [];

  constructor(private engine: PiEngine, private init: RunnerInit) {
    this.jobs = init.delegateJobs ?? new DelegateJobs({ onEvents: events => events.forEach(e => engine.pushExternal(e)) });
  }

  async listen() {
    const { engine, init, jobs } = this;
    const token = randomBytes(32).toString('hex');
    const server = this.server = new WebSocketServer({
      host: '127.0.0.1', port: 0,
      verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
        req.headers['sec-websocket-protocol'] === token && !req.headers.origin,
    });
    this.mcp = registerEngineMcp(init.sessionId, {
      jobs, ctx: () => context(init, engine), host: engine, immediate: false, intentTools: true,
      skills: () => engine.skills(),
      profile: () => ({
        disabledTools: engine.liveDisabled,
        disabledAgents: { native: [], delegate: [...(init.disabledAgents?.('delegate') ?? [])] },
      }),
      extra: [
        { def: SESSION_SEND_TOOL, call: async args => {
          const res = await init.sessionSend?.(init.sessionId, args);
          return res?.ok ? result(sessionSendOkText(res)) : result(res?.error ?? '会话间消息暂不可用', true);
        } },
        { def: RECORD_DECISION_TOOL, call: async args => {
          const text = args.all ?? args.text;
          if (typeof text !== 'string') return result('Missing decision', true);
          const res = engine.recordDecision(text, args.all !== undefined);
          return res.ok ? result('Recorded') : result(res.error, true);
        } },
        { def: REQUEST_COMPACTION_TOOL, call: async args => {
          init.advisor?.request(typeof args?.focus === 'string' ? args.focus : '');
          engine.requestCompaction();
          return result('Compaction requested.');
        } },
      ],
    });
    server.on('connection', ws => {
      this.client = ws;
      this.tools = [];
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        if (this.client !== ws) return;
        this.client = undefined;
        for (const finish of this.acks.values()) finish('Pi extension disconnected');
      });
      ws.on('message', data => {
        let msg: Json;
        try { msg = JSON.parse(data.toString()); } catch { return ws.terminate(); }
        if (msg.ack) return this.acks.get(msg.ack)?.(msg.error);
        const send = (body: Json) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: msg.id, ...body }));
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

  private async handle({ method, params, id }: Json, update: (data: Json) => void) {
    const { engine, init } = this;
    if (method === 'ready') {
      this.tools = params.tools;
      return;
    }
    if (method === 'summary') return engine.instructions();
    if (method === 'cancel') {
      return mcpForSession(init.sessionId)?.handle({ method: 'notifications/cancelled', params: { requestId: id } });
    }
    if (method === 'search' || method === 'gate') {
      const tool = ccTool('pi', params.toolName, params.input);
      if (method === 'search') {
        const hit = this.search.record([tool]);
        return hit && searchStreakReminder(hit.rounds, hit.calls);
      }
      if (engine.liveDisabled.includes(params.toolName)) return 'Tool disabled.';
      const reason = engine.stopForDrain();
      if (reason) {
        engine.interrupt();
        return reason;
      }
      if (/^(?:subagent|invoke_subagent|define_subagent)$/i.test(tool.name)) return 'Use mcp__cosyee__delegate.';
      if (engine.config.permissionMode === 'plan' &&
          (['Edit', 'MultiEdit', 'Write', 'PowerShell'].includes(tool.name) ||
          (tool.name === 'Bash' && !safeCommand(String(params.input.command))))) return 'Plan mode is read-only.';
      return gateReason(tool.name, tool.input, {
        mode: 'delegate', deny: engine.liveDisabled, disabledAgents: [...(init.disabledAgents?.('delegate') ?? [])],
        delegatePromptSent: true,
      });
    }
    if (!this.mcp || !['tools/list', 'tools/call'].includes(method)) throw new Error('Unknown request');
    const toolId = params?._meta?.['claudecode/toolUseId'];
    let last = '';
    const timer = toolId && setInterval(() => {
      const tail = this.jobs.list().find(j => j.toolUseId === toolId)?.tail;
      if (tail && tail !== last) update(result(last = tail));
    }, 500);
    try {
      const res = await engineRpc(this.mcp.token, async () => ({ method, params, id }));
      const body = res.body as Json;
      if (!body?.result) throw new Error(body?.error?.message ?? 'Bridge unavailable');
      return body.result;
    } finally {
      if (timer) clearInterval(timer);
    }
  }

  background() {
    return this.jobs.list().filter(j => j.background && ['running', 'resuming'].includes(j.state)).length;
  }

  inject(text: string, steer: boolean, trigger = false) {
    return new Promise<void>((resolve, reject) => {
      if (this.client?.readyState !== WebSocket.OPEN) return reject(new Error('Pi extension unavailable'));
      const id = randomUUID();
      const timer = setTimeout(() => finish('Pi extension timeout'), 10000);
      const finish = (error?: string) => {
        clearTimeout(timer);
        this.acks.delete(id);
        if (error) reject(new Error(error));
        else resolve();
      };
      this.acks.set(id, finish);
      this.client.send(JSON.stringify({ method: 'inject', id, text, delivery: steer || trigger ? 'steer' : 'nextTurn', trigger }));
    });
  }

  close() {
    if (!this.init.delegateJobs) this.jobs.abortAll();
    if (this.mcp) mcpForSession(this.init.sessionId)?.abortAll();
    this.mcp?.dispose();
    this.server?.clients.forEach(ws => ws.terminate());
    this.server?.close();
  }
}
