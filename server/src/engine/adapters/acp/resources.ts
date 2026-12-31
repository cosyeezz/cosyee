import { piPipe } from '../../shared/piReminder.js';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { renderSkillBody } from '../../shared/skillMention.js';
import { adapterPolicy } from '../declarations.js';
import type { Socket } from 'node:net';
import path from 'node:path';
import type { EngineReply, McpServerSpec, ReplyResult } from '@cosyee/shared';
import {
  fault, type DriverInventory, type CosyeeToolCall, type CosyeeToolResult, type DriverContext, type DriverEvent, type DriverMessage, type DriverProcess, type DriverStart,
  resolvedTools, type CapabilityToolSpec, type ResolvedResources,
} from '../../contract.js';
import { isDeepStrictEqual } from 'node:util';
import { capabilityTools } from '../../resources/capabilityTools.js';
import { createCosyeeMcp } from '../../resources/mcp.js';
import type { EffectiveToolPolicy } from '../../resources/tools.js';
import { resolveNodeBin } from '../../runtime/nodeBin.js';
import { cleanQuestions, formatCardReply } from '../../shared/questionReply.js';
import { agentToolInScope, effectivePolicy } from '../../resources/tools.js';
import { policyAllowed } from './policy.js';
import { invokeCapability } from '../../resources/invocation.js';
import { PrivateListener } from './privateListener.js';
import { privatePipe, StdioRelay } from './stdio.js';
import { bounded, type Json } from './rpc.js';

export function systemText(s: DriverStart) {
  const skills = s.resources.skills.filter(k => k.mode === 'on');
  if (!skills.length) return s.systemPrompt;
  const engine = s.spec.account.type;
  const policy = effectivePolicy(s.resources.tools, !s.spec.policy.interactive);
  const tool = capabilityTools(resolvedTools(s.resources)).find(t => t.name === 'Skill' &&
    agentToolInScope(s.spec, t.name) && policyAllowed(engine, policy, 'mcp__cosyee__Skill', t.category));
  const prefix = adapterPolicy(engine)?.prompt?.prefix ?? 'mcp__cosyee__';
  return [s.systemPrompt, tool && `调用 ${prefix}${tool.name} 工具，传入完整技能名 skill 获取正文。`,
    ...skills.map(k => '/' + k.name + ' ' + (k.description ?? ''))]
    .filter(Boolean).join('\n');
}

export async function textContent(messages: DriverMessage[], resources: ResolvedResources) {
  const output: string[] = [];
  for (const msg of messages) {
    const text = msg.content.map(c => c.type === 'text' ? c.text : c.type === 'file' ? '@"' + c.path + '"' : '').join('\n');
    const name = msg.source === 'user' && /^\s*\/([^\s]+)/.exec(text)?.[1];
    const skill = name && resources.skills.find(k => k.name === name);
    if (skill) {
      const file = path.join(skill.dir, 'SKILL.md');
      try {
        const info = await lstat(file);
        if (!path.isAbsolute(file) || !info.isFile() || info.nlink !== 1 || info.size > 512 * 1024 ||
          path.relative(file, await realpath(file))) throw Error();
        const body = (await readFile(file, 'utf8')).replace(/^﻿?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
        output.push(renderSkillBody(skill.name, body, skill.dir));
      } catch { throw fault('INVALID_ARGUMENT', '无法加载点名的技能'); }
    }
    output.push(text);
  }
  return output.join('\n');
}

export function acpServers(list: McpServerSpec[], caps: Json) {
  const pairs = (v?: Record<string, string>) => Object.entries(v ?? {}).map(([name, value]) => ({ name, value }));
  return list.map(s => {
    if (s.transport === 'stdio') return { name: s.name, command: s.command, args: s.args ?? [], env: pairs(s.env) };
    if (!caps[s.transport]) throw fault('UNSUPPORTED', 'CLI 不支持所选 MCP 传输方式');
    return { name: s.name, type: s.transport, url: s.url, headers: pairs(s.headers) };
  });
}

export function external(r: ResolvedResources) {
  const list = r.mcp.filter(m => !r.tools.only || r.tools.only.some(id => id.startsWith('mcp__' + m.name + '__')));
  for (const m of list) {
    if (m.name.toLowerCase() === 'cosyee') throw fault('INVALID_ARGUMENT', 'MCP 服务名 cosyee 已保留');
    if (m.transport === 'stdio') continue;
    if (r.tools.only || r.tools.disable?.some(id => id.startsWith('mcp__' + m.name + '__')) ||
      r.tools.disableCategories?.length)
      throw fault('UNSUPPORTED', '无法逐项验证外部 MCP 工具过滤，请移除该服务');
  }
  return list;
}

type Emit = (e: DriverEvent) => void;
type Waiting = { finish: (value: string) => void };
const answer = (text: string, isError = false): CosyeeToolResult => ({ content: [{ type: 'text', text }], isError });

/** 同一位置上的 Pi 扩展和 ACP stdio MCP 只连私有管道，不开放 TCP 或向 CLI 传宿主凭据。 */
export class ToolBridge {
  private readonly clients = new Set<Socket>();
  private readonly server = new PrivateListener(socket => this.accept(socket));
  private readonly waiting = new Map<string, Waiting>();
  private readonly service: ReturnType<typeof createCosyeeMcp>;
  private readonly relays: StdioRelay[] = [];
  private readonly running = new Set<DriverProcess>();
  private disconnected = false;
  private listed = false;
  private active = 0;
  private turn = new AbortController();
  private current: ResolvedResources;
  private policy: EffectiveToolPolicy;
  private closed = false;
  private readonly bootTools: CapabilityToolSpec[];
  tools: CapabilityToolSpec[];
  readonly pipe: string;
  turnId?: string;
  seen?: (tools: string[], active: string[]) => void;
  /** 返回文字表示拒绝，并把原因告诉模型 */
  gate?: (name: string, input: Json) => boolean | string;
  /** 工具结果交给模型前换成截短版；null 表示用原结果 */
  shape?: (output: Json, signal: AbortSignal) => Promise<string | null>;

  constructor(private ctx: DriverContext, private s: DriverStart, private emit: Emit, dir: string, private engine: string) {
    this.current = s.resources;
    this.policy = effectivePolicy(s.resources.tools, !s.spec.policy.interactive);
    this.bootTools = capabilityTools(resolvedTools(s.resources)).filter(t => this.allowed(t));
    this.tools = this.bootTools;
    this.pipe = privatePipe(ctx, dir);
    this.service = createCosyeeMcp({ callTool: (call, o) => this.invoke(call, o!.signal!) }, s.sessionId, this.tools);
  }

  private allowed({ name, category }: CapabilityToolSpec) {
    if (name === 'EnterPlanMode' || name === 'ExitPlanMode') return false;
    return agentToolInScope(this.s.spec, name) && policyAllowed(this.engine, this.policy, 'mcp__cosyee__' + name, category);
  }

  permitted(name: string) {
    return this.tools.some(t => t.name === name);
  }

  update(resources: ResolvedResources) {
    this.current = resources;
    this.policy = effectivePolicy(resources.tools, !this.s.spec.policy.interactive);
    // inventory 和 Pi 扩展也只能看到启动时已授权、当前定义未变的工具。
    const live = new Map(capabilityTools(resolvedTools(resources)).map(t => [t.name, t]));
    this.tools = this.bootTools.filter(t => this.allowed(t) && isDeepStrictEqual(t, live.get(t.name)));
    this.service.update(this.tools);
  }

  inventory(): DriverInventory {
    const tools: DriverInventory['tools'] = this.listed ? this.tools.map(t => ({
      id: 'mcp__cosyee__' + t.name, name: t.name, source: 'cosyee', category: t.category, server: 'cosyee', visible: true,
    })) : [];
    const mcp: DriverInventory['mcp'] = this.tools.length ? [{ name: 'cosyee', source: 'cosyee',
      state: this.listed ? 'connected' : 'unknown', toolIds: tools.map(t => t.id) }] : [];
    for (const relay of this.relays) {
      const seen = relay.inventory();
      tools.push(...seen.tools);
      mcp.push(...seen.mcp);
    }
    for (const spec of this.current.mcp) {
      if (spec.transport !== 'stdio') mcp.push({ name: spec.name, source: 'session', state: 'unknown', toolIds: [] });
    }
    return { tools, mcp };
  }

  // 中继的 close 可能早于子进程确认退出而失败。保留原退出承诺，不能再发一次 stop。
  get pending() {
    if (this.running.size) return Promise.all([...this.running].map(p => p.exited));
  }

  get released() { return this.disconnected && !this.relays.length && !this.running.size; }

  async reset() {
    this.listed = false;
    if (this.relays.length) {
      const results = await bounded(Promise.allSettled(this.relays.splice(0).map(r => r.close())));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }
    const pending = this.pending;
    if (pending) await bounded(pending);
  }

  private readonly spawnRelay: DriverContext['spawn'] = (...args) => {
    const proc = this.ctx.spawn(...args);
    this.running.add(proc);
    void proc.exited.then(() => this.running.delete(proc), () => {});
    return proc;
  };

  async listen() {
    if (!this.server.listening) await this.server.listen(this.pipe);
  }

  async mcp(dir: string, pi = false): Promise<McpServerSpec[]> {
    const list = external(this.current);
    if (!this.tools.length && !list.some(m => m.transport === 'stdio')) return list;
    if (!pi && this.tools.length) await this.listen();
    const file = path.join(dir, 'stdio.mjs');
    await writeFile(file, [
      "import { connect } from 'node:net';",
      'const socket = connect(process.argv[2]);',
      "socket.on('error', () => process.exit(1));",
      "socket.on('close', () => process.exit());",
      'process.stdin.pipe(socket).pipe(process.stdout);',
    ].join('\n'), { mode: 0o600 });
    const servers: McpServerSpec[] = [];
    for (const m of list) {
      if (m.transport !== 'stdio') { servers.push(m); continue; }
      const binding = structuredClone(m);
      const relay = new StdioRelay({ ...this.ctx, spawn: this.spawnRelay }, dir, this.s, this.engine, binding, () => this.policy,
        () => !this.closed && isDeepStrictEqual(this.current.mcp.filter(s => s.name === binding.name), [binding]));
      this.relays.push(relay);
      servers.push(await relay.listen(file));
    }
    if (!pi && this.tools.length) servers.push({ name: 'cosyee', transport: 'stdio', command: resolveNodeBin(), args: [file, this.pipe] });
    return servers;
  }

  private accept(socket: Socket) {
    if (this.clients.size >= 8) return socket.destroy();
    this.clients.add(socket);
    const abort = new AbortController();
    const client = randomUUID();
    let buf = '';
    socket.on('error', () => socket.destroy()).once('close', () => {
      abort.abort();
      this.clients.delete(socket);
    });
    socket.setEncoding('utf8').on('data', chunk => {
      buf += chunk;
      if (buf.length > 8 * 1024 * 1024) return socket.destroy();
      for (;;) {
        const end = buf.indexOf('\n');
        if (end < 0) return;
        let m: Json;
        try { m = JSON.parse(buf.slice(0, end)); } catch { return socket.destroy(); }
        buf = buf.slice(end + 1);
        if (!m || typeof m.method !== 'string') return socket.destroy();
        if (this.active >= 64 || socket.writableLength > 8 * 1024 * 1024) return socket.destroy();
        this.active++;
        void this.handle(m, abort.signal, client).then(reply => {
          if (socket.writable && reply) socket.write(JSON.stringify(reply) + '\n');
        }).catch(() => {
          if (socket.writable) socket.destroy();
        }).finally(() => { this.active--; });
      }
    });
  }

  private async handle(m: Json, signal: AbortSignal, client: string) {
    const { method, params, id } = m;
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'ready': this.seen?.(params.tools, params.activeTools ?? params.tools); return reply({});
      case 'activeTools': this.seen?.(params.names, params.names); return reply({});
      case 'toolResult': return reply(await this.shape?.(params, AbortSignal.any([signal, this.turn.signal])) ?? null);
      case 'commitNotesReminder':
      case 'ackNotesReminder':
      case 'notesReminder': {
        const hook = piPipe(this);
        if (!hook || !this.turnId || params?.turnId !== this.turnId || signal.aborted || this.turn.signal.aborted) return reply(null);
        try {
          if (method === 'commitNotesReminder') return reply(hook.commit(this.turnId, params.milestone));
          if (method === 'ackNotesReminder') return reply(hook.ack(this.turnId, params.milestone));
          return reply(hook.result(this.turnId, params.toolCallId, params.isError) ?? null);
        }
        catch { return reply(null); }
      }
      case 'gate': {
        const verdict = this.gate?.(params.toolName, params.input);
        if (verdict === true && params.reminderV17 === true && piPipe(this) && this.turnId) {
          return reply({ reminderTurn: this.turnId });
        }
        return reply(verdict === true ? null : verdict || '工具已禁用');
      }
    }
    // MCP 请求号只在本连接内唯一；保留数字与字符串的区别，不改宿主 toolUseId。
    const scoped = (value: unknown) => typeof value === 'string' || typeof value === 'number'
      ? `${client}:${typeof value}:${value}` : value;
    if (id !== undefined) m.id = scoped(id);
    if (method === 'notifications/cancelled' && params && typeof params === 'object') {
      params.requestId = scoped(params.requestId);
    }
    const response = await this.service.handle(m, { turnId: this.turnId,
      toolUseId: params?._meta?.['claudecode/toolUseId'] ?? String(id), signal: AbortSignal.any([signal, this.turn.signal]) });
    if (response && response.id !== null) response.id = id;
    if (method === 'tools/list' && response && 'result' in response && Array.isArray(response.result.tools)) {
      this.listed = true;
      if (this.seen) {
        const categories = new Map(this.tools.map(t => [t.name, t.category]));
        for (const tool of response.result.tools) tool.exposure = categories.get(tool.name) === 'other' ? 'deferred' : 'direct';
      }
    }
    return response;
  }

  private async invoke(call: CosyeeToolCall, cancel: AbortSignal): Promise<CosyeeToolResult> {
    const { name, args, toolUseId } = call;
    if (this.closed || !this.turnId || !this.permitted(name)) return answer('工具当前不可用', true);
    if (name === 'AskUserQuestion') {
      if (!this.s.spec.policy.interactive) return answer('无人值守', true);
      const requestId = randomUUID();
      const questions = cleanQuestions(args.questions);
      if (!questions.length) return answer('questions 不能为空', true);
      return await new Promise<CosyeeToolResult>(resolve => {
        const finish = (text: string) => {
          this.waiting.delete(requestId);
          cancel.removeEventListener('abort', aborted);
          resolve(answer(text));
        };
        const aborted = () => {
          this.emit({ kind: 'request.closed', data: { requestId, reason: 'interrupted' } });
          finish('已取消');
        };
        this.waiting.set(requestId, { finish });
        cancel.addEventListener('abort', aborted, { once: true });
        const base = { requestId, toolUseId, at: Date.now() };
        this.emit({ kind: 'request', data: { ...base, kind: 'question', questions } });
      });
    }
    return invokeCapability(this.s.resources, this.ctx.host, call, { signal: cancel });
  }

  async reply(id: string, reply: EngineReply): Promise<ReplyResult> {
    const q = this.waiting.get(id);
    if (!q) return { ok: false, reason: 'stale' };
    if (reply.kind !== 'skip' && reply.kind !== 'answer') return { ok: false, reason: 'invalid' };
    q.finish(formatCardReply(reply));
    this.emit({ kind: 'request.closed', data: { requestId: id, reason: 'answered' } });
    return { ok: true };
  }

  cancel() { this.turn.abort(); this.turn = new AbortController(); }

  private async disconnect() {
    if (this.disconnected) return;
    this.cancel();
    this.service.close();
    for (const socket of this.clients) socket.destroy();
    if (this.server.listening) await new Promise<void>((resolve, reject) => {
      this.server.close(e => e ? reject(e) : resolve());
    });
    this.disconnected = true;
  }

  async close() {
    this.closed = true;
    const results = await Promise.allSettled([this.reset(), this.disconnect()]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
