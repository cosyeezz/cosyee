import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { EngineMessage } from '@cosyee/shared';
import type { DriverContext, DriverEvent, DriverProcess, DriverSpawnOptions, DriverStart } from '../../contract.js';
import { testDriverStart, type LegacyDriverStartInput } from '../../testing/specFixture.js';
import type { ModelRequest, ScriptStep } from '../../conformance/fixture.js';
import { createCodeBuddyAdapter } from '../codebuddy/index.js';
import { createDshAdapter } from '../dsh/index.js';
import { createKiroCliAdapter } from '../kirocli/index.js';
import { createPiAdapter } from '../pi/index.js';
import type { AdapterOptions } from './adapter.js';
import type { Family, Json } from './rpc.js';

export function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

export const cosyeeTools = [
  ['Inspect', 'read'], ['Search', 'read'], ['Change', 'edit'], ['AskUserQuestion', 'ask'],
  ['EnterPlanMode', 'plan'], ['ExitPlanMode', 'plan'],
].map(([name, category]) => ({ name, category, description: name, inputSchema: { type: 'object' } }));

/** 测试进程只看真实 argv、env、文件和 stdin。工具清单必须由连接的 MCP 返回。 */
export class FakeProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly input: Json[] = [];
  readonly sockets: Socket[] = [];
  readonly tools: string[] = [];
  /** 正在运行的后台任务，值是结束它的方法。 */
  readonly jobs = new Map<string, (state: 'done' | 'failed' | 'stopped') => void>();
  readonly args;
  readonly env;
  readonly process: DriverProcess;
  readonly done = barrier();
  readonly pi;
  private serial = 0;
  private promptLoads = 0;
  private active?: Json;
  private call?: (method: string, params?: Json) => Promise<Json>;
  private model = 'one';
  private effort: string | undefined;
  private system = '';
  private file?: string;
  private compact = false;
  private loaded = false;
  sid = randomUUID() as string;
  ended = false;

  constructor(readonly owner: FakeCli, readonly command: string, args: readonly string[], o?: DriverSpawnOptions) {
    // 外部 stdio MCP 子进程始终按 JSON-RPC 应答，即使宿主引擎是 Pi。
    this.pi = owner.type === 'pi' && command !== 'fixture-mcp';
    this.args = [...args];
    this.env = o?.env ?? {};
    const child = Object.assign(new EventEmitter(), { stdin: this.stdin, stdout: this.stdout, stderr: this.stderr });
    this.process = {
      pid: 100 + owner.children.length, child: child as unknown as DriverProcess['child'],
      exited: this.done.wait.then(() => ({ code: 0, signal: null })),
      stop: async () => {
        await owner.beforeStop?.(this);
        this.end();
      },
    };
    if (args[0] === '--version') {
      queueMicrotask(() => { this.stdout.write(owner.version); this.end(); });
    }
    createInterface({ input: this.stdin }).on('line', line => {
      const m = JSON.parse(line);
      this.input.push(m);
      queueMicrotask(() => { void this.receive(m).catch(e => { owner.errors.push(e); this.end(); }); });
    });
  }

  arg(flag: string) { const i = this.args.indexOf(flag); return i < 0 ? undefined : this.args[i + 1]; }
  async callCosyee(method: string, params: Json = {}) { return this.call!(method, params); }
  end() {
    if (this.ended) return;
    this.ended = true;
    this.jobs.clear();
    for (const socket of this.sockets) socket.destroy();
    this.stdin.end();
    this.stdout.end();
    this.stderr.end();
    this.done.release();
  }
  send(m: Json) { if (!this.ended) this.stdout.write(JSON.stringify(m) + '\n'); }
  update(update: Json) { this.send({ method: 'session/update', params: { sessionId: this.sid, update } }); }
  reply(m: Json, result: Json = {}) {
    this.send(this.pi ? { type: 'response', success: true, id: m.id, data: result } : { jsonrpc: '2.0', id: m.id, result });
  }
  reject(m: Json, error: Json) {
    this.send(this.pi ? { type: 'response', success: false, id: m.id, error } : { jsonrpc: '2.0', id: m.id, error });
  }
  private client(pipe: string) {
    const socket = connect(pipe);
    this.sockets.push(socket);
    const pending = new Map<number, (v: Json) => void>();
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { for (const resolve of pending.values()) resolve({}); });
    createInterface({ input: socket }).on('line', line => {
      const m = JSON.parse(line);
      pending.get(m.id)?.(m.result ?? m.error);
      pending.delete(m.id);
    });
    return (method: string, params = {}) => new Promise<Json>(resolve => {
      const id = ++this.serial;
      pending.set(id, resolve);
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  private async list(name: string, pipe: string) {
    const call = this.client(pipe);
    await call('initialize', { protocolVersion: '2025-03-26' });
    const { tools } = await call('tools/list');
    if (name === 'cosyee') this.call = call;
    for (const t of tools) this.tools.push(name === 'cosyee' ? t.name : 'mcp__' + name + '__' + t.name);
  }

  private async startPi() {
    this.loaded = true;
    this.file = this.arg('--session') ?? path.join(this.arg('--session-dir')!, this.arg('--session-id')! + '.jsonl');
    this.system = readFileSync(this.arg('--append-system-prompt')!, 'utf8');
    const excluded = this.arg('--exclude-tools')?.split(',') ?? [];
    this.tools.push(...JSON.parse(this.env.COSYEE_PI_BOOT_ACTIVE_NATIVE!).filter((n: string) => !excluded.includes(n)));
    const config = this.arg('--mcp-config');
    if (config) {
      const servers = JSON.parse(readFileSync(config, 'utf8')).mcpServers;
      for (const [name, spec] of Object.entries<Json>(servers)) await this.list(name, spec.args[1]);
    }
    await this.list('cosyee', this.env.COSYEE_PI_PIPE!);
    await this.call!('ready', { tools: this.tools, activeTools: this.tools });
  }

  private async startAcp(m: Json) {
    const p = m.params;
    this.sid = p.sessionId ?? this.sid;
    this.loaded = true;
    if (p.sessionId) {
      this.update({ sessionUpdate: 'agent_message_chunk', content: { text: 'old' } });
      this.update({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'turn_completion',
        turnId: 'old', promptTurnSummaries: [{ usage: 42 }] } } });
    }
    for (const server of p.mcpServers) if (server.command) await this.list(server.name, server.args[1]);
    // 固定原生候选集独立于 Cosyee 和客户端工具，按 CLI 实际接收的配置解释。
    if (this.owner.type === 'codebuddy') {
      const settings = this.arg('--settings');
      const deny = settings ? JSON.parse(readFileSync(settings, 'utf8')).permissions?.deny ?? [] : [];
      const append = this.arg('--append-system-prompt');
      if (append) this.system = append;
      if (this.arg('--tools') !== '') this.tools.push(...['Read', 'Edit', 'AskUserQuestion', 'Skill'].filter(n => !deny.includes(n)));
    }
    if (this.owner.type === 'dsh') {
      const patches = JSON.parse(readFileSync(this.arg('--patch')!, 'utf8')) as Json[];
      const disabled = patches.filter((p: Json) => p.disabled).map((p: Json) => p.id);
      this.tools.push(...['tool-fs', 'tool-bash', 'user-questions', 'plan-mode', 'skill'].filter(n => !disabled.includes(n)));
      this.compact = this.args.filter(a => a === '--patch').length > 1;
      await this.loadPatchPrompt(patches);
    }
    if (this.owner.type === 'kirocli') {
      const agent = p._meta.kiro.customAgents.find((a: Json) => a.id === p._meta.kiro.modeId);
      this.system = agent.prompt;
      if (agent.tools === '*') this.tools.push(...['fs_read', 'fs_write', 'ask_user_question', 'skill'].filter(n => !agent.excludedTools.includes(n)));
    }
    const efforts = ['low', 'high'].map(value => ({ value }));
    const options = ['one', 'two'].map(value => ({ value, description: 'test' }));
    const data = this.owner.type === 'codebuddy' ? { models: { currentModelId: this.model,
      availableModels: options.map(o => ({ modelId: o.value, _meta: { effortOptions: efforts } })) } } :
      { configOptions: [{ id: 'model', currentValue: this.model, options },
        ...(this.owner.type === 'dsh' ? [{ id: 'reasoning_effort', options: efforts }] : [])] };
    this.reply(m, { sessionId: this.sid, ...data });
  }

  /** 模拟 dsh loader 加载 --patch 插入的 file: 插件，并按 systemPrompt.interpolate 组装文本。 */
  private async loadPatchPrompt(patches: Json[]) {
    const sections: { order: number; text: string }[] = [];
    for (const patch of patches) {
      for (const row of (patch.insert as Json[] | undefined) ?? []) {
        if (typeof row?.name !== 'string' || !row.name.startsWith('file:')) continue;
        const mod = await import(row.name + '?cosyee=' + (++this.promptLoads));
        mod.apply({
          systemPrompt: {
            getSectionOrder: () => 10200,
            section: (s: Json) => {
              if (typeof s?.text !== 'string') return;
              if (s.interpolate !== false && /\{\{/.test(s.text)) throw new Error('mock dsh 未禁止变量插值');
              sections.push({ order: Number(s.order) || 0, text: s.text.trim() });
            },
          },
        });
      }
    }
    if (sections.length) this.system = sections.sort((a, b) => a.order - b.order).map(s => s.text).join('\n\n');
  }

  private async receive(m: Json) {
    if (this.command === 'fixture-mcp') return this.reply(m, m.method === 'tools/list' ? { tools: [{ name: 'sample' }] } : {});
    if (this.owner.intercept?.(m, this)) return;
    const p = m.params;
    switch (m.method ?? m.type) {
      case 'initialize': return this.reply(m, { protocolVersion: 1, agentCapabilities: {} });
      case 'session/new': case 'session/load': case 'session/resume': return this.startAcp(m);
      case 'session/set_model': this.model = p.modelId; break;
      case 'session/set_config_option':
        if (p.configId === 'mode') this.model = 'auto';
        if (p.configId === 'model') this.model = p.value;
        if (['reasoning_effort', 'thought_level'].includes(p.configId)) this.effort = p.value;
        return this.reply(m, { configOptions: [{ id: p.configId, currentValue: p.value }] });
      case 'get_state':
        if (!this.loaded) await this.startPi();
        return this.reply(m, { sessionFile: this.file, model: { provider: 'test', id: this.model }, thinkingLevel: this.effort });
      case 'get_available_models':
        return this.reply(m, { models: ['one', 'two'].map(id => ({ provider: 'test', id, reasoning: true, input: ['text', 'image'] })) });
      case 'set_model': this.model = m.modelId; break;
      case 'set_thinking_level': this.effort = m.level; break;
      case 'clone': case 'fork': this.file += '.fork'; break;
      case 'get_fork_messages': return this.reply(m, { messages: [{ entryId: 'entry' }] });
      case 'switch_session': this.file = m.sessionPath; break;
      case 'compact':
        this.send({ type: 'compaction_start', reason: 'manual' });
        this.send({ type: 'compaction_end', result: { tokensBefore: 100, usage: { input: 5 } } });
        break;
      case '_kiro/session/compact':
        this.update({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'summarization_completed' } } });
        return this.reply(m, { success: true });
      case '_codebuddy.ai/session/cancelBackgroundTask': {
        const id = String(p.terminalId).slice('terminal-'.length);
        const found = this.jobs.has(id);
        this.jobs.get(id)?.('stopped');
        return this.reply(m, { outcome: found ? 'cancelled' : 'not_found' });
      }
      case '_kiro/job/cancel': {
        const found = this.jobs.has(p.jobId);
        this.jobs.get(p.jobId)?.('stopped');
        return this.reply(m, { jobs: found ? [{ id: p.jobId, confirmed: true }] : [] });
      }
      case 'prompt': case 'session/prompt': case 'steer': return this.play(m);
      case 'abort': case 'session/cancel': {
        const active = this.active;
        this.active = undefined;
        if (this.pi) {
          this.reply(m);
          this.send({ type: 'agent_settled', aborted: true });
        } else if (active) this.reply(active, { stopReason: 'cancelled' });
        return;
      }
      case 'extension_ui_response': case undefined: return;
    }
    this.reply(m);
  }

  log(usage: Json = { inputTokens: 5, outputTokens: 2 }) {
    const dir = path.join(this.env.DSH_HOME!, 'sessions', 'project', this.sid);
    mkdirSync(dir, { recursive: true });
    const entries = [{ type: 'turn/start' }, { type: 'assistant/message', data: { message: { id: 'mid' }, usage } }, { type: 'turn/end' }];
    appendFileSync(path.join(dir, 'session.v4.jsonl'), entries.map(e => JSON.stringify({ type: e.type, data: { turn: 1, ...e.data } }) + '\n').join(''));
  }

  private async play(m: Json) {
    let text: string = this.pi ? m.message : m.params.prompt[0].text;
    const prefix = /^<system-instructions>\n([\s\S]*?)\n<\/system-instructions>\n\n/.exec(text);
    if (prefix) { this.system = prefix[1]; text = text.slice(prefix[0].length); }
    const msg: EngineMessage = { messageId: m.id.slice(m.id.indexOf(':') + 1), content: [
      { type: 'text', text }, ...(m.images ?? []).map((i: Json) => ({ type: 'image', data: i.data, mediaType: i.mimeType })),
    ] };
    if (m.type === 'steer') {
      this.owner.requests.at(-1)!.messages.push(msg);
      return this.reply(m);
    }
    this.active = m;
    const skills = [...this.system.matchAll(/^\/(\S+) .*SKILL\.md$/gm)].map(m => m[1]);
    if (text.includes('BODY-demo')) skills.push('demo');
    this.owner.requests.push({ model: this.pi ? 'test/' + this.model : this.model,
      effort: this.effort, skills, systemPrompt: this.system, tools: [...this.tools], messages: [msg] });
    if (this.pi) this.reply(m);
    let background: string | undefined;
    for (const step of this.owner.scripts.shift() ?? []) {
      if (this.active !== m || this.ended) return;
      if (step.kind === 'gate') await this.owner.gate(step.id).wait;
      if (this.active !== m || this.ended) return;
      if (step.kind === 'crash') return this.end();
      if (step.kind === 'background') {
        background = step.taskId;
        if (!this.pi) this.startJob(background);
        continue;
      }
      if (step.kind === 'text') {
        if (this.pi) this.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: step.text } });
        else this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.text }, messageId: 'mid' });
      }
      if (step.kind === 'tool') {
        if (this.pi) {
          this.send({ type: 'tool_execution_start', toolCallId: 't', toolName: step.name, args: step.input });
          this.send({ type: 'tool_execution_end', toolCallId: 't', result: step.result });
        } else {
          this.update({ sessionUpdate: 'tool_call', toolCallId: 't', title: step.name, rawInput: step.input });
          this.update({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', rawOutput: step.result });
        }
      }
      if (step.kind === 'question' || step.kind === 'plan') {
        await this.call!('tools/call', { name: step.kind === 'question' ? 'AskUserQuestion' : 'ExitPlanMode', arguments: step });
      }
      if (step.kind === 'fail') {
        const error = { message: step.code, retryAt: step.retryAt };
        if (!this.pi) return this.reject(m, error);
        this.send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: error } });
        return this.send({ type: 'agent_settled' });
      }
      if (step.kind === 'end') break;
    }
    if (this.active !== m || this.ended) return;
    this.active = undefined;
    if (this.pi) {
      this.send({ type: 'message_end', message: { role: 'assistant', usage: { input: 5, output: 2 } } });
      this.send({ type: 'agent_settled' });
    } else {
      this.finishUsage(text);
      this.reply(m, { stopReason: 'end_turn' });
    }
    // 等驱动把本轮收尾（dsh 结束时会读盘修正用量）再发下一轮，避免撞进当前回合。
    if (background) setTimeout(() => {
      // 已被停止的任务不再续轮。
      if (this.ended || !this.pi && !this.jobs.has(background)) return;
      this.jobs.get(background)?.('done');
      void this.spontaneous();
    }, 50);
  }

  /** 按三家各自的真实协议上报后台命令：启动、结束、停止。 */
  startJob(id: string) {
    const toolCallId = 'run_command_' + id;
    const command = 'sleep ' + id;
    const startedAt = Date.now();
    if (this.owner.type === 'codebuddy') {
      const terminalId = 'terminal-' + id;
      this.update({ sessionUpdate: 'tool_call', toolCallId, title: 'Bash', rawInput: { command, description: '后台', run_in_background: true } });
      this.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'terminal', terminalId }],
        rawOutput: { type: 'text', text: 'Command running in background with task_id: ' + id } });
      this.jobs.set(id, state => {
        this.jobs.delete(id);
        this.update({ sessionUpdate: 'terminal_update', terminalId, exitStatus: { exitCode: state === 'done' ? 0 : 1, signal: null },
          ...(state === 'stopped' && { _meta: { 'codebuddy.ai': { end: { reason: 'cancelled' } } } }) });
      });
    } else if (this.owner.type === 'kirocli') {
      const job = (status: string, extra: Json = {}) => this.send({ method: '_kiro/job/update', params: { sessionId: this.sid, id,
        kind: 'command', description: '后台', startedAt: new Date(startedAt).toISOString(), status, ...extra } });
      this.update({ sessionUpdate: 'tool_call', toolCallId, title: 'execute_pwsh', rawInput: { command } });
      job('running');
      this.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: 'started',
        _meta: { kiro: { job: { id, kind: 'command', outputFile: path.join(this.owner.root, id + '.log') } } } });
      this.jobs.set(id, state => {
        this.jobs.delete(id);
        job(state === 'done' ? 'completed' : state === 'stopped' ? 'cancelled' : 'failed', { endedAt: new Date().toISOString() });
      });
    } else {
      const dir = path.dirname(this.arg('--patch')!);
      const pipe = JSON.parse(/^const pipe = (.+);$/m.exec(readFileSync(path.join(dir, 'cosyee.dsh-shared.mjs'), 'utf8'))![1]);
      const call = this.client(pipe);
      const report = (event: string, data: Json) => void call('toolResult', { kind: 'dsh', event, id, ...data });
      const stops = path.join(dir, 'stop');
      const timer = setInterval(() => {
        if (this.ended) return clearInterval(timer);
        for (const name of existsSync(stops) ? readdirSync(stops) : []) {
          let request: Json;
          try { request = JSON.parse(readFileSync(path.join(stops, name), 'utf8')); } catch { continue; }
          if (request.id !== id) continue;
          rmSync(path.join(stops, name), { force: true });
          this.jobs.get(id)?.('stopped');
          report('stopped', { stopped: true });
        }
      }, 10);
      report('job', { jobKind: 'shell', command, toolUseId: toolCallId, outputPath: path.join(dir, 'jobs', id + '.log'), state: 'running', startedAt });
      this.jobs.set(id, state => {
        clearInterval(timer);
        this.jobs.delete(id);
        report('job', { state, startedAt, endedAt: Date.now() });
      });
    }
  }

  private finishUsage(text = '') {
    if (this.owner.type === 'dsh') {
      this.update({ sessionUpdate: 'usage_update', used: this.compact ? 3000 : 10_000, size: 100_000 });
      this.log();
    } else if (this.owner.type === 'codebuddy') {
      if (text.startsWith('/compact')) this.update({ sessionUpdate: 'agent_message_chunk', _meta: { 'codebuddy.ai/isCompactInternal': true } });
      this.update({ sessionUpdate: 'usage_update', used: 8000, size: 100000,
        _meta: { 'codebuddy.ai/messageId': randomUUID(), usage: { prompt_tokens: 5, completion_tokens: 2 } } });
    } else this.update({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'turn_completion',
      executionId: randomUUID(), promptTurnSummaries: [{ unit: 'credit', usage: 0.5 }] } } });
  }

  /** 后台任务结束后的自发回合：没有用户消息，由协议事件开启和收尾。 */
  private async spontaneous() {
    if (this.ended) return;
    const steps = this.owner.scripts.shift() ?? [];
    this.owner.requests.push({ model: this.pi ? 'test/' + this.model : this.model, effort: this.effort,
      skills: [...this.system.matchAll(/^\/(\S+) .*SKILL\.md$/gm)].map(m => m[1]), systemPrompt: this.system,
      tools: [...this.tools], messages: [] });
    if (this.pi) this.send({ type: 'agent_start' });
    else this.send({ jsonrpc: '2.0', method: 'cosyee/turn/start', params: { sessionId: this.sid } });
    for (const step of steps) {
      if (this.ended) return;
      if (step.kind === 'text') {
        if (this.pi) this.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: step.text } });
        else this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.text }, messageId: 'mid' });
      }
      if (step.kind === 'end') break;
    }
    if (this.pi) {
      this.send({ type: 'message_end', message: { role: 'assistant', usage: { input: 5, output: 2 } } });
      this.send({ type: 'agent_settled' });
    } else {
      this.finishUsage();
      this.send({ jsonrpc: '2.0', method: 'cosyee/turn/end', params: { sessionId: this.sid } });
    }
  }
}

export class FakeCli {
  readonly root = mkdtempSync(path.join(tmpdir(), 'cosyee-engine-D-'));
  readonly children: FakeProcess[] = [];
  readonly requests: ModelRequest[] = [];
  readonly scripts: ScriptStep[][] = [];
  readonly gates = new Map<string, ReturnType<typeof barrier>>();
  readonly errors: unknown[] = [];
  readonly home = path.join(this.root, 'account');
  readonly events: DriverEvent[] = [];
  readonly ctx: DriverContext;
  readonly options: AdapterOptions;
  readonly adapter;
  intercept?: (m: Json, child: FakeProcess) => boolean;
  beforeStop?: (child: FakeProcess) => Promise<void>;
  version = 'v24.22.3';

  constructor(readonly type: Family) {
    mkdirSync(this.home);
    writeFileSync(path.join(this.root, 'SKILL.md'), 'BODY-demo');
    this.options = {
      machine: 'local', accounts: async () => [
        { id: 'a', label: 'A', home: this.home, isDefault: true, state: 'ready' },
        { id: 'bad', label: 'B', home: this.home, state: 'disabled' },
      ],
      install: async () => ({ kind: 'npm', package: type, bin: type, version: '1' }),
      locate: async () => ({ command: process.execPath, args: ['fake-' + type] }),
      quota: async () => [{ id: 'test', label: 'test', usedPercent: null }],
    };
    this.adapter = type === 'pi' ? createPiAdapter(this.options) : type === 'codebuddy' ? createCodeBuddyAdapter(this.options)
      : type === 'dsh' ? createDshAdapter(this.options) : createKiroCliAdapter({ ...this.options, instances: {
        async forAccount() {
          return { url: 'local', credentialId: 1, async quota() { return []; }, async apiKey() { return null; },
            async accessToken() { throw new Error('unexpected'); } };
        },
      } });
    this.ctx = {
      machine: 'local', workDir: this.root, platform: process.platform,
      spawn: (cmd, args, o) => {
        const child = new FakeProcess(this, cmd, args, o);
        this.children.push(child);
        return child.process;
      },
      async fetch() { throw new Error('network disabled'); }, log() {},
      host: { async callTool() { return { content: [{ type: 'text', text: 'called' }] }; },
        async api() { throw new Error('unexpected'); },
        call: (op, payload) => this.adapter.hostCall!(op, payload, { accountId: 'a' }) },
    };
  }
  get child() { return this.children.at(-1)!; }
  gate(id: string) {
    if (!this.gates.has(id)) this.gates.set(id, barrier());
    return this.gates.get(id)!;
  }
  async spec(overrides: Partial<LegacyDriverStartInput> = {}): Promise<DriverStart> {
    return testDriverStart(this.type, {
      sessionId: 'session', account: { accountId: 'a', ...await this.adapter.site('a', 'host') },
      cwd: this.root, kind: 'chat', unattended: false, ephemeral: false, systemPrompt: 'instructions',
      resources: { revision: '1', tools: {}, skills: [], mcp: [], cosyeeTools: [] },
      ...overrides,
    });
  }
  cleanup() {
    for (const gate of this.gates.values()) gate.release();
    for (const child of this.children) child.end();
    rmSync(this.root, { recursive: true, force: true, maxRetries: 3 });
    if (this.errors.length) throw this.errors[0];
  }
}

export const turn = (text = 'test') => ({ turnId: randomUUID(), messages: [
  { messageId: randomUUID(), source: 'user' as const, content: [{ type: 'text' as const, text }] },
] });
