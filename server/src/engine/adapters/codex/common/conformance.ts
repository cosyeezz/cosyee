// 原版接口套件使用内存管道上的假 CLI。捕获点只有 JSON-RPC、CLI 参数和 MCP 的实际响应。
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { DriverContext } from '../../../contract.js';
import { createConformanceDir, type ConformanceFixture, type ModelRequest, type ScriptStep } from '../../../conformance/fixture.js';
import { createHostTestRegistry } from '../../../runtime/testing.js';
import { createAgyAdapter, createCodexAdapter } from '../../../host/codexFamily.js';
import { mcp, tools } from './fixture.js';
import type { Family } from './resources.js';
import type { Json } from './rpc.js';

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const external = 'http://example.invalid/mcp';
const serverTools = [{ name: 'project_lookup' }];

/** 由调用方管理目录和注册中心，允许两套 RPC 在同一宿主并存。 */
export async function scriptedCli(type: Family, cwd: string) {
  const codex = type === 'codex';
  const home = path.join(cwd, 'account');
  await mkdir(path.join(home, 'log'), { recursive: true });
  if (!codex) await mkdir(path.join(home, 'daemon'), { recursive: true });
  await writeFile(path.join(home, codex ? 'auth.json' : 'antigravity-oauth-token'), '{}');
  await writeFile(path.join(cwd, 'SKILL.md'), 'demo instructions');
  const accounts = {
    list: () => ({ list: ['a', 'disabled'].map(id => ({ id, label: id, active: id === 'a', disabled: id !== 'a', loggedIn: true })) }),
    accountFor: (id: string) => id === 'a' ? { dir: home } : null,
  };
  const adapter = (codex ? createCodexAdapter : createAgyAdapter)({ machine: 'local', accounts, cli: { command: 'fake-' + type, version: codex ? '0.177.1' : undefined } });
  const scripts: (ScriptStep & { agent?: { id: string; phase: string; stream: boolean } })[][] = [];
  const gates = new Map<string, ReturnType<typeof barrier>>();
  const gate = (id: string) => {
    if (!gates.has(id)) gates.set(id, barrier());
    return gates.get(id)!;
  };
  const holds = new Map<string, { entered: ReturnType<typeof barrier>; resume: ReturnType<typeof barrier> }>();
  const requests: ModelRequest[] = [];
  const wire: Json[] = [];
  const processes = new Set<number>();
  let serial = 0;
  let inherited = false;
  let sticky = false;
  let baseline: Json | undefined;
  let errors = 0;

  const spawn: DriverContext['spawn'] = (_, args, o) => {
    const pid = ++serial;
    processes.add(pid);
    const stdin = new PassThrough(), stdout = new PassThrough();
    const child = Object.assign(new PassThrough(), { stdin, stdout }) as unknown as ChildProcess;
    const stopped = barrier();
    const exited = stopped.wait.then(() => ({ code: 0, signal: null }));
    let sid = o?.env?.COSYEE_SESSION_ID ?? '';
    let history: Json[] = [];
    let model = 'base', effort = 'low', systemPrompt = '', url = '';
    let table: string[] = [];
    const agentIndex = args.indexOf('--agent');
    const agentName = agentIndex >= 0 ? args[agentIndex + 1] : undefined;
    const geminiIndex = args.indexOf('--gemini-dir');
    const geminiDir = geminiIndex >= 0 ? args[geminiIndex + 1] : undefined;
    let agentTools: string[] | undefined;
    if (agentName && geminiDir) {
      const file = path.join(geminiDir, 'config', 'agents', agentName + '.md');
      if (existsSync(file)) {
        const match = /^tools:\s*\[(.*?)\]/m.exec(readFileSync(file, 'utf8'));
        if (match) agentTools = match[1].split(',').map(s => s.trim()).filter(Boolean);
      }
    }
    const sessions = new Map<string, { url: string; table: string[]; systemPrompt: string; sid: string }>();
    const turns = new Map<string, { abort: ReturnType<typeof barrier>; turnId: string; id: number; request: ModelRequest }>();
    const pending = new Map<string, () => void>();
    function stop() {
      for (const t of turns.values()) t.abort.release();
      turns.clear();
      stdin.end();
      stdout.end();
      processes.delete(pid);
      stopped.release();
    }
    const send = (msg: Json) => { if (processes.has(pid)) stdout.write(JSON.stringify(msg) + '\n'); };
    const answer = (id: number, result: Json) => send({ id, result });
    const update = (sessionId: string, data: Json) => send({ method: 'session/update', params: { sessionId, update: data } });
    const notify = (threadId: string, method: string, params: Json) => send({ method, params: { threadId, ...params } });
    const end = (thread: string, status: string, error?: Json) => {
      const t = turns.get(thread);
      if (!t) return;
      turns.delete(thread);
      t.abort.release();
      if (codex) notify(thread, 'turn/completed', { turn: { id: t.turnId, status, error } });
      else if (error) send({ id: t.id, error });
      else answer(t.id, { stopReason: status === 'interrupted' ? 'cancelled' : 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } });
    };
    function message(id: string, input: Json[]) {
      return { messageId: id, content: input.map(b => b.type === 'text' ? { type: 'text' as const, text: b.text } :
        { type: 'image' as const, data: b.data ?? b.url, path: b.path }) };
    }

    async function play(thread: string, id: number, p: Json, native = false) {
      const turnId = randomUUID();
      const s = sessions.get(thread)!;
      const input = p.input ?? p.prompt ?? [];
      const request: ModelRequest = {
        tools: [...s.table], systemPrompt: s.systemPrompt, model: p.model ?? model, effort: p.effort ?? effort,
        skills: [...s.systemPrompt.matchAll(/^- (\S+) /gm)].map(m => m[1]),
        messages: native ? [] : [message(p.clientUserMessageId ?? p._meta?.messageIds[0], input)],
      };
      for (const b of input) {
        const skill = /<skill-content name="([^"]+)">/.exec(b.text ?? '');
        if (skill) request.skills.push(skill[1]);
      }
      requests.push(request);
      const t = { id, turnId, abort: barrier(), request };
      turns.set(thread, t);
      if (codex) {
        const turn = { id: turnId, status: 'inProgress' };
        history.push({ id: turnId, items: [{ type: 'userMessage', clientId: p.clientUserMessageId }] });
        notify(thread, 'turn/started', { turn });
        if (!native) answer(id, { turn });
      }
      const steps = scripts.shift() ?? [{ kind: 'text', text: 'ok' }];
      let again = false;
      for (const step of steps) {
        if (turns.get(thread) !== t) return;
        if (step.kind === 'gate') await Promise.race([gate(step.id).wait, t.abort.wait]);
        if (step.kind === 'crash') return stop();
        if (step.kind === 'background') again = true;
        if (step.kind === 'fail') return end(thread, 'failed', { message: step.code, retryAt: step.retryAt });
        if (step.kind === 'text') {
          if (codex) {
            const { id = 'a', phase, stream = true } = step.agent ?? {};
            if (stream) notify(thread, 'item/agentMessage/delta', { turnId, itemId: id, delta: step.text });
            if (phase) notify(thread, 'item/completed', { turnId, item: { type: 'agentMessage', id, phase, text: step.text } });
          }
          else update(thread, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.text } });
        }
        if (step.kind === 'tool') {
          const toolCallId = randomUUID();
          if (codex) notify(thread, 'item/completed', { turnId, item: { id: toolCallId, type: 'mcpToolCall',
            server: 'cosyee', tool: step.name, arguments: step.input, result: { content: [{ text: step.result }] } } });
          else update(thread, { sessionUpdate: 'tool_call', toolCallId, status: 'completed',
            name: step.name, rawInput: step.input, rawOutput: step.result });
        }
        if (step.kind === 'plan') await mcp(s.url, 'tools/call', { name: 'ExitPlanMode', arguments: { plan: step.plan } });
        if (step.kind === 'question') {
          const done = barrier();
          pending.set(turnId, done.release);
          const q = step.questions[0];
          send(codex ? { id: turnId, method: 'item/tool/requestUserInput', params: { threadId: thread, turnId,
            questions: step.questions.map((x, i) => ({ ...x, id: String(i) })) } } :
            { id: turnId, method: 'elicitation/create', params: { message: q.question, requestedSchema: {
              properties: { value: { oneOf: q.options.map(o => ({ title: o.label, const: o.label })) } },
            } } });
          await Promise.race([done.wait, t.abort.wait]);
        }
        if (step.kind === 'end') break;
      }
      if (turns.get(thread) !== t) return;
      if (codex) {
        const last = { inputTokens: 5, outputTokens: 1, totalTokens: 6, cachedInputTokens: 2 };
        notify(thread, 'thread/tokenUsage/updated', { turnId, tokenUsage: { last, total: { ...last, totalTokens: 6 * history.length } } });
      } else update(thread, { sessionUpdate: 'usage_update', used: 6, size: 1000 });
      end(thread, 'completed');
      if (again) await play(thread, id, {}, true);
    }

    async function receive({ id, method, params: p }: Json) {
      if (!method) return pending.get(id)?.();
      wire.push({ pid, method, p, args });
      const reply = (value: Json = {}) => answer(id, value);
      const thread = p.threadId ?? p.sessionId;
      switch (method) {
        case 'initialize':
          if (!codex) {
            await writeFile(path.join(home, 'log', 'acp-server-test-' + pid + '.log'), 'listening on random port at 55555 for HTTP');
            await writeFile(path.join(home, 'daemon', 'cli_55555.json'), JSON.stringify({
              pid, httpsPort: 55554, httpPort: 55555, lsVersion: '1.6.5', csrfToken: 'csrf-test-' + pid, subclientType: 1,
            }));
          }
          return reply({ userAgent: 'codex/0.177.1' });
        case 'initialized': return;
        case 'config/read': return reply({ config: { mcp_servers: inherited ?
          { demo: { enabled: sticky || !args.some(a => a.includes('"demo"={ enabled=false }')) } } : {} } });
        case 'model/list': return reply({ data: ['base', 'other'].map(model => ({ model, inputModalities: ['text', 'image'],
          supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' })) });
        case 'account/read': return reply({ account: { type: 'chatgpt' } });
        case 'account/rateLimits/read': return reply({ rateLimits: { primary: { usedPercent: 20 } } });
        case 'session/set_model':
          [model, effort] = p.modelId.split('-');
          return reply();
        case 'session/set_config_option': effort = p.value; return reply();
        case 'session/fork': return reply({ sessionId: randomUUID() });
        case 'thread/fork': return reply({ thread: { id: randomUUID() } });
        case 'thread/revert': return reply({ thread: { id: thread } });
        case 'thread/turns/list': return reply({ data: history });
        case 'thread/compact/start': {
          const turnId = randomUUID();
          reply();
          notify(thread, 'turn/started', { turn: { id: turnId } });
          notify(thread, 'item/completed', { turnId, item: { id: 'c', type: 'contextCompaction' } });
          return notify(thread, 'turn/completed', { turn: { id: turnId, status: 'completed' } });
        }
        case 'thread/start':
        case 'thread/resume':
        case 'session/new':
        case 'session/load': {
          const key = thread ?? randomUUID();
          const server = (name: string) => p.config?.['mcp_servers.' + name] ?? p.mcpServers?.find((m: Json) => m.name === name);
          url = server('cosyee')?.url ?? '';
          table = url ? (await mcp(url, 'tools/list')).tools.map((t: Json) => t.name) : [];
          if (server('demo')?.url === external && server('demo').enabled !== false) table.push(...serverTools.map(t => t.name));
          if (codex) {
            sid = p.config['shell_environment_policy.set.COSYEE_SESSION_ID'];
            if (p.config['features.shell_tool'] !== false) table.push('exec_command', 'write_stdin', 'apply_patch');
            if (p.config['features.view_image'] !== false) table.push('view_image');
            if (p.config.web_search !== 'disabled') table.push('web_search');
            if (p.config['features.multi_agent_v2.disable_native_tools'] !== true) {
              table.push('spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent');
            }
          } else {
            // Agy 1.6.0 自定义 agent 的 tools 白名单真实决定模型工具表；
            // fixture 只模拟可配置部分（manage_task 与 MCP meta 自动加入是不可控限制，见 C.md）。
            table.push(...(agentTools ?? []));
            if (agentTools?.length && (p.mcpServers ?? []).length) {
              table.push('call_mcp_tool', 'list_resources', 'read_resource');
            }
            table = [...new Set(table)];
          }
          systemPrompt = p.developerInstructions ?? p._meta?.antigravity?.systemPrompt?.append ?? '';
          sessions.set(key, { sid, url, table, systemPrompt });
          if (baseline && method === 'thread/resume') notify(thread, 'thread/tokenUsage/updated', { tokenUsage: baseline });
          return reply(codex ? { thread: { id: key } } : { sessionId: key, models: {
            currentModelId: 'base-low', availableModels: ['base-low', 'other-high'].map(modelId => ({ modelId })),
          } });
        }
        case 'mcpServerStatus/list': return reply({ data: sessions.get(thread)?.table.includes('project_lookup') ?
          [{ name: 'demo', tools: serverTools }] : [] });
        case 'turn/start':
        case 'session/prompt':
        case 'turn/steer': {
          const active = turns.get(thread);
          if (!active) return play(thread, id, p);
          active.request.messages.push(message(p.clientUserMessageId ?? p._meta.messageIds[0], p.input ?? p.prompt));
          return reply({ stopReason: 'end_turn' });
        }
        case 'turn/interrupt':
        case 'session/cancel':
          end(thread, 'interrupted');
          if (id != null) reply();
          return;
        default: return reply();
      }
    }
    createInterface({ input: stdin }).on('line', line => {
      void receive(JSON.parse(line)).catch(() => { errors++; stop(); });
    });
    return { pid, child, exited, async stop() {
      const hold = holds.get(sid);
      if (hold) { hold.entered.release(); await hold.resume.wait; }
      stop();
      await exited;
    } };
  };
  return {
    adapter, home, spawn, scripts, requests, wire, processes, gate, holds,
    assertStopped() { if (processes.size || errors) throw Error('假 CLI 发生错误或未退出'); },
    inherit(stuck: boolean) { inherited = true; sticky = stuck; },
    resumeUsage(u: Json) { baseline = u; },
  };
}

export async function scripted(type: Family) {
  const { cwd, cleanup } = await createConformanceDir();
  const cli = await scriptedCli(type, cwd);
  const { adapter, spawn, scripts, requests, wire, processes, gate, holds, inherit, resumeUsage } = cli;
  const fixtureTools = type === 'agy'
    ? [...tools, { name: 'FixtureAgent', category: 'agent' as const, inputSchema: { type: 'object' }, description: 'fixture' }]
    : tools;
  const registry = createHostTestRegistry([adapter], { spawn, workRoot: cwd, cosyeeTools: fixtureTools,
    skills: [{ id: 'demo', name: 'demo', source: 'project', mode: 'on', dir: cwd }],
    mcp: [{ name: 'demo', transport: 'http', url: external }],
    async fetch(input, init) {
      if (input === external) {
        const { id, method } = JSON.parse(String(init?.body));
        return Response.json({ id, result: method === 'tools/list' ? { tools: serverTools } : {} });
      }
      if (!String(input).startsWith('http://127.0.0.1:55555/')) throw Error();
      if (!new Headers(init?.headers).get('x-codeium-csrf-token')?.startsWith('csrf-test-')) throw Error('missing csrf token');
      return Response.json({ response: { groups: [{ buckets: [{ window: 'weekly', remainingFraction: 0.8 }] }] } });
    },
  });
  let unregister = registry.registrations.get(type)!;
  const fixture: ConformanceFixture = {
    type, registry, cwd, unavailableAccount: { machine: 'local', type, accountId: 'disabled' },
    script(steps) { scripts.push(steps); }, release(id) { gate(id).release(); },
    lastRequest: () => requests.at(-1) ?? null, setEgress: registry.setEgress,
    holdClose(sessionId) {
      const entered = barrier(), resume = barrier();
      holds.set(sessionId, { entered, resume });
      return { entered: entered.wait, release: resume.release };
    },
    disposeEngine: () => unregister(),
    registerEngine() { unregister = registry.register(adapter); },
    async dispose() {
      for (const hold of holds.values()) hold.resume.release();
      try { await registry.dispose(); }
      finally { await cleanup(); }
      cli.assertStopped();
    },
  };
  return Object.assign(fixture, { wire, processes, requests, adapter, inherit, resumeUsage });
}
