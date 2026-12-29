// 真 Manager、真宿主、真引擎库、真 Claude 适配器，只有命令行是假程序。仅供测试。
// 崩溃用“断点处复制数据目录，再用新实例打开副本”模拟，旧实例之后写什么都影响不到副本。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { turnHasMessage } from '@cosyee/shared';
import type { AccountRef, EgressInfo, SessionConfig, StopInfo } from '@cosyee/shared';
import type { CavemanLevel } from '../../toolkit/caveman.js';
import { Manager, type ManagerOptions } from '../../claude/manager.js';
import { CollabDb } from '../../collab/db.js';
import { Mailbox } from '../../collab/mailbox.js';
import { SessionMessenger } from '../../collab/sessionMsg.js';
import { HANDOFF_INSTRUCTION } from '../../session/coordinator/handoffInstruction.js';
import { PromptStore } from '../../claude/promptStore.js';
import { encodeCwd } from '../shared/pathIds.js';
import { testSessions } from '../../session/sessionFixture.js';
import { DotState } from '../../state.js';
import { StopStore } from '../../stops.js';
import { StateStore } from '../../workspaces.js';
import { createClaudeDriver } from '../adapters/claude/driver.js';
import { EngineFault, fault, type EgressBindings, type EngineDriver, type Link, type PathMap, type SandboxHandle, type VmHost, type VmStatus } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import { spawnHost } from '../runtime/process.js';
import { SessionStore } from '../../session/store.js';
import { createVmLifecycle, type VmLifecycle } from '../../vm/lifecycle.js';
import { memoryLink } from '../../vm/testkit.js';
import { DualApplication } from './application.js';
import type { MainMailboxHost } from './localTypes.js';
import type { LocalDualOptions } from './assemble.js';
import { CLAUDE_GUEST_INSTALL } from './virtualPlacement.js';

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
      trace({ user: text, uuid: m.uuid, receivedAt: performance.timeOrigin + performance.now() });
      if (held && m.priority === 'next') { send({ ...m, isReplay: true }); say('插话:' + text); done(); continue; }
      if (text.startsWith('/compact')) { held = compacting = true; continue; }
      save(m);
      send({ type: 'system', subtype: 'init', session_id: id, model: 'sonnet', tools: [] });
      say(text.startsWith(process.env.TEST_CLI_HOLD) ? '交接说明：继续剩余工作' : '回复:' + text);
      held = (process.env.TEST_HOLD_RETRY === '1' && text.includes('【自动重试】')) || /HOLD|ASK|TOOL|BUSY_EXIT|PLANCARD/.test(text) || text.startsWith(process.env.TEST_CLI_HOLD);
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

export interface Trace { receivedAt?: number; flags?: { effortLevel?: string; ultracode?: boolean }; readFlags?: boolean; setModel?: string; fork?: string; start?: string; resume?: boolean; user?: string; uuid?: string; rewind?: string;
  account?: string; model?: string; sandbox?: string; interrupt?: string; answer?: string; mode?: string; setMode?: string; rename?: string;
  appendPrompt?: string; disallowedTools?: string; settingsDeny?: string[]; ultracode?: boolean; effort?: string; settings?: string; compactProc?: boolean;
  path?: string; rtkQuiet?: string; policy?: string | null; updatedInput?: Record<string, unknown>; carried?: string | null; reminded?: string | null }
export interface PlacementAccountConfig {
  id: string;
  label?: string;
  placement: 'host' | 'vm';
  /** placement='vm' 时的命名空间编号；空串可用来模拟未配置网络 */
  namespaceId?: string;
  egress?: EgressInfo;
}
export interface CrashFixtureOptions {
  /** 配置本机与虚拟机混合账号；省略时保持原有默认本机账号 a/b */
  accounts?: PlacementAccountConfig[];
}
export interface FakeVmGate {
  resolve(): void;
  reject(err?: Error): void;
  readonly waiting: boolean;
}
export interface FakeVmController {
  readonly startCount: number;
  readonly openCount: number;
  readonly state: VmStatus['state'];
  setState(state: VmStatus['state']): void;
  readonly lifecycle: VmLifecycle;
  block(): FakeVmGate;
  failNext(err?: Error): void;
  stop(): Promise<void>;
  /** 模拟虚拟机外部异常退出（不经由 lifecycle.stop()） */
  crashVm(): Promise<void>;
  readonly vm: VmHost;
}
export interface Host {
  manager: Manager; dual: DualApplication; stops: StopStore; dots: DotState;
  sessionStore: SessionStore; state: StateStore; mail: CollabDb; mailbox: Mailbox; promptStore: PromptStore;
  home: string; cwd: string; errors: string[];
  readonly store: DualApplication['local']['store'];
  mainMailbox: { host: MainMailboxHost; start(): Promise<void> };
  readonly stop: StopInfo | null;
  stopOf(sessionId: string): StopInfo | null;
  errorsOf(sessionId: string): string[];
  bindAccount(sessionId: string, accountId: string): void;
  history(id?: string): string;
  send(text: string, id?: string, isNew?: boolean): string;
  sendTo(sessionId: string, text: string, id?: string, isNew?: boolean): string;
  /** 与服务启动同序：信箱先开始投递，再做启动恢复 */
  recover(): void;
  /** 模型调用 session_send */
  sessionSend(message: string, from?: string): Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  close(): Promise<void>;
  raw(): Trace[];
}

export function crashFixture(
  engine: 'claude' | 'codex' = 'claude',
  ultraTest?: 'normal' | 'reject' | 'ignore' | 'unreadable' | 'broken',
  fixtureOpts?: CrashFixtureOptions,
) {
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
  // 其他账号的历史目录是共享链接，复制时跳过，打开时重建。
  const copyable = (file: string) => !file.endsWith('-shm') && !/claude-[^\\/]+[\\/]projects$/.test(file);
  let generation = 0;
  let current = '';

  // 假虚拟机与放置状态（仅传入 fixtureOpts.accounts 时启用 routing，默认参数完全不变）
  const configuredAccounts = fixtureOpts?.accounts;
  const toGuest = (p: string) => {
    const rel = path.relative(root, p).replaceAll('\\', '/');
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return '/vm/' + (rel || '.');
    return '/vm-abs/' + encodeURIComponent(p);
  };
  const toHost = (p: string) => {
    if (p.startsWith('/vm-abs/')) return decodeURIComponent(p.slice('/vm-abs/'.length));
    if (p.startsWith('/vm/')) {
      const rel = p.slice(4);
      return rel === '.' ? root : path.join(root, rel);
    }
    return null;
  };
  const vmPaths: PathMap = { toGuest, toHost };
  let vmStartCount = 0;
  let vmOpenCount = 0;
  let vmSpawnCount = 0;
  let vmState: VmStatus['state'] = 'stopped';
  let vmReason: string | undefined;
  const vmListeners = new Set<(s: VmStatus) => void>();
  const activeLinks = new Set<Link>();
  const activeDisposes = new Set<() => Promise<void>>();
  let pendingGate: { promise: Promise<void>; resolve(): void; reject(err: Error): void; waiting: boolean } | null = null;
  let pendingEnsure: Promise<void> | undefined;
  let nextError: Error | null = null;
  const setVmState = (state: VmStatus['state'], reason?: string) => {
    vmState = state;
    vmReason = reason;
    const snapshot: VmStatus = { kind: 'wsl2', state, version: '1', ...(reason ? { reason } : {}) };
    for (const cb of [...vmListeners]) cb(snapshot);
  };
  const toVmFault = (cause: unknown, aborted?: boolean) =>
    aborted ? fault('CANCELLED', '虚拟机操作已取消')
      : cause instanceof EngineFault ? cause
      : fault('ENGINE_UNAVAILABLE', '无法准备专用虚拟机，请检查磁盘空间、目录权限和安装包后重试');
  const startVm = async (signal?: AbortSignal) => {
    if (vmState === 'running') return;
    vmStartCount++;
    try {
      if (nextError) {
        const err = nextError;
        nextError = null;
        throw err;
      }
      if (pendingGate) {
        const gate = pendingGate;
        gate.waiting = true;
        setVmState('starting');
        try {
          if (signal) {
            await new Promise<void>((resolve, reject) => {
              if (signal.aborted) { reject(fault('CANCELLED', '虚拟机操作已取消')); return; }
              const onAbort = () => reject(fault('CANCELLED', '虚拟机操作已取消'));
              signal.addEventListener('abort', onAbort, { once: true });
              gate.promise.then(() => { signal.removeEventListener('abort', onAbort); resolve(); },
                err => { signal.removeEventListener('abort', onAbort); reject(err); });
            });
          } else {
            await gate.promise;
          }
        } finally {
          if (pendingGate === gate) pendingGate = null;
        }
      }
      setVmState('running');
    } catch (cause) {
      const err = toVmFault(cause, signal?.aborted);
      setVmState('fault', err.message);
      throw err;
    }
  };
  const vmHost: VmHost = {
    status: async () => ({ kind: 'wsl2', state: vmState, version: '1', ...(vmReason ? { reason: vmReason } : {}) }),
    async ensure(o = {}) {
      if (o.onProgress) vmListeners.add(o.onProgress);
      try {
        pendingEnsure ??= startVm(o.signal).finally(() => { pendingEnsure = undefined; });
        await pendingEnsure;
      } finally {
        if (o.onProgress) vmListeners.delete(o.onProgress);
      }
    },
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawn: () => { throw fault('UNSUPPORTED', '假虚拟机不支持直接 spawn'); },
    async drain() { await pendingEnsure?.catch(() => {}); },
    async stop() {
      await pendingEnsure?.catch(() => {});
      const disposes = [...activeDisposes];
      activeDisposes.clear();
      for (const link of [...activeLinks]) link.close();
      activeLinks.clear();
      await Promise.allSettled(disposes.map(fn => fn()));
      setVmState('stopped');
    },
    paths: vmPaths,
    onState(cb) {
      vmListeners.add(cb);
      return () => { vmListeners.delete(cb); };
    },
  };
  const vmLifecycle = createVmLifecycle({ vm: vmHost });
  let fakeUseSeq = 0;
  const fakeVm: FakeVmController = {
    get startCount() { return vmStartCount; },
    get openCount() { return vmOpenCount; },
    get state() { return vmState; },
    setState: setVmState,
    lifecycle: vmLifecycle,
    block() {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
      promise.catch(() => {});
      const gate = { promise, resolve, reject: (err: Error = fault('ENGINE_UNAVAILABLE', '虚拟机启动失败')) => reject(err), waiting: false };
      pendingGate = gate;
      return {
        resolve: () => gate.resolve(),
        reject: (err?: Error) => gate.reject(err),
        get waiting() { return gate.waiting; },
      };
    },
    failNext(err: Error = fault('ENGINE_UNAVAILABLE', '虚拟机启动失败')) { nextError = err; },
    stop: () => vmLifecycle.stop(),
    crashVm: () => vmHost.stop(),
    vm: vmHost,
  };
  const egressMap = new Map<string, { namespaceId: string | null; info: EgressInfo }>();
  const egressListeners = new Set<(refs: AccountRef[]) => void>();
  if (configuredAccounts) {
    for (const acc of configuredAccounts) {
      if (acc.placement === 'host') {
        egressMap.set(acc.id, { namespaceId: null, info: acc.egress ?? { mode: 'direct', state: 'ok' } });
      } else {
        const ns = acc.namespaceId ?? 'ns-vm';
        egressMap.set(acc.id, {
          namespaceId: ns,
          info: acc.egress ?? (ns ? { mode: 'proxy', label: ns, state: 'ok' } : { mode: 'proxy', state: 'blocked', reason: '请先为账号选择网络' }),
        });
      }
    }
  }

  /** 每次都用独立目录。from 省略时是全新环境 */
  function boot(from?: string, opts?: { manualMailbox?: boolean; rebuild?: boolean; thresholdRebuild?: ManagerOptions['thresholdRebuild']; cavemanLevel?: () => CavemanLevel | null; rtkBin?: () => string | null }): Host {
    const home = path.join(root, 'run' + ++generation);
    if (from) fs.cpSync(from, home, { recursive: true, filter: copyable });
    const base = path.join(home, 'claude');
    const dir = path.join(home, 'state');
    fs.mkdirSync(path.join(base, 'projects', encodeCwd(cwd)), { recursive: true });
    const codexHome = path.join(home, 'codex');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    vi.stubEnv('COSYEE_HOME', dir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', base);
    current = home;
    // 先初始化 StateStore（发布 state.json 与 accounts.sqlite），再建 engine-isolated 目录，
    // 避免触发新装遗留检查导致 loadFailed。
    const state = new StateStore(path.join(dir, 'state.json'));
    const accountDirs = new Map<string, string>();
    const vmMirrorDirs = new Map<string, string>();
    let defaultAccountId = 'a';
    let accountIds: { id: string; label: string }[];
    if (configuredAccounts) {
      let hostAssigned = false;
      defaultAccountId = configuredAccounts[0]?.id ?? 'a';
      accountIds = configuredAccounts.map(acc => ({ id: acc.id, label: acc.label ?? acc.id.toUpperCase() }));
      for (const acc of configuredAccounts) {
        if (acc.placement === 'host') {
          if (!hostAssigned) {
            hostAssigned = true;
            accountDirs.set(acc.id, base);
          } else {
            const extra = path.join(home, 'claude-' + acc.id);
            fs.mkdirSync(extra, { recursive: true });
            const link = path.join(extra, 'projects');
            if (!fs.existsSync(link)) fs.symlinkSync(path.join(base, 'projects'), link, 'junction');
            accountDirs.set(acc.id, extra);
          }
        } else {
          // 虚拟机独立账号放在 engine-isolated/accounts/claude/<id> 下，满足 isIsolatedDir 约束
          const isolated = path.join(dir, 'engine-isolated', 'accounts', 'claude', acc.id);
          fs.mkdirSync(isolated, { recursive: true });
          accountDirs.set(acc.id, isolated);
          const mirror = path.join(home, 'claude-vm-' + acc.id);
          fs.mkdirSync(mirror, { recursive: true });
          const link = path.join(mirror, 'projects');
          if (!fs.existsSync(link)) fs.symlinkSync(path.join(base, 'projects'), link, 'junction');
          vmMirrorDirs.set(acc.id, mirror);
        }
      }
    } else {
      const second = path.join(home, 'claude-b');
      fs.mkdirSync(second, { recursive: true });
      fs.symlinkSync(path.join(base, 'projects'), path.join(second, 'projects'), 'junction');
      accountDirs.set('a', base);
      // 重启续接要经 StateStore 的账号 ID 合法性校验。
      const secondId = opts?.rebuild ? 'acctb' : 'b';
      accountDirs.set(secondId, second);
      accountIds = [{ id: 'a', label: 'A' }, { id: secondId, label: 'B' }];
    }
    const dirOf = (id: string) => accountDirs.get(id);
    const sessionStore = new SessionStore({
      state,
      enginesFile: path.join(dir, 'bindings.json'),
      engineDbFile: path.join(dir, 'engine.db'),
      checkClaudeAccount: id => Boolean(dirOf(id)),
    });
    const boundTo = (id: string) => sessionStore.boundClaudeAccount(id) ?? defaultAccountId;
    const dots = new DotState(state);
    const stops = new StopStore(state);
    const sessions = testSessions(dots);
    const accounts = {
      listAsync: async () => ({ list: accountIds.map(({ id, label }) => ({ id, label, loggedIn: true, active: id === defaultAccountId })) }),
      dirFor: dirOf, activeId: () => defaultAccountId, subagentClaudeId: () => defaultAccountId,
      sessionAccountState: (id: string) => ({ id: boundTo(id), missing: false }),
      resolveApi: () => null, resolve: (id: string) => ({ id: boundTo(id), dir: dirOf(boundTo(id))! }), prepare() {},
      boundAccount: (id: string) => sessionStore.boundClaudeAccount(id),
      validateTarget: (id: string) => dirOf(id) ? { ok: true, dir: dirOf(id)! } : { ok: false, code: 404, error: '账号不存在' },
    };
    const routing = configuredAccounts ? (() => {
      const gate = new RuntimeGate();
      const bindings: EgressBindings = {
        namespaceOf: ref => {
          const entry = egressMap.get(ref.accountId);
          return entry ? entry.namespaceId : '';
        },
        info: ref => egressMap.get(ref.accountId)?.info ?? { mode: 'proxy', state: 'blocked', reason: '请先为账号选择网络' },
        onChange(cb) { egressListeners.add(cb); return () => { egressListeners.delete(cb); }; },
      };
      const route = {
        routeOf(ref: AccountRef) {
          const entry = egressMap.get(ref.accountId);
          if (!entry) return { place: 'vm' as const, via: 'unset' as const };
          if (entry.namespaceId === null) return { place: 'host' as const };
          if (!entry.namespaceId) return { place: 'vm' as const, via: 'unset' as const };
          return { place: 'vm' as const, via: 'node' as const, nodeId: entry.namespaceId };
        },
        onChange: bindings.onChange,
      };
      return {
        machine: 'local',
        gate,
        bindings,
        route,
        sandbox: {
          paths: vmPaths,
          vmUse: vmLifecycle,
          host: {
            async open(): Promise<SandboxHandle> {
              vmOpenCount++;
              const bootLease = await vmLifecycle.acquire({ kind: 'session', id: 'fake-open:' + ++fakeUseSeq }, { start: true });
              try {
                const { a: link } = memoryLink();
                activeLinks.add(link);
                return {
                  link,
                  mount: async () => {},
                  close: async () => {
                    activeLinks.delete(link);
                    link.close();
                  },
                };
              } finally {
                bootLease.release();
              }
            },
          },
          connect: async (link: Link, hostServices: Parameters<typeof createClaudeDriver>[0]['host'], ref: AccountRef) => {
            const vmConfigDir = vmMirrorDirs.get(ref.accountId) ?? base;
            const vmWorkDir = path.join(home, 'vm-work-' + ref.accountId);
            fs.mkdirSync(vmWorkDir, { recursive: true });
            const rawDriver = createClaudeDriver({
              platform: process.platform,
              machine: ref.machine,
              workDir: vmWorkDir,
              cli: { command: process.execPath, args: [js] },
              host: hostServices,
              spawn: (command, args, spawnOpts) => {
                vmSpawnCount++;
                const mappedCwd = spawnOpts?.cwd ? (toHost(spawnOpts.cwd) ?? spawnOpts.cwd) : vmWorkDir;
                return spawnHost(command, args, { ...spawnOpts, cwd: mappedCwd });
              },
              fetch: async () => { throw fault('UNSUPPORTED', '假虚拟机未开放网络'); },
              log: () => {},
            });
            // 与真实 connectSandbox 一致：虚拟机停止关断链路时，终止沙箱内所有驱动会话进程，并归还 VM 占用。
            const activeLeases = new Set<() => void>();
            const releaseAllLeases = () => {
              for (const fn of [...activeLeases]) fn();
              activeLeases.clear();
            };
            const disposeDriver = () => {
              releaseAllLeases();
              return rawDriver.dispose().catch(() => {});
            };
            activeDisposes.add(disposeDriver);
            const offLink = link.onState(status => {
              if (status === 'closed') void disposeDriver();
            });
            const driver: EngineDriver = {
              ...rawDriver,
              start: async (spec, emit) => {
                const kind = spec.parent ? 'delegate' : 'session';
                const lease = await vmLifecycle.acquire({ kind, id: `fake-driver:${ref.accountId}:${++fakeUseSeq}` }, { start: true });
                let released = false;
                const releaseLease = () => {
                  if (released) return;
                  released = true;
                  activeLeases.delete(releaseLease);
                  lease.release();
                };
                activeLeases.add(releaseLease);
                try {
                  const handle = await rawDriver.start({
                    ...spec,
                    cwd: toHost(spec.cwd) ?? spec.cwd,
                    account: {
                      ...spec.account,
                      home: vmConfigDir,
                      env: { ...spec.account.env, CLAUDE_CONFIG_DIR: vmConfigDir },
                    },
                  }, event => {
                    if (event.kind === 'exit') releaseLease();
                    emit(event);
                  });
                  const origClose = handle.close.bind(handle);
                  handle.close = async () => {
                    try { await origClose(); } finally { releaseLease(); }
                  };
                  return handle;
                } catch (err) {
                  releaseLease();
                  throw err;
                }
              },
              dispose: async () => {
                offLink();
                activeDisposes.delete(disposeDriver);
                releaseAllLeases();
                await rawDriver.dispose();
              },
            };
            return { driver };
          },
        },
      };
    })() : undefined;
    const dual = new DualApplication(() => ({ accounts, database: path.join(dir, 'engine.db'),
      ...(routing ? { routing, claudeGuest: CLAUDE_GUEST_INSTALL,
        mailboxVm: { host: vmHost, usesVm: (id: string) => configuredAccounts?.some(
          account => account.id === boundTo(id) && account.placement === 'vm') === true } } : {}),
      codexAccounts: engine === 'claude' ? { list: () => ({ list: [] }), accountFor: () => null } : {
        list: () => ({ list: [{ id: 'a', label: 'A', loggedIn: true, active: true }] }),
        accountFor: (id: string) => id === 'a' ? { id, dir: codexHome } : null } }) as unknown as Omit<LocalDualOptions, 'createAppTools'>);
    if (engine === 'codex' && !from) sessionStore.bind(SID, { engine, accountId: 'a' });
    if (!from && !sessionStore.configOf(SID)) sessionStore.setConfig(SID, CONFIG);
    const promptStore = new PromptStore(dir);
    const connect = vi.spyOn(dual, 'connectMailbox');
    const manager = new Manager({ dual, ...(engine === 'codex' && { engineAccount: () => ({ id: 'a', dir: codexHome }) }), dots, stops, sessions, transcriptWrites: sessions.transcripts, prompts: promptStore, store: state, retryPollMs: 0, deferRecover: true,
      ...(opts?.cavemanLevel ? { cavemanLevel: opts.cavemanLevel } : {}),
      ...(opts?.rtkBin ? { rtkBin: opts.rtkBin } : {}),
      ...(opts?.rebuild ? {
        thresholdRebuild: opts.thresholdRebuild,
        suggestAccount: () => ({ account: 'acctb', remainPct: 80 }),
        accountModels: {
          remembered: () => CONFIG, defaults: () => CONFIG,
          // Claude 首次预检和排空后的同步复检共用账号目录。
          cliModels: id => id === 'acctb' || (opts.thresholdRebuild && id === 'a') ? [{ value: 'sonnet', displayName: 'Sonnet', efforts: ['low', 'medium'] }] : null,
        },
        rebuildTargets: {
          accounts: { resolveMovedToResult: key => ({ ok: true, record: { ...key, generation: 1, place: 'host', dir: null,
            label: '', createdAt: 1, position: 1, removedAt: null, disabled: false, shown: true } }) },
          status: () => ({ loggedIn: true, bindable: true, loggingIn: false }), occupation: () => 'idle',
          routeOf: () => ({ place: 'host' }), vmStatus: () => null,
        },
      } : {}),
      accounts: accounts as never, sessionStore });
    const registered = connect.mock.calls[0]![0];
    for (const name of ['onQueueChange', 'onQueueEmpty', 'onDeliveryDeferred', 'onDeliveryUnknown'] as const) vi.spyOn(registered, name);
    const start = () => manager.coordinator.recovery.startRecovery();
    if (!opts?.manualMailbox) dual.whenReady(() => { void start(); });
    manager['cwdOf'].set(SID, cwd);
    const mail = new CollabDb(path.join(dir, 'collab.db'));
    const peers = { selfName: () => 'local', resolve: () => undefined, refresh: async () => [] };
    const mailbox = new Mailbox({ db: mail, peers, redispatchMs: 50 });
    const messenger = new SessionMessenger({ db: mail, mailbox, peers, manager, titleOf: () => '', collabWorkspace: () => cwd });
    manager.setSessionSender((id, args) => messenger.send(id, args));
    manager.handoffs.mail = id => messenger.mailState(id);
    manager.handoffs.format = (...params) => messenger.handoffText(...params);
    messenger.legacyFailure = (...params) => manager.legacyHandoffFailure(...params);
    const errorsBySession = new Map<string, string[]>();
    const ensureSub = (sessionId: string) => {
      let list = errorsBySession.get(sessionId);
      if (list) return list;
      list = [];
      errorsBySession.set(sessionId, list);
      const subs = manager['subs'].get(sessionId) ?? new Set();
      subs.add({ send: (m: { t: string; message?: string }) => { if (m.t === 'error' && m.message) list!.push(m.message); } } as never);
      manager['subs'].set(sessionId, subs);
      return list;
    };
    const errors = ensureSub(SID);
    let closed: Promise<void> | undefined;
    const host: Host = { manager, dual, stops, dots, sessionStore, state, mail, mailbox, promptStore, home, cwd, errors,
      mainMailbox: { host: registered, start },
      get store() { return dual.local.store; },
      get stop(): StopInfo | null { return stops.get(SID); },
      stopOf: (sessionId: string) => stops.get(sessionId),
      errorsOf: (sessionId: string) => ensureSub(sessionId),
      bindAccount(sessionId: string, accountId: string) {
        sessionStore.bind(sessionId, { engine: 'claude', accountId });
        manager['cwdOf'].set(sessionId, cwd);
        ensureSub(sessionId);
      },
      history: (id = SID) => historyOf(home, id),
      send(text: string, id: string = crypto.randomUUID(), isNew = false) {
        return host.sendTo(SID, text, id, isNew);
      },
      sendTo(sessionId: string, text: string, id: string = crypto.randomUUID(), isNew = false) {
        manager['cwdOf'].set(sessionId, cwd);
        ensureSub(sessionId);
        manager['sendInternal'](sessionId, cwd, text, CONFIG, { msgId: id, mode: 'later', isNew });
        return id;
      },
      raw: () => read(),
      recover() { mailbox.start(); manager.coordinator.recovery.startRecovery(); },
      sessionSend: (message, from = SID) => manager.sendSessionMessage(from, { message }),
      close: () => closed ??= (async () => {
        mailbox.stop();
        await manager.shutdown();
        await dual.dispose();
        messenger.dispose();
        mail.close();
        await state.idle().catch(() => {});
        state.closeAccounts();
      })(),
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
  /** 预留和开轮都必须等根事务提交；同步截取副本，避免等到下一微任务才观察。 */
  function atCommit(store: Host['store'], sessionId: string, messageId: string, phase: 'reserved' | 'started',
      stop: () => void) {
    const original = store.transaction;
    store.transaction = function<T>(work: () => T): T {
      const value = original.call(store, work) as T;
      if (!store['depth']) {
        const hit = phase === 'reserved'
          ? store.receipts.blocked(sessionId).some(r => r.item.messageId === messageId)
          : [...store.inflight()].some(r => r.sessionId === sessionId && store.turnInput(sessionId, r.turnId).some(m => m.id === messageId));
        if (hit) {
          store.transaction = original;
          stop();
        }
      }
      return value;
    };
  }
  /** 第 nth 次同步调用时断电；before=true 表示在调用发生前。不要用它判断异步完成或嵌套事务提交。 */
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
    root, cwd, boot, crash, crashAt, atCommit,
    vm: fakeVm,
    vmSpawns: () => vmSpawnCount,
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
      status: h.manager['runners'].get(SID)?.status, row: h.store.get(SID), pending: h.dual.local.mailbox.queue(SID),
      inflight: [...h.store.inflight()], blocked: h.store.receipts.blocked(SID).map(r => r.item.messageId) }; } catch (e) { return String(e); } }) }),
    async dispose() {
      await Promise.allSettled(hosts.map(host => host.close()));
      vi.unstubAllEnvs();
      const tmpRoot = fs.realpathSync.native(os.tmpdir());
      const rel = path.relative(tmpRoot, root);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !path.basename(root).includes('cosyee-')) {
        throw new Error(`拒绝清理非预期临时目录: ${root}`);
      }
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}
export const until = (check: () => unknown, message = '尚未满足') =>
  vi.waitFor(() => { if (!check()) throw Error(message); }, { timeout: 15_000, interval: 10 });

/** 命令行收到消息早于宿主确认回合开始，只看空闲或忙碌会认成上一轮，要按消息编号等对应那一轮。 */
export const untilTurn = (h: Pick<Host, 'dual' | 'manager'>, phase: 'running' | 'idle', msgId: string, message: string) =>
  vi.waitFor(async () => {
    const state = (await h.dual.local.registry.session(SID)).state();
    const turn = phase === 'running' ? state.turn : state.lastTurn;
    if (!turnHasMessage(turn, msgId) || h.manager['runners'].get(SID)?.status !== phase) throw Error(message);
  }, { timeout: 15_000, interval: 10 });
