import { scheduler } from '../../scheduler/index.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { canonicalCosyeeToolName, type ToolProfile } from '@cosyee/shared';
import type { RunnerInit } from '../../claude/runner.js';
import { gateReason } from '../../claude/notices.js';
import { SearchStreak } from '../../claude/searchStreak.js';
import { SESSION_SEND_TOOL, sessionSendOkText } from '../../collab/sessionMsg.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import { mcpForSession, RECORD_DECISION_TOOL, REQUEST_COMPACTION_TOOL } from '../../delegate/mcp.js';
import { searchStreakReminder } from '../../delegate/texts.js';
import type { Json } from '../../transcript.js';
import { registerEngineMcp, engineRpc } from '../kit/mcpBridge.js';
import { delegateContext } from '../kit/delegateContext.js';
import { planReason } from '../kit/plan.js';
import { ccTool } from '../kit/toolNames.js';
import type { PiEngine } from './index.js';
import { decisionText } from '../kit/tools.js';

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
  private acks = new Map<string, (error?: string) => void>();
  private jobs: DelegateJobs;
  private canonicalOrder: string[] = [];
  readonly search = new SearchStreak();
  tools: string[] = [];
  activeTools: string[] = [];

  constructor(private engine: PiEngine, private init: RunnerInit) {
    this.jobs = init.delegateJobs ?? new DelegateJobs({ onEvents: events => events.forEach(e => engine.pushExternal(e)) });
  }

  runningTools(): string[] {
    return this.mcp?.runningTools() ?? [];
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
      vaultDeps: init.vaultDeps,
      jobs, ctx: () => delegateContext(init, engine), host: engine, immediate: false, intentTools: true,
      skills: () => engine.skills(),
      bootProfile: opts.bootProfile,
      profile: () => ({
        disabledTools: engine.effectiveDisabled(),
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
          return res.ok ? result(decisionText(res.count, args.all !== undefined)) : result(res.error, true);
        } },
        { def: REQUEST_COMPACTION_TOOL, call: async args => {
          const focus = typeof args?.focus === 'string' ? args.focus : '';
          engine.requestCompaction();
          if (init.compression) return result(init.compression.request(focus));
          init.advisor?.request(focus);
          return result('Compaction requested.');
        } },
      ],
    });
    server.on('connection', ws => {
      this.client = ws;
      this.tools = [];
      this.activeTools = [];
      ws.on('error', err => {
        if (!engine.isClosing) {
          engine.setGateAlert(`Pi 扩展网关异常: ${err instanceof Error ? err.message : String(err)}`);
        }
        ws.terminate();
      });
      ws.on('close', () => {
        if (this.client !== ws) return;
        this.client = undefined;
        if (!engine.isClosing) {
          engine.setGateAlert('Pi 扩展网关连接已断开，工具门禁可能失效');
        }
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
      this.tools = Array.isArray(params?.tools) ? [...params.tools] : [];
      this.activeTools = Array.isArray(params?.activeTools) ? [...params.activeTools] : [];
      engine.setGateAlert(undefined);
      return this.canonicalOrder.length ? { canonicalOrder: this.canonicalOrder } : undefined;
    }
    if (method === 'activeTools') {
      if (Array.isArray(params?.names)) this.activeTools = params.names.filter((n: unknown) => typeof n === 'string');
      return {};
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
      const effectiveDisabled = engine.effectiveDisabled();
      const rawName = String(params?.toolName ?? '');
      const canonName = canonicalCosyeeToolName(rawName);
      const lowerName = rawName.toLowerCase();
      const disabledSet = new Set(effectiveDisabled.map(canonicalCosyeeToolName));
      if (
        disabledSet.has(canonName) ||
        disabledSet.has(lowerName) ||
        disabledSet.has(canonicalCosyeeToolName(lowerName))
      ) {
        return 'Tool disabled in current session.';
      }
      const reason = engine.stopForDrain();
      if (reason) {
        engine.interrupt();
        return reason;
      }
      if (/^(?:subagent|invoke_subagent|define_subagent)$/i.test(tool.name)) return 'Use mcp__cosyee__delegate.';
      return planReason(engine.config.permissionMode, tool) ?? gateReason(tool.name, tool.input, {
        mode: 'delegate', deny: effectiveDisabled, disabledAgents: [...(init.disabledAgents?.('delegate') ?? [])],
        delegatePromptSent: true,
      });
    }
    if (!this.mcp || !['tools/list', 'tools/call'].includes(method)) throw new Error('Unknown request');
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
      const res = await engineRpc(this.mcp.token, async () => ({ method, params, id }));
      const body = res.body as Json;
      if (!body?.result) throw new Error(body?.error?.message ?? 'Bridge unavailable');
      return body.result;
    } finally {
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
