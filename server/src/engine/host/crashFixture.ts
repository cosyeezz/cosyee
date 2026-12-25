// 真 Manager、真宿主、真引擎库、真 Claude 适配器，只有命令行是假程序。仅供测试。
// 崩溃用“断点处复制数据目录，再用新实例打开副本”模拟，旧实例之后写什么都影响不到副本。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import type { SessionConfig, StopInfo } from '@cosyee/shared';
import type { CavemanLevel } from '../../toolkit/caveman.js';
import { Manager, type SessionConfigStore } from '../../claude/manager.js';
import { CollabDb } from '../../collab/db.js';
import { Mailbox } from '../../collab/mailbox.js';
import { SessionMessenger } from '../../collab/sessionMsg.js';
import { HANDOFF_INSTRUCTION } from '../../claude/handoff.js';
import { QueueStore } from '../../claude/queueStore.js';
import { PromptStore } from '../../claude/promptStore.js';
import { encodeCwd } from '../../paths.js';
import { Sessions } from '../../sessions.js';
import { DotState } from '../../state.js';
import { StopStore } from '../../stops.js';
import { StateStore } from '../../workspaces.js';
import { SessionEngines } from '../sessionEngines.js';
import { DualApplication } from './application.js';
import type { LocalDualOptions } from './assemble.js';

export const SID = '22222222-2222-4222-8222-222222222222';
export const CONFIG = { model: 'sonnet', effort: 'low' } as SessionConfig;

const source = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.351'); process.exit(0); }
const arg = n => argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined;
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const trace = m => fs.appendFileSync(process.env.TEST_CLI_TRACE, JSON.stringify(m) + '\n');
const id = arg('--resume') || arg('--session-id');
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
const readSettings = () => {
  const s = arg('--settings');
  if (!s) return;
  try {
    return JSON.parse(s.trim().startsWith('{') ? s : fs.readFileSync(s, 'utf8'));
  } catch {}
};
let model = arg('--model') || 'sonnet', effort = arg('--effort') || 'low', ultra = !!readSettings()?.ultracode;
if (id) {
  const settings = readSettings(), deny = settings?.permissions?.deny;
  trace({ start: id, resume: argv.includes('--resume'), account: path.basename(process.env.CLAUDE_CONFIG_DIR), model: arg('--model') || '', mode: arg('--permission-mode'), appendPrompt: arg('--append-system-prompt') || '', disallowedTools: arg('--disallowedTools') || '', settingsDeny: Array.isArray(deny) ? deny : [], ultracode: settings && (settings.ultracode ?? false), effort: arg('--effort') || '', settings: arg('--settings') || '', compactProc: !argv.includes('--disable-slash-commands'),
    path: process.env.PATH || process.env.Path || '', rtkQuiet: process.env.RTK_SUPPRESS_HOOK_WARNING });
  // 与真实命令行一致：没有历史不能续接，已有历史不能用同一编号新建。
  if (argv.includes('--resume') !== fs.existsSync(file)) { process.stderr.write('session mismatch'); process.exit(1); }
}
const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
let parentUuid = lines.length ? lines[lines.length - 1].uuid : null, held = false, compacting = false, running = null, buffer = '';
const save = m => { fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { ...m, uuid: m.uuid || crypto.randomUUID(), parentUuid, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString() };
  fs.appendFileSync(file, JSON.stringify(row) + '\n'); lines.push(row); parentUuid = row.uuid; };
const say = text => { const m = { type: 'assistant', message: { role: 'assistant', id: 'm' + crypto.randomUUID(), model: 'sonnet',
  content: [{ type: 'text', text }], usage: { input_tokens: 20, output_tokens: 5 } } }; save(m); send(m); };
const tool = (name, input) => { const toolId = 't' + crypto.randomUUID(), m = { type: 'assistant', message: { role: 'assistant', id: 'm' + toolId,
  model: 'sonnet', content: [{ type: 'tool_use', id: toolId, name, input }] } }; 
  send({ type: 'stream_event', session_id: id, event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolId, name, input: {} } } });
  save(m); send(m); running = toolId; return toolId; };
const toolDone = () => { if (!running) return; const m = { type: 'user', message: { role: 'user',
  content: [{ type: 'tool_result', tool_use_id: running, content: 'ok' }] } }; running = null; save(m); send(m); };
// 工具和被按住的回合都等测试放行：先出工具结果，再放行一次才结束回合。
const gate = process.env.TEST_CLI_TRACE + '.' + id;
setInterval(() => { if (!held || !fs.existsSync(gate)) return; fs.unlinkSync(gate); if (running) toolDone();
  else { if (compacting) send({ type: 'system', subtype: 'compact_boundary', session_id: id, compact_metadata: { trigger: 'manual', pre_tokens: 100, post_tokens: 17 } });
    done(); } }, 10).unref();
// 正在执行工具时模型又要执行一个，按宿主的答复决定做不做。
let extra = null;
setInterval(() => { if (extra || !held || !fs.existsSync(gate + '.more')) return;
  const { name, input } = JSON.parse(fs.readFileSync(gate + '.more', 'utf8')), first = running; fs.unlinkSync(gate + '.more');
  extra = tool(name, input); running = first;
  send({ type: 'control_request', request_id: 'policy', request: { subtype: 'hook_callback', callback_id: 'tool-policy',
    input: { tool_name: name, tool_input: input, tool_use_id: extra } } }); }, 10).unref();
// 一批工具执行完，问宿主有没有要附带的提醒。
setInterval(() => { if (!fs.existsSync(gate + '.batch')) return;
  const input = JSON.parse(fs.readFileSync(gate + '.batch', 'utf8')); fs.unlinkSync(gate + '.batch');
  send({ type: 'control_request', request_id: 'batch', request: { subtype: 'hook_callback', callback_id: 'tool-batch', input } }); }, 10).unref();
// 命令行自己压缩完，问宿主要带回什么。
setInterval(() => { if (!fs.existsSync(gate + '.compacted')) return; fs.unlinkSync(gate + '.compacted');
  send({ type: 'control_request', request_id: 'compacted', request: { subtype: 'hook_callback', callback_id: 'after-compact', input: { source: 'compact' } } }); }, 10).unref();
const decided = out => { const reason = out?.hookSpecificOutput?.permissionDecision === 'deny' ? out.hookSpecificOutput.permissionDecisionReason : null;
  trace({ policy: reason, updatedInput: out?.hookSpecificOutput?.updatedInput });
  const m = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: extra, content: reason || 'ok', is_error: !!reason }] } };
  extra = null; save(m); send(m); };
const done = (extra = {}) => { held = compacting = false; running = null; send({ type: 'result', subtype: 'success', is_error: false, session_id: id,
  stop_reason: 'end_turn', result: '', usage: { input_tokens: 3, output_tokens: 7 }, ...extra }); };
process.stdin.on('data', d => {
  buffer += d;
  for (let i; (i = buffer.indexOf('\n')) >= 0;) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (m.type === 'user') {
      const text = m.message.content.map(c => c.text || '').join('');
      trace({ user: text, uuid: m.uuid });
      if (held && m.priority === 'next') { send({ ...m, isReplay: true }); say('插话:' + text); done(); continue; }
      if (text.startsWith('/compact')) { held = compacting = true; continue; }
      save(m);
      send({ type: 'system', subtype: 'init', session_id: id, model: 'sonnet', tools: [] });
      say('回复:' + text);
      held = /HOLD|ASK|TOOL|BUSY_EXIT|PLANCARD/.test(text) || text.startsWith(process.env.TEST_CLI_HOLD);
      if (text.includes('TOOL')) tool('Bash', { command: 'sleep' });
      if (text.includes('ASK')) {
        const input = { questions: [{ question: '选哪个', header: '选', multiSelect: false, options: [{ label: '甲', description: '' }, { label: '乙', description: '' }] }] };
        const toolId = tool('AskUserQuestion', input);
        send({ type: 'control_request', request_id: 'card-' + toolId, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input, tool_use_id: toolId } });
      }
      if (text.includes('PLANCARD')) {
        const input = { plan: '# 方案', planFilePath: '/tmp/p.md' };
        const toolId = tool('ExitPlanMode', input);
        send({ type: 'control_request', request_id: 'card-' + toolId, request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input, tool_use_id: toolId } });
      }
      if (text.includes('BUSY_EXIT')) setTimeout(() => process.exit(1), 150);
      if (text.includes('IDLE_EXIT')) setTimeout(() => process.exit(1), 150);
      if (!held) done();
    } else if (m.type === 'control_response' && m.response.request_id === 'policy') decided(m.response.response);
    else if (m.type === 'control_response' && m.response.request_id === 'compacted')
      trace({ carried: m.response.response?.hookSpecificOutput?.additionalContext ?? null });
    else if (m.type === 'control_response' && m.response.request_id === 'batch')
      trace({ reminded: m.response.response?.hookSpecificOutput?.additionalContext ?? null });
    else if (m.type === 'control_response') {
      trace({ answer: m.response.response && m.response.response.behavior });
      toolDone();
    } else if (m.type === 'control_request') {
      const r = m.request;
      const ok = (response = {}) => send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response } });
      const fail = () => send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'error', error: '模拟控制失败' } });
      if (r.subtype === 'initialize') ok({ models: ['sonnet', ...(ultraTest ? ['haiku', 'opus'] : [])].map(value => ({ value, displayName: value[0].toUpperCase() + value.slice(1),
        supportedEffortLevels: value === 'opus' ? ['low', 'medium', 'high'] : ['low', 'high'] })) });
      else if (ultraTest && r.subtype === 'set_model') { model = r.model; trace({ setModel: model }); ok(); }
      else if (ultraTest && r.subtype === 'apply_flag_settings') {
        trace({ flags: r.settings });
        if ('ultracode' in r.settings && ultraTest === 'reject') { fail(); continue; }
        if ('effortLevel' in r.settings) effort = r.settings.effortLevel;
        if ('ultracode' in r.settings && ultraTest !== 'ignore') ultra = r.settings.ultracode;
        ok();
      } else if (ultraTest && r.subtype === 'get_settings') {
        const available = model !== 'haiku';
        trace({ readFlags: true });
        if (ultraTest === 'broken' || ultraTest === 'unreadable' && ultra) fail();
        else ok({ applied: { model, effort, ultracode: available && ultra, ultracodeAvailable: available } });
      }
      else if (r.subtype === 'set_permission_mode') { trace({ setMode: r.mode }); ok(); }
      else if (r.subtype === 'rename_session') { trace({ rename: r.title }); if (r.title.includes('拒绝')) fail(); else ok(); }
      else if (r.subtype === 'get_settings') ok({ applied: { model: 'sonnet', effort: 'low' } });
      else if (r.subtype === 'interrupt') { trace({ interrupt: id }); ok(); if (held) setImmediate(() => done({ stop_reason: 'aborted' })); }
      else if (r.subtype === 'rewind_conversation') {
        const at = lines.find(l => l.uuid === r.target_message_uuid);
        trace({ rewind: r.target_message_uuid });
        if (at) parentUuid = at.parentUuid;
        ok({ rewound: !!at });
      } else ok();
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

/** Codex app-server：线程存在账号目录里，跟着数据目录一起复制 */
const codexSource = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2), home = process.env.CODEX_HOME;
if (argv.includes('--version')) { console.log('codex-cli 0.177.1'); process.exit(0); }
const trace = m => fs.appendFileSync(process.env.TEST_CLI_TRACE, JSON.stringify(m) + '\n');
const write = m => process.stdout.write(JSON.stringify(m) + '\n');
const file = id => path.join(home, 'thread-' + id + '.json');
const load = id => JSON.parse(fs.readFileSync(file(id), 'utf8'));
const save = (id, turns) => fs.writeFileSync(file(id), JSON.stringify(turns));
const running = new Map();
require('readline').createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', line => {
  const m = JSON.parse(line), p = m.params || {}, id = p.threadId;
  const reply = result => write({ id: m.id, result });
  const notify = (method, params) => write({ method, params: { threadId: id, ...params } });
  const finish = (turn, status) => { running.delete(id); const turns = load(id); turns.at(-1).status = status; save(id, turns);
    notify('turn/completed', { turn: { id: turn, status } }); };
  switch (m.method) {
    case 'initialized': return;
    case 'initialize': return reply({ userAgent: 'codex/0.177.1' });
    case 'config/read': return reply({ config: { mcp_servers: {} } });
    case 'account/read': return reply({ account: { type: 'apiKey' } });
    case 'model/list': return reply({ data: [{ model: 'sonnet', id: 'sonnet', isDefault: true, inputModalities: ['text'],
      supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'low' }] });
    case 'thread/start': { const next = crypto.randomUUID(); save(next, []); trace({ start: next, resume: false });
      return reply({ thread: { id: next }, model: 'sonnet' }); }
    case 'thread/resume':
      if (!fs.existsSync(file(id))) return write({ id: m.id, error: { code: -32600, message: 'thread not found' } });
      trace({ start: id, resume: true });
      return reply({ thread: { id }, model: 'sonnet' });
    case 'thread/fork': { const next = crypto.randomUUID(), turns = load(id);
      save(next, p.lastTurnId ? turns.slice(0, turns.findIndex(t => t.id === p.lastTurnId) + 1) : turns);
      trace({ fork: next }); return reply({ thread: { id: next } }); }
    case 'thread/turns/list': return reply({ data: load(id).map(t => ({ ...t, itemsView: 'full' })), nextCursor: null });
    case 'turn/interrupt': reply({}); return running.has(id) && finish(running.get(id), 'interrupted');
    case 'turn/start': {
      const turn = crypto.randomUUID(), text = p.input.map(b => b.text || '').join('');
      const items = [{ id: p.clientUserMessageId, type: 'userMessage', clientId: p.clientUserMessageId, content: p.input },
        { id: crypto.randomUUID(), type: 'agentMessage', text: '回复:' + text }];
      trace({ user: text, uuid: p.clientUserMessageId, sandbox: p.sandboxPolicy?.type });
      save(id, [...load(id), { id: turn, status: 'inProgress', items }]); running.set(id, turn);
      reply({ turn: { id: turn } }); notify('turn/started', { turn: { id: turn } });
      if (text.includes('HOLD')) return;
      notify('item/completed', { turnId: turn, item: items[1] });
      return finish(turn, 'completed');
    }
    default: return reply({});
  }
});
`;

export interface Trace { flags?: { effortLevel?: string; ultracode?: boolean }; readFlags?: boolean; setModel?: string; fork?: string; start?: string; resume?: boolean; user?: string; uuid?: string; rewind?: string;
  account?: string; model?: string; sandbox?: string; interrupt?: string; answer?: string; mode?: string; setMode?: string; rename?: string;
  appendPrompt?: string; disallowedTools?: string; settingsDeny?: string[]; ultracode?: boolean; effort?: string; settings?: string; compactProc?: boolean;
  path?: string; rtkQuiet?: string; policy?: string | null; updatedInput?: Record<string, unknown>; carried?: string | null; reminded?: string | null }
export interface Host {
  manager: Manager; dual: DualApplication; stops: StopStore; queues: QueueStore; dots: DotState;
  engines: SessionEngines; state: StateStore; mail: CollabDb; mailbox: Mailbox; promptStore: PromptStore;
  home: string; cwd: string; errors: string[];
  readonly store: DualApplication['local']['store'];
  readonly stop: StopInfo | null;
  history(id?: string): string;
  send(text: string, id?: string, isNew?: boolean): string;
  /** 与服务启动同序：信箱先开始投递，再做启动恢复 */
  recover(): void;
  /** 模型调用 session_send */
  sessionSend(message: string, from?: string): Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  close(): Promise<void>;
  raw(): Trace[];
}

export function crashFixture(engine: 'claude' | 'codex' = 'claude', ultraTest?: 'normal' | 'reject' | 'ignore' | 'unreadable' | 'broken') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-crash-')));
  const cwd = path.join(root, 'work');
  const trace = path.join(root, 'trace.jsonl');
  fs.mkdirSync(cwd);
  const js = path.join(root, 'cli.cjs');
  fs.writeFileSync(js, `const ultraTest = ${JSON.stringify(ultraTest)};\n` + source);
  const win = process.platform === 'win32';
  const bin = path.join(root, win ? 'claude.cmd' : 'claude');
  fs.writeFileSync(bin, win ? `@"${process.execPath}" "%~dp0cli.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv('COSYEE_CLAUDE', bin);
  if (engine === 'codex') {
    const script = path.join(root, 'codex.cjs');
    const exe = path.join(root, win ? 'codex.cmd' : 'codex');
    fs.writeFileSync(script, codexSource);
    fs.writeFileSync(exe, win ? `@"${process.execPath}" "%~dp0codex.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    vi.stubEnv('COSYEE_CODEX', exe);
  }
  vi.stubEnv('TEST_CLI_TRACE', trace);
  vi.stubEnv('TEST_CLI_HOLD', HANDOFF_INSTRUCTION.slice(0, 20));
  const hosts: Host[] = [];
  const historyOf = (home: string, id = SID) => path.join(home,
    ...(engine === 'claude' ? ['claude', 'projects'] : ['state', 'engine-projects']), encodeCwd(cwd), id + '.jsonl');
  // 账号 b 的历史目录是共享链接，复制时跳过，打开时重建。
  const copyable = (file: string) => !file.endsWith('-shm') && !/claude-b[\\/]projects$/.test(file);
  let generation = 0;
  let current = '';

  /** 每次都用独立目录。from 省略时是全新环境 */
  function boot(from?: string, opts?: { cavemanLevel?: () => CavemanLevel | null; rtkBin?: () => string | null }): Host {
    const home = path.join(root, 'run' + ++generation);
    if (from) fs.cpSync(from, home, { recursive: true, filter: copyable });
    const base = path.join(home, 'claude');
    const dir = path.join(home, 'state');
    fs.mkdirSync(path.join(base, 'projects', encodeCwd(cwd)), { recursive: true });
    const codexHome = path.join(home, 'codex');
    fs.mkdirSync(dir, { recursive: true });
    const second = path.join(home, 'claude-b');
    fs.mkdirSync(second, { recursive: true });
    fs.symlinkSync(path.join(base, 'projects'), path.join(second, 'projects'), 'junction');
    const saved = path.join(dir, 'fixture.json');
    const kept: { bound: Record<string, string>; configs: Record<string, SessionConfig> } =
      fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved, 'utf8')) : { bound: {}, configs: {} };
    const keep = () => fs.writeFileSync(saved, JSON.stringify(kept));
    const dirOf = (id: string) => id === 'a' ? base : id === 'b' ? second : undefined;
    const boundTo = (id: string) => kept.bound[id] ?? 'a';
    fs.mkdirSync(codexHome, { recursive: true });
    vi.stubEnv('COSYEE_HOME', dir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', base);
    current = home;
    const state = new StateStore(path.join(dir, 'state.json'));
    const dots = new DotState(state);
    const stops = new StopStore(state);
    const queues = new QueueStore(dir);
    const sessions = new Sessions(dots);
    const accounts = {
      listAsync: async () => ({ list: ['a', 'b'].map(id => ({ id, label: id.toUpperCase(), loggedIn: true, active: id === 'a' })) }),
      dirFor: dirOf, activeId: () => 'a', subagentClaudeId: () => 'a',
      sessionAccountState: (id: string) => ({ id: boundTo(id), missing: false }),
      resolveApi: () => null, resolve: (id: string) => ({ id: boundTo(id), dir: dirOf(boundTo(id))! }), prepare() {},
      boundAccount: (id: string) => kept.bound[id] ?? null,
      bind(id: string, account: string) { kept.bound[id] = account; keep(); },
      validateTarget: (id: string) => dirOf(id) ? { ok: true, dir: dirOf(id)! } : { ok: false, code: 404, error: '账号不存在' },
    };
    const dual = new DualApplication(() => ({ accounts, database: path.join(dir, 'engine.db'),
      codexAccounts: engine === 'claude' ? { list: () => ({ list: [] }), accountFor: () => null } : {
        list: () => ({ list: [{ id: 'a', label: 'A', loggedIn: true, active: true }] }),
        accountFor: (id: string) => id === 'a' ? { id, dir: codexHome } : null } }) as unknown as Omit<LocalDualOptions, 'createAppTools'>);
    const engines = new SessionEngines(path.join(dir, 'bindings.json'));
    if (engine === 'codex' && !from) engines.set(SID, { engine, accountId: 'a' });
    const forks = { set: (id: string, forkCwd: string, src: string) => { state.state.forks[id] = { cwd: forkCwd, src, at: Date.now() }; state.save(); } };
    const promptStore = new PromptStore(dir);
    const manager = new Manager({ forks, dual, ...(engine === 'codex' && { engineAccount: () => ({ id: 'a', dir: codexHome }) }), dots, stops, queues, sessions, prompts: promptStore, store: state, retryPollMs: 0, deferRecover: true,
      ...(opts?.cavemanLevel ? { cavemanLevel: opts.cavemanLevel } : {}),
      ...(opts?.rtkBin ? { rtkBin: opts.rtkBin } : {}),
      accounts: accounts as never, engines,
      configs: { get: (id: string) => kept.configs[id] ?? CONFIG, set(id: string, config: SessionConfig) { kept.configs[id] = config; keep(); } } as SessionConfigStore });
    manager['cwdOf'].set(SID, cwd);
    const mail = new CollabDb(path.join(dir, 'collab.db'));
    const peers = { selfName: () => 'local', resolve: () => undefined, refresh: async () => [] };
    const mailbox = new Mailbox({ db: mail, peers, redispatchMs: 50 });
    const messenger = new SessionMessenger({ db: mail, mailbox, peers, manager, titleOf: () => '', collabWorkspace: () => cwd });
    manager.setSessionSender((id, args) => messenger.send(id, args));
    manager.setHandoffMail(id => messenger.mailState(id));
    const errors: string[] = [];
    manager['subs'].set(SID, new Set([{ send: (m: { t: string; message?: string }) => { if (m.t === 'error') errors.push(m.message!); } }]) as never);
    let closed: Promise<void> | undefined;
    const host: Host = { manager, dual, stops, queues, dots, engines, state, mail, mailbox, promptStore, home, cwd, errors,
      get store() { return dual.local.store; },
      get stop(): StopInfo | null { return stops.get(SID); },
      history: (id = SID) => historyOf(home, id),
      send(text: string, id: string = crypto.randomUUID(), isNew = false) {
        manager['sendInternal'](SID, cwd, text, CONFIG, { msgId: id, mode: 'later', isNew });
        return id;
      },
      raw: () => read(),
      recover() { mailbox.start(); manager.startRecovery(); },
      sessionSend: (message, from = SID) => manager['sessionSender']!(from, { message }),
      close: () => closed ??= (async () => { mailbox.stop(); await manager.shutdown(); await dual.dispose(); messenger.dispose(); mail.close(); })(),
    };
    hosts.push(host);
    return host;
  }
  /** 此刻断电：返回可再次打开的副本 */
  function crash(): string {
    const copy = path.join(root, 'crash' + ++generation);
    fs.cpSync(current, copy, { recursive: true, filter: copyable });
    return copy;
  }
  /** 第 nth 次调用时断电；before=true 表示在调用发生前。旧实例继续跑完，不影响副本 */
  function crashAt<T extends object>(target: T, method: keyof T & string, { before = false, nth = 1 } = {}): Promise<string> {
    const original = target[method] as (...args: unknown[]) => unknown;
    return new Promise(resolve => {
      let calls = 0;
      target[method] = function (this: unknown, ...args: unknown[]) {
        const hit = ++calls === nth;
        if (hit && before) resolve(crash());
        const result = original.apply(target, args);
        if (hit && !before) resolve(crash());
        return result;
      } as T[keyof T & string];
    });
  }
  const read = (): Trace[] => fs.existsSync(trace)
    ? fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Trace) : [];
  return {
    root, cwd, boot, crash, crashAt,
    /** 副本里的历史文件 */
    historyOf,
    databaseOf: (home: string) => path.join(home, 'state', 'engine.db'),
    /** 假命令行收到的用户消息 */
    received: () => read().filter(t => t.user !== undefined).map(t => t.user!),
    starts: () => read().filter(t => t.start),
    /** 假命令行收到的模型、强度和消息，按先后 */
    inputs: () => read().filter(t => t.setModel || t.flags || t.user !== undefined),
    forks: () => read().filter(t => t.fork).map(t => t.fork!),
    rewinds: () => read().filter(t => t.rewind).map(t => t.rewind!),
    interrupts: () => read().filter(t => t.interrupt).length,
    answers: () => read().filter(t => 'answer' in t).length,
    /** 放行假命令行：先结束正在执行的工具，没有工具就结束回合 */
    release: (id = SID) => fs.writeFileSync(trace + '.' + id, ''),
    /** 让正在执行工具的回合再要求执行一个工具 */
    moreTool(name = 'Write', input: Record<string, unknown> = { file_path: 'a.txt', content: 'x' }, id = SID) {
      const file = trace + '.' + id + '.more';
      fs.writeFileSync(file + '.tmp', JSON.stringify({ name, input }));
      fs.renameSync(file + '.tmp', file);
    },
    renames: () => read().filter(t => t.rename !== undefined).map(t => t.rename),
    /** 每次询问执行工具时改写后的参数，没改写为 undefined */
    rewrites: () => read().filter(t => 'policy' in t).map(t => t.updatedInput),
    /** 每次询问能否执行工具的答复：拒绝理由，或 null 表示放行 */
    policies: () => read().filter(t => 'policy' in t).map(t => t.policy),
    /** 命令行自己压缩完一次 */
    selfCompacted: (id = SID) => fs.writeFileSync(trace + '.' + id + '.compacted', ''),
    /** 压缩后带回上下文的内容 */
    carried: () => read().filter(t => 'carried' in t).map(t => t.carried),
    /** 报告一批执行完的工具，返回附带的提醒 */
    async toolBatch(names: string[], extra: Record<string, unknown> = {}, id = SID) {
      const seen = () => read().filter(t => 'reminded' in t);
      const before = seen().length, file = trace + '.' + id + '.batch';
      fs.writeFileSync(file + '.tmp', JSON.stringify({ tool_calls: names.map(tool_name => ({ tool_name, tool_input: {} })), ...extra }));
      fs.renameSync(file + '.tmp', file);
      await until(() => seen().length > before, '没有答复');
      return seen().at(-1)!.reminded;
    },
    clear: () => fs.rmSync(trace, { force: true }),
    /** 只留前 count 条用户消息的记录，断电之后旧实例发的不算 */
    keep(count: number) {
      let users = 0;
      const rows = read().filter(t => t.user === undefined ? users < count : ++users <= count);
      fs.writeFileSync(trace, rows.map(row => JSON.stringify(row) + '\n').join(''));
    },
    dump: () => ({ trace: read(), hosts: hosts.map(h => { try { return { errors: h.errors, stop: h.stop,
      status: h.manager['runners'].get(SID)?.status, row: h.store.get(SID), pending: h.dual.queue.pending(SID),
      inflight: [...h.store.inflight()], blocked: h.store.receipts.blocked(SID).map(r => r.item.messageId) }; } catch (e) { return String(e); } }) }),
    async dispose() {
      await Promise.allSettled(hosts.map(host => host.close()));
      vi.unstubAllEnvs();
    },
  };
}
export const until = (check: () => unknown, message = '尚未满足') =>
  vi.waitFor(() => { if (!check()) throw Error(message); }, { timeout: 15_000, interval: 10 });
