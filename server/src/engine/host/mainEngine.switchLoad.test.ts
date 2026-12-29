// 换号加载（Codex、Pi、Agy）：真 Manager、真宿主、真适配器、假 CLI 子进程。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { Manager } from '../../claude/manager.js';
import * as bin from '../../cli/process.js';
import type { RunnerTimings } from '../../claude/runnerTypes.js';
import { PromptStore } from '../../claude/promptStore.js';
import { testSessions } from '../../session/sessionFixture.js';
import { DotState } from '../../state.js';
import { StopStore } from '../../stops.js';
import { StateStore } from '../../workspaces.js';
import { SessionStore } from '../../session/store.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import { LocalEngine } from '../runtime/engine.js';
import { RuntimeGate } from '../runtime/index.js';
import { DualApplication } from './application.js';
import type { LocalDualOptions } from './assemble.js';

type NativeEngine = 'codex' | 'pi' | 'agy';

interface AccountBehavior {
  mode?: 'normal' | 'exitOnStart' | 'failLoad' | 'hangLoad' | 'holdLoad' | 'holdFailLoad' | 'rejectSetModel' | 'hangModels' | 'holdModels';
  holdText?: string;
}

interface BehaviorMap {
  [accountId: string]: AccountBehavior | undefined;
}

interface TraceEntry {
  engine: NativeEngine;
  event: string;
  account?: string;
  pid?: number;
  resume?: boolean;
  sessionId?: string;
  text?: string;
  model?: string;
  /** 收到消息时生效的强度 */
  effort?: string;
}

const SID = '33333333-3333-4333-8333-333333333333';

const DEFAULT_CONFIG: Record<NativeEngine, SessionConfig> = {
  codex: { model: 'gpt-5', effort: 'low' },
  pi: { model: 'test/one', effort: 'low' },
  agy: { model: 'gemini-4-hydrogen', effort: 'low' },
};

const FAKE_CODEX = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('codex-cli 0.177.1'); process.exit(0); }
const home = process.env.CODEX_HOME;
const account = path.basename(home);
const traceFile = process.env.SWITCHLOAD_TRACE;
const behaviorFile = process.env.SWITCHLOAD_BEHAVIOR;
const readBehavior = () => {
  try { return (JSON.parse(fs.readFileSync(behaviorFile, 'utf8'))[account]) || {}; } catch { return {}; }
};
const trace = entry => fs.appendFileSync(traceFile, JSON.stringify({ engine: 'codex', account, pid: process.pid, ...entry }) + '\n');
const write = obj => process.stdout.write(JSON.stringify(obj) + '\n');

const initialBehavior = readBehavior();
trace({ event: 'spawn', mode: initialBehavior.mode || 'normal' });
if (initialBehavior.mode === 'exitOnStart') {
  process.stderr.write('simulated codex startup crash\n');
  process.exit(1);
}

const sessionPath = id => path.join(home, 'sessions', '2026', '01', '01', 'rollout-2026-01-01-' + id + '.jsonl');
const findRollout = id => {
  const root = path.join(home, 'sessions');
  if (!fs.existsSync(root)) return null;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.name.endsWith('-' + id + '.jsonl') || ent.name === id + '.jsonl') return full;
    }
  }
  return null;
};
const loadTurns = id => {
  const file = findRollout(id);
  if (!file) return null;
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  return lines.map(l => JSON.parse(l));
};
const saveTurns = (id, turns) => {
  const file = findRollout(id) || sessionPath(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, turns.map(t => JSON.stringify(t)).join('\n') + '\n');
};
const running = new Map();
let model;
const gateFile = traceFile + '.release';
setInterval(() => {
  if (!running.size || !fs.existsSync(gateFile)) return;
  try { fs.unlinkSync(gateFile); } catch {}
  for (const [id, info] of [...running.entries()]) {
    running.delete(id);
    const turns = loadTurns(id) || [];
    if (turns.length) turns[turns.length - 1].status = 'completed';
    saveTurns(id, turns);
    write({ method: 'item/completed', params: { threadId: id, turnId: info.turn, item: { id: crypto.randomUUID(), type: 'agentMessage', text: '回复:' + info.text } } });
    write({ method: 'turn/completed', params: { threadId: id, turn: { id: info.turn, status: 'completed' } } });
  }
}, 15).unref();

require('readline').createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', line => {
  if (!line.trim()) return;
  const m = JSON.parse(line), p = m.params || {}, id = p.threadId;
  const reply = result => write({ id: m.id, result });
  const fail = (message, code = -32600) => write({ id: m.id, error: { code, message } });
  const notify = (method, params) => write({ method, params: { threadId: id, ...params } });
  const b = readBehavior();
  model = p.model || model;
  switch (m.method) {
    case 'initialized': return;
    case 'initialize': return reply({ userAgent: 'codex/0.177.1' });
    case 'config/read': return reply({ config: { mcp_servers: {} } });
    case 'account/read': return reply({ account: { type: 'apiKey' } });
    case 'model/list': return reply({ data: ['gpt-5', 'gpt-5-mini', 'gpt-5-max'].map(model => ({ model, id: model, isDefault: model === 'gpt-5', inputModalities: ['text'],
      supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'low' })) });
    case 'thread/start': {
      const next = crypto.randomUUID();
      saveTurns(next, []);
      trace({ event: 'start', resume: false, sessionId: next });
      return reply({ thread: { id: next }, model: p.model || 'gpt-5' });
    }
    case 'thread/resume': {
      trace({ event: 'load', resume: true, sessionId: id, mode: b.mode || 'normal' });
      if (b.mode === 'hangLoad') return;
      if (b.mode === 'failLoad') return fail('simulated thread/resume failure');
      if (b.mode === 'holdFailLoad') {
        const iv = setInterval(() => { if (fs.existsSync(traceFile + '.release-load')) { clearInterval(iv); fail('simulated thread/resume failure'); } }, 15);
        iv.unref();
        return;
      }
      if (!findRollout(id)) return fail('thread not found');
      const finish = () => reply({ thread: { id, turns: loadTurns(id) || [] }, model: p.model || 'gpt-5' });
      if (b.mode === 'holdLoad') {
        const loadGate = traceFile + '.release-load';
        const iv = setInterval(() => {
          if (!fs.existsSync(loadGate)) return;
          clearInterval(iv);
          finish();
        }, 15);
        iv.unref();
        return;
      }
      return finish();
    }
    case 'thread/turns/list': return reply({ data: (loadTurns(id) || []).map(t => ({ ...t, itemsView: 'full' })), nextCursor: null });
    case 'turn/interrupt': {
      reply({});
      const info = running.get(id);
      if (info) {
        running.delete(id);
        const turns = loadTurns(id) || [];
        if (turns.length) turns[turns.length - 1].status = 'interrupted';
        saveTurns(id, turns);
        notify('turn/completed', { turn: { id: info.turn, status: 'interrupted' } });
      }
      return;
    }
    case 'turn/start': {
      const turn = crypto.randomUUID();
      const text = (p.input || []).map(x => x.text || '').join('');
      const items = [
        { id: p.clientUserMessageId || crypto.randomUUID(), type: 'userMessage', clientId: p.clientUserMessageId, content: p.input },
        { id: crypto.randomUUID(), type: 'agentMessage', text: '回复:' + text },
      ];
      trace({ event: 'user', sessionId: id, text, model, effort: p.effort });
      saveTurns(id, [...(loadTurns(id) || []), { id: turn, status: 'inProgress', items }]);
      running.set(id, { turn, text });
      reply({ turn: { id: turn } });
      notify('turn/started', { turn: { id: turn } });
      if (text.includes('HOLD')) return;
      running.delete(id);
      const turns = loadTurns(id) || [];
      if (turns.length) turns[turns.length - 1].status = 'completed';
      saveTurns(id, turns);
      notify('item/completed', { turnId: turn, item: items[1] });
      notify('turn/completed', { turn: { id: turn, status: 'completed' } });
      return;
    }
    default: return reply({});
  }
});
`;

const FAKE_PI = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const arg = flag => { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : undefined; };
const home = process.env.PI_CODING_AGENT_DIR || '';
const account = path.basename(home);
const traceFile = __TRACE_FILE__;
const behaviorFile = __BEHAVIOR_FILE__;
const readBehavior = () => {
  try { return (JSON.parse(fs.readFileSync(behaviorFile, 'utf8'))[account]) || {}; } catch { return {}; }
};
const trace = entry => fs.appendFileSync(traceFile, JSON.stringify({ engine: 'pi', account, pid: process.pid, ...entry }) + '\n');
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');

const initialBehavior = readBehavior();
trace({ event: 'spawn', mode: initialBehavior.mode || 'normal' });
if (initialBehavior.mode === 'exitOnStart') {
  process.stderr.write('simulated pi startup crash\n');
  process.exit(1);
}

const sessionFile = arg('--session') || path.join(arg('--session-dir') || home, 'session.jsonl');
const extPaths = [];
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '-e' && process.argv[i + 1]) extPaths.push(process.argv[i + 1]);
}
const tools = new Map(['read', 'bash', 'edit', 'write'].map(name => [name, { name }]));
let activeTools = ['read', 'bash', 'edit', 'write'];
const hooks = {};
const piStub = {
  on: (name, fn) => { (hooks[name] ??= []).push(fn); },
  registerTool: def => { tools.set(def.name, def); if (!activeTools.includes(def.name)) activeTools.push(def.name); },
  registerCommand: () => {},
  getAllTools: () => [...tools.values()],
  getActiveTools: () => [...activeTools],
  setActiveTools: list => { activeTools = list.filter(n => tools.has(n)); },
  sendMessage: () => {},
};
const ready = (async () => {
  for (const extPath of extPaths) {
    if (!fs.existsSync(extPath)) continue;
    const mod = await import(pathToFileURL(extPath).href);
    const setup = typeof mod.default === 'function' ? mod.default : typeof mod === 'function' ? mod : null;
    if (setup) await setup(piStub);
  }
  if (hooks.session_start) {
    for (const fn of hooks.session_start) await fn({}, {});
  }
})();

let model = { provider: 'test', id: 'one', name: 'one', reasoning: true, contextWindow: 10000, input: ['text'] };
let thinkingLevel = 'low';
let messages = fs.existsSync(sessionFile) ? (() => {
  try { return JSON.parse(fs.readFileSync(sessionFile, 'utf8')); } catch { return []; }
})() : [];
const save = () => {
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, JSON.stringify(messages));
};
let held = null;
const gateFile = traceFile + '.release';
const finishTurn = text => {
  messages.push({ role: 'user', content: [{ type: 'text', text }] });
  messages.push({ role: 'assistant', content: [{ type: 'text', text: '回复:' + text }] });
  save();
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '回复:' + text } });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '回复:' + text }], stopReason: 'stop', usage: { input: 5, output: 3 } } });
  send({ type: 'turn_end' });
  send({ type: 'agent_end' });
  send({ type: 'agent_settled', aborted: false });
};
setInterval(() => {
  if (!held || !fs.existsSync(gateFile)) return;
  try { fs.unlinkSync(gateFile); } catch {}
  const text = held;
  held = null;
  finishTurn(text);
}, 15).unref();

const rl = createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', line => {
  void (async () => {
    await ready;
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const reply = (data = {}) => send({ type: 'response', id: msg.id, command: msg.type, success: true, data });
    const fail = error => send({ type: 'response', id: msg.id, command: msg.type, success: false, error });
    const b = readBehavior();
    if (msg.type === 'get_state') {
      const resume = fs.existsSync(sessionFile);
      trace({ event: 'load', resume, sessionId: path.basename(sessionFile), mode: b.mode || 'normal' });
      if (b.mode === 'hangLoad') return;
      if (b.mode === 'failLoad') return fail('simulated pi get_state failure');
      if (b.mode === 'holdFailLoad') {
        const iv = setInterval(() => { if (fs.existsSync(traceFile + '.release-load')) { clearInterval(iv); fail('simulated pi get_state failure'); } }, 15);
        iv.unref();
        return;
      }
      const finish = () => { save(); reply({ sessionFile, model, thinkingLevel }); };
      if (b.mode === 'holdLoad') {
        const loadGate = traceFile + '.release-load';
        const iv = setInterval(() => {
          if (!fs.existsSync(loadGate)) return;
          clearInterval(iv);
          finish();
        }, 15);
        iv.unref();
        return;
      }
      return finish();
    }
    if (msg.type === 'get_available_models') {
      return reply({ models: ['one', 'two', 'three'].map(id => ({ ...model, id, name: id })) });
    }
    if (msg.type === 'get_available_thinking_levels') {
      return reply({ levels: ['off', 'low', 'medium', 'high'] });
    }
    if (msg.type === 'set_model') {
      model = { ...model, provider: msg.provider || model.provider, id: msg.modelId || model.id };
      return reply({ model });
    }
    if (msg.type === 'set_thinking_level') {
      thinkingLevel = msg.level || thinkingLevel;
      return reply({ thinkingLevel });
    }
    if (msg.type === 'abort') {
      reply({});
      if (held) {
        held = null;
        send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted' } });
        send({ type: 'turn_end' });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled', aborted: true });
      }
      return;
    }
    if (msg.type === 'prompt' || msg.type === 'steer') {
      const text = String(msg.message || '');
      trace({ event: 'user', sessionId: path.basename(sessionFile), text, model: model.provider + '/' + model.id, effort: thinkingLevel });
      reply({ disposition: 'accepted' });
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      if (text.includes('HOLD')) {
        held = text;
        return;
      }
      finishTurn(text);
      return;
    }
    reply({});
  })();
});
`;

const FAKE_AGY = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
const arg = flag => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
const geminiDir = arg('--gemini-dir') || '';
const appDataDir = arg('--app-data-dir') || '';
const home = path.join(geminiDir, appDataDir);
const account = path.basename(home);
const traceFile = process.env.SWITCHLOAD_TRACE;
const behaviorFile = process.env.SWITCHLOAD_BEHAVIOR;
const readBehavior = () => {
  try { return (JSON.parse(fs.readFileSync(behaviorFile, 'utf8'))[account]) || {}; } catch { return {}; }
};
const trace = entry => fs.appendFileSync(traceFile, JSON.stringify({ engine: 'agy', account, pid: process.pid, ...entry }) + '\n');
const send = obj => console.log(JSON.stringify({ jsonrpc: '2.0', ...obj }));

const initialBehavior = readBehavior();
trace({ event: 'spawn', mode: initialBehavior.mode || 'normal' });
if (initialBehavior.mode === 'exitOnStart') {
  process.stderr.write('simulated agy startup crash\n');
  process.exit(1);
}

let sessionId = '';
let currentModelId = 'gemini-4-hydrogen-low';
const availableModels = [
  { modelId: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen' },
  { modelId: 'gemini-4-carbon-low', name: 'Gemini Carbon' },
  { modelId: 'gemini-4-neon-low', name: 'Gemini Neon' },
];
let waitingId = null;
let waitingText = '';
const gateFile = traceFile + '.release';
const update = (sessionUpdate, extra) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...extra } } });
const finishTurn = (id, text, stopReason = 'end_turn') => {
  if (text) update('agent_message_chunk', { content: { type: 'text', text: '回复:' + text } });
  send({ id, result: { stopReason, usage: { inputTokens: 10, outputTokens: 4 } } });
};
setInterval(() => {
  if (waitingId === null || !fs.existsSync(gateFile)) return;
  try { fs.unlinkSync(gateFile); } catch {}
  const id = waitingId, text = waitingText;
  waitingId = null;
  waitingText = '';
  finishTurn(id, text);
}, 15).unref();

const convFile = sid => path.join(home, 'conversations', sid + '.db');
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { method, id, params } = JSON.parse(line);
  const b = readBehavior();
  if (method === 'initialize') {
    send({ id, result: { agentInfo: { version: '1.5.30' } } });
  } else if (method === 'session/new') {
    if (b.mode === 'hangModels' || b.mode === 'holdModels') trace({ event: 'models' });
    if (b.mode === 'hangModels') continue;
    if (b.mode === 'holdModels') while (!fs.existsSync(traceFile + '.release-load')) await new Promise(r => setTimeout(r, 15));
    sessionId = crypto.randomUUID();
    fs.mkdirSync(path.dirname(convFile(sessionId)), { recursive: true });
    fs.writeFileSync(convFile(sessionId), 'agy-conv-' + sessionId);
    trace({ event: 'start', resume: false, sessionId });
    send({ id, result: { sessionId, models: { currentModelId, availableModels }, modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] } } });
  } else if (method === 'session/load') {
    sessionId = params.sessionId;
    trace({ event: 'load', resume: true, sessionId, mode: b.mode || 'normal' });
    if (b.mode === 'hangLoad') continue;
    if (b.mode === 'failLoad') {
      send({ id, error: { code: -32000, message: 'simulated agy session/load failure' } });
      continue;
    }
    if (b.mode === 'holdFailLoad') {
      const failGate = traceFile + '.release-load';
      const iv = setInterval(() => {
        if (!fs.existsSync(failGate)) return;
        clearInterval(iv);
        send({ id, error: { code: -32000, message: 'simulated agy session/load failure' } });
      }, 15);
      iv.unref();
      continue;
    }
    if (!fs.existsSync(convFile(sessionId))) {
      send({ id, error: { code: -32000, message: 'conversation not found' } });
      continue;
    }
    const finishLoad = () => send({ id, result: { models: { currentModelId, availableModels }, modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] } } });
    if (b.mode === 'holdLoad') {
      const loadGate = traceFile + '.release-load';
      const iv = setInterval(() => {
        if (!fs.existsSync(loadGate)) return;
        clearInterval(iv);
        finishLoad();
      }, 15);
      iv.unref();
      continue;
    }
    finishLoad();
  } else if (method === 'session/set_model') {
    trace({ event: 'set_model', sessionId, model: params.modelId, mode: b.mode || 'normal' });
    if (b.mode === 'rejectSetModel') {
      send({ id, error: { code: -32602, message: 'Unknown model ID' } });
    } else {
      currentModelId = params.modelId;
      send({ id, result: {} });
    }
  } else if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    send({ id, result: {} });
  } else if (method === 'session/cancel') {
    send({ id, result: {} });
    if (waitingId !== null) {
      const wid = waitingId;
      waitingId = null;
      waitingText = '';
      finishTurn(wid, '', 'cancelled');
    }
  } else if (method === 'session/prompt') {
    const text = (params.prompt || []).map(x => x.text || '').join('');
    trace({ event: 'user', sessionId, text, model: currentModelId });
    if (text.includes('HOLD')) {
      waitingId = id;
      waitingText = text;
    } else {
      finishTurn(id, text);
    }
  } else {
    send({ id, result: {} });
  }
}
`;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const until = (check: () => unknown, message = '条件未满足', timeout = 15_000) =>
  vi.waitFor(() => { if (!check()) throw new Error(message); }, { timeout, interval: 15 });

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function createSwitchHarness(engine: NativeEngine, opts: { timings?: Partial<RunnerTimings> } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-switchload-')));
  const cwd = path.join(root, 'work');
  const home = path.join(root, 'cosyee-home');
  const traceFile = path.join(root, 'trace.jsonl');
  const behaviorFile = path.join(root, 'behavior.json');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(behaviorFile, JSON.stringify({}));

  const win = process.platform === 'win32';
  vi.stubEnv('COSYEE_HOME', home);
  const stateDir = path.join(home, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const state = new StateStore(path.join(stateDir, 'state.json'));
  const accountDir = (eng: NativeEngine, id: string) =>
    path.join(home, `${eng}-accounts`, id);
  for (const id of ['a', 'b']) {
    fs.mkdirSync(accountDir(engine, id), { recursive: true });
  }

  // 生成假 CLI
  const codexJs = path.join(root, 'fake-codex.cjs');
  const codexBin = path.join(root, win ? 'codex.cmd' : 'codex');
  fs.writeFileSync(codexJs, FAKE_CODEX);
  fs.writeFileSync(codexBin, win ? `@"${process.execPath}" "%~dp0fake-codex.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${codexJs}" "$@"\n`, { mode: 0o755 });

  const piMjs = path.join(root, 'fake-pi.mjs');
  fs.writeFileSync(
    piMjs,
    FAKE_PI
      .replace('__TRACE_FILE__', JSON.stringify(traceFile))
      .replace('__BEHAVIOR_FILE__', JSON.stringify(behaviorFile)),
  );

  const agyMjs = path.join(root, 'fake-agy.mjs');
  fs.writeFileSync(agyMjs, FAKE_AGY);
  if (engine === 'agy') {
    const origSpec = bin.spawnSpec;
    vi.spyOn(bin, 'spawnSpec').mockImplementation((p, args) =>
      p === agyMjs ? origSpec(process.execPath, [agyMjs, ...args]) : origSpec(p, args));
  }

  vi.stubEnv('COSYEE_HOME', home);
  vi.stubEnv('SWITCHLOAD_TRACE', traceFile);
  vi.stubEnv('SWITCHLOAD_BEHAVIOR', behaviorFile);
  if (engine === 'codex') vi.stubEnv('COSYEE_CODEX', codexBin);

  const claudeDir = path.join(home, 'claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeAccounts = {
    listAsync: async () => ({ list: [] }),
    dirFor: () => claudeDir,
    activeId: () => 'a',
    subagentClaudeId: () => 'a',
    sessionAccountState: () => ({ id: 'a', missing: false }),
    resolveApi: () => null,
    resolve: () => ({ id: 'a', dir: claudeDir }),
    prepare() {},
  };

  const codexAccounts = {
    list: () => ({ list: ['a', 'b'].map(id => ({ id, label: id.toUpperCase(), loggedIn: true, active: id === 'a' })) }),
    accountFor: (id: string) => (id === 'a' || id === 'b') ? { id, dir: accountDir('codex', id) } : null,
  };
  const agyAccounts = {
    list: () => ({ list: ['a', 'b'].map(id => ({ id, label: id.toUpperCase(), loggedIn: true, active: id === 'a' })) }),
    accountFor: (id: string) => (id === 'a' || id === 'b') ? { id, dir: accountDir('agy', id) } : null,
  };
  const piAdapter = createPiAdapter({
    machine: 'local',
    install: async () => { throw new Error('no VM'); },
    locate: async () => ({ command: process.execPath, args: [piMjs] }),
    watchAccounts: () => () => {},
    accounts: async () => ['a', 'b'].map(id => ({
      id, label: id.toUpperCase(), home: accountDir('pi', id), state: 'ready' as const, isDefault: id === 'a',
    })),
  });

  const gate = new RuntimeGate();
  const dual = new DualApplication(() => ({
    accounts: claudeAccounts,
    codexAccounts: engine === 'codex' ? codexAccounts : { list: () => ({ list: [] }), accountFor: () => null },
    ...(engine === 'pi' ? {
      piAdapter,
      piLaunch: (id: string) => ({ command: process.execPath, args: [piMjs], dir: accountDir('pi', id) }),
    } : {}),
    ...(engine === 'agy' ? { agy: { accounts: agyAccounts, watch: () => () => {}, env: { ...process.env, COSYEE_AGY: agyMjs } } } : {}),
    gate,
    database: path.join(home, 'engine.db'),
  }) as unknown as Omit<LocalDualOptions, 'createAppTools'>);

  const dots = new DotState(state);
  const stops = new StopStore(state);
  const sessions = testSessions(dots);
  const sessionStore = new SessionStore({ state, enginesFile: path.join(home, 'bindings.json') });
  sessionStore.bind(SID, { engine, accountId: 'a' });
  const promptStore = new PromptStore(home);
  sessionStore.setConfig(SID, { ...DEFAULT_CONFIG[engine] });
  const configs = {
    get: (id: string) => sessionStore.configOf(id) ?? { ...DEFAULT_CONFIG[engine] },
    set: (id: string, cfg: SessionConfig) => sessionStore.setConfig(id, cfg),
  };
  const engines = {
    get: (id: string) => sessionStore.binding(id),
    set: (id: string, b: { engine: NativeEngine; accountId?: string; nativeId?: string }) => sessionStore.bind(id, b),
    has: (id: string) => sessionStore.hasEngineBinding(id),
  };
  const engineAccount = (eng: string, id?: string) => {
    if (eng !== engine) return null;
    const target = id ?? 'a';
    return (target === 'a' || target === 'b') ? { id: target, dir: accountDir(engine, target) } : null;
  };
  const manager = new Manager({
    dual,
    dots,
    stops,
    sessions,
    prompts: promptStore,
    store: state,
    timings: opts.timings,
    retryPollMs: 0,
    deferRecover: true,
    accounts: claudeAccounts as never,
    sessionStore,
    engineAccount,
    engineLoggedIn: (eng, id) => eng === engine && (id === 'a' || id === 'b'),
  });
  manager['cwdOf'].set(SID, cwd);
  dual.whenReady(() => { void manager.coordinator.recovery.startRecovery(); });

  const errors: string[] = [];
  const shownConfigs: SessionConfig[] = [];
  /** 界面收到的 settings（applied）事件 */
  const shownSettings: Array<{ model?: string; effort?: string }> = [];
  const switchEvents: Array<{ state: string; from: string; to: string; error?: string }> = [];
  const client = {
    send: (m: { t: string; applied?: unknown; config?: SessionConfig; state?: string; from?: string; to?: string; error?: string; message?: string }) => {
      if (m.t === 'error' && m.message) errors.push(m.message);
      if (m.t === 'session.config') shownConfigs.push(m.config!);
      if (m.t === 'settings') shownSettings.push((m as { applied?: { model?: string; effort?: string } }).applied ?? {});
      if (m.t === 'account-switch') {
        switchEvents.push({ state: m.state!, from: m.from!, to: m.to!, error: m.error });
      }
    },
  };
  manager['subs'].set(SID, new Set([client]) as never);
  // session.config 由 broadcast 发给全部连接，不走会话订阅
  manager['clients'].add(client as never);

  const readTrace = (): TraceEntry[] =>
    fs.existsSync(traceFile)
      ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as TraceEntry)
      : [];

  const setBehavior = (map: BehaviorMap) => {
    fs.writeFileSync(behaviorFile, JSON.stringify(map));
  };

  const send = (text: string, isNew = false, id = crypto.randomUUID()) => {
    manager['sendInternal'](SID, cwd, text, configs.get(SID)!, { msgId: id, mode: 'later', isNew });
    return id;
  };

  const waitIdle = () => until(
    () => !dual.local.mailbox.hasOutstanding(SID) && manager['runners'].get(SID)?.status === 'idle',
    `${engine} 会话未回到空闲`,
  );

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await manager.shutdown();
    await dual.dispose();
    await state.idle().catch(() => {});
    state.closeAccounts();
    if (root.startsWith(os.tmpdir() + path.sep) && path.basename(root).startsWith('cosyee-')) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
  cleanups.push(dispose);

  const switchAccount = (target: string, extra: { force?: boolean; quota?: boolean; model?: string; effort?: SessionConfig['effort'] } = {}) => {
    const model = extra.model ?? DEFAULT_CONFIG[engine].model;
    const effort = extra.effort ?? DEFAULT_CONFIG[engine].effort;
    if (extra.quota) {
      return manager['performAccountSwitch'](
        SID,
        target,
        { force: extra.force ?? true, model, effort },
        {
          phase: 'switching-out',
          originalAccount: engines.get(SID)?.accountId ?? 'a',
          originalConfig: configs.get(SID) ?? { ...DEFAULT_CONFIG[engine] },
          target: { account: target, model, effort },
        } as never,
      );
    }
    return manager.switchSessionAccount(SID, target, {
      force: extra.force ?? true,
      ...(extra.model ? { model: extra.model } : {}),
      ...(extra.effort ? { effort: extra.effort } : {}),
    });
  };

  return {
    engine, root, cwd, home, manager, dual, engines, configs, gate, switchEvents, shownConfigs, shownSettings, errors,
    setBehavior,
    readTrace,
    send,
    waitIdle,
    switchAccount,
    release: () => fs.writeFileSync(traceFile + '.release', ''),
    releaseLoad: () => fs.writeFileSync(traceFile + '.release-load', ''),
    storeAccount: () => dual.local.store.get(SID)?.account.accountId,
    boundAccount: () => engines.get(SID)?.accountId,
    dispose,
  };
}

async function seedSession(h: ReturnType<typeof createSwitchHarness>) {
  h.send('你好', true);
  await until(
    () => h.readTrace().some(t => t.event === 'user' && t.text?.includes('你好')),
    `未收到首条消息 trace=${JSON.stringify(h.readTrace())} errors=${JSON.stringify(h.errors)} status=${h.manager['runners'].get(SID)?.status}`,
  );
  await h.waitIdle();
  expect(h.engines.get(SID)?.nativeId).toBeTruthy();
}

describe.each<NativeEngine>(['codex', 'pi', 'agy'])('换号加载 - %s', engine => {
  it('S1: 目标进程启动即退出时提示切换失败、绑定和会话记录回到原账号，且之后能在原账号继续聊', async () => {
    const h = createSwitchHarness(engine);
    await seedSession(h);

    // 目标账号 b 启动即退出（Agy 非配额换号失败会转入 S10 交接兜底，此处用 quota 测纯回滚路径）
    h.setBehavior({ b: { mode: 'exitOnStart' } });
    const res = await h.switchAccount('b', { force: true, quota: engine === 'agy' });

    expect(res.ok).toBe(false);
    expect(h.switchEvents.some(e => e.state === 'failed' && e.from === 'a' && e.to === 'b')).toBe(true);
    expect(h.boundAccount()).toBe('a');
    expect(h.storeAccount()).toBe('a');
    expect(h.readTrace().some(t => t.event === 'spawn' && t.account === 'b')).toBe(true);

    // 之后能在原账号 a 继续聊
    h.send('回到原账号继续聊');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('回到原账号继续聊')));
    await h.waitIdle();
    expect(h.boundAccount()).toBe('a');
    expect(h.storeAccount()).toBe('a');
  }, 30_000);

  it('S2: 目标进程拉起但加载会话失败时提示切换失败、绑定和会话记录回到原账号，且之后能在原账号继续聊', async () => {
    const h = createSwitchHarness(engine);
    await seedSession(h);

    h.setBehavior({ b: { mode: 'failLoad' } });
    const res = await h.switchAccount('b', { force: true, quota: engine === 'agy' });

    expect(res.ok).toBe(false);
    expect(h.switchEvents.some(e => e.state === 'failed' && e.from === 'a' && e.to === 'b')).toBe(true);
    expect(h.boundAccount()).toBe('a');
    expect(h.storeAccount()).toBe('a');
    expect(h.readTrace().some(t => t.event === 'load' && t.account === 'b')).toBe(true);

    h.send('加载失败后继续聊');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('加载失败后继续聊')));
    await h.waitIdle();
    expect(h.boundAccount()).toBe('a');
    expect(h.storeAccount()).toBe('a');
  }, 30_000);

  it('S3: 换号成功时目标账号进程只起一次，暂存与排队消息只处理一次', async () => {
    const h = createSwitchHarness(engine);
    await seedSession(h);

    // 让原账号处于执行中，制造一条排队消息
    h.send('HOLD 第一轮');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('HOLD 第一轮')));
    h.send('换号后待处理');
    await until(() => (h.manager['runners'].get(SID)?.queueItems().length ?? 0) >= 1);
    const resume = vi.spyOn(h.manager.coordinator.recovery, 'resumeSession');
    const wake = vi.spyOn(h.dual.local.mailbox, 'wakeHead');

    const switching = h.switchAccount('b', { force: false });
    await until(() => h.switchEvents.some(e => e.state === 'waiting' && e.to === 'b'));
    h.release();
    const res = await switching;
    expect(res.ok).toBe(true);
    expect(h.switchEvents.some(e => e.state === 'done' && e.from === 'a' && e.to === 'b')).toBe(true);
    expect(h.boundAccount()).toBe('b');
    expect(h.storeAccount()).toBe('b');

    const delivery = resume.mock.calls.findIndex(([id, phase]) => id === SID && phase === 'deliver-only');
    expect(delivery).toBeGreaterThanOrEqual(0);
    expect(wake.mock.calls.some(([id], i) => id === SID && wake.mock.invocationCallOrder[i] > resume.mock.invocationCallOrder[delivery])).toBe(true);
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'b' && t.text?.includes('换号后待处理')));
    await h.waitIdle();

    const bSpawns = h.readTrace().filter(t => t.event === 'spawn' && t.account === 'b');
    expect(bSpawns).toHaveLength(1);
    const bLoads = h.readTrace().filter(t => t.event === 'load' && t.account === 'b');
    expect(bLoads.length).toBeGreaterThanOrEqual(1);
    const bHandled = h.readTrace().filter(t => t.event === 'user' && t.account === 'b' && t.text?.includes('换号后待处理'));
    expect(bHandled).toHaveLength(1);
  }, 30_000);

  it('S4: 换号前已有排队消息且换号中又发新消息，换号完成前目标进程不收消息，之后不丢不重', async () => {
    const h = createSwitchHarness(engine);
    await seedSession(h);

    h.send('HOLD 占位');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('HOLD 占位')));
    h.send('换号前排队1');
    await until(() => (h.manager['runners'].get(SID)?.queueItems().length ?? 0) >= 1);

    // 让目标进程卡在加载阶段，期间发新消息
    h.setBehavior({ b: { mode: 'holdLoad' } });
    const switching = h.switchAccount('b', { force: false });
    await until(() => h.switchEvents.some(e => e.state === 'waiting' && e.to === 'b'));
    h.release();
    await until(() => h.readTrace().some(t => t.event === 'load' && t.account === 'b'));

    h.send('换号中新消息2');
    // 给事件循环足够时间，确认加载期间目标进程收到 0 条用户消息
    await new Promise(r => setTimeout(r, 120));
    expect(h.readTrace().filter(t => t.event === 'user' && t.account === 'b')).toHaveLength(0);

    h.releaseLoad();
    const res = await switching;
    expect(res.ok).toBe(true);

    await until(() => {
      const texts = h.readTrace().filter(t => t.event === 'user' && t.account === 'b').map(t => t.text ?? '');
      return texts.some(t => t.includes('换号前排队1')) && texts.some(t => t.includes('换号中新消息2'));
    });
    await h.waitIdle();

    const bUsers = h.readTrace().filter(t => t.event === 'user' && t.account === 'b');
    expect(bUsers.filter(t => t.text?.includes('换号前排队1'))).toHaveLength(1);
    expect(bUsers.filter(t => t.text?.includes('换号中新消息2'))).toHaveLength(1);
  }, 30_000);

  it('S5: 换号失败后目标进程已退出、门禁占用已释放、无残留，原账号可正常发送', async () => {
    const h = createSwitchHarness(engine);
    await seedSession(h);

    h.setBehavior({ b: { mode: 'failLoad' } });
    const res = await h.switchAccount('b', { force: true, quota: engine === 'agy' });
    expect(res.ok).toBe(false);

    const bSpawn = h.readTrace().find(t => t.event === 'spawn' && t.account === 'b');
    expect(bSpawn?.pid).toBeTruthy();
    await until(() => !isPidAlive(bSpawn!.pid!), `目标进程 pid=${bSpawn!.pid} 未退出`);
    expect(h.gate.holders({ type: engine, machine: 'local', accountId: 'b' })).toHaveLength(0);

    h.send('清理后原账号发送');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('清理后原账号发送')));
    await h.waitIdle();
    expect(h.boundAccount()).toBe('a');
    expect(h.storeAccount()).toBe('a');
  }, 30_000);

  it('S6: 目标进程加载卡死时按时限失败并回滚到原账号，且杀掉卡死子进程', async () => {
    const h = createSwitchHarness(engine, { timings: { requestTimeoutMs: 1_500 } });
    await seedSession(h);

    h.setBehavior({ b: { mode: 'hangLoad' } });
    const delay = globalThis.setTimeout.bind(globalThis);
    const create = h.manager['createEngine'].bind(h.manager);
    vi.spyOn(h.manager as never, 'createEngine' as never).mockImplementationOnce(((...params: unknown[]) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      return (create as (...a: unknown[]) => unknown)(...params);
    }) as never);
    const startedAt = Date.now();
    const switching = h.switchAccount('b', { force: true, quota: engine === 'agy' });
    try {
      while (!h.readTrace().some(t => t.event === 'load' && t.account === 'b')) {
        expect(Date.now() - startedAt).toBeLessThan(8_000);
        await new Promise<void>(resolve => delay(resolve, 15));
      }
      vi.advanceTimersByTime(1_500);
    } finally { vi.useRealTimers(); }
    const res = await switching;
    expect(res.ok).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(8_000);
    expect(h.boundAccount()).toBe('a');
    expect(h.storeAccount()).toBe('a');

    const bSpawn = h.readTrace().find(t => t.event === 'spawn' && t.account === 'b');
    expect(bSpawn?.pid).toBeTruthy();
    await until(() => !isPidAlive(bSpawn!.pid!), `卡死目标进程 pid=${bSpawn!.pid} 未被杀掉`);
    expect(h.gate.holders({ type: engine, machine: 'local', accountId: 'b' })).toHaveLength(0);
  }, 30_000);

  it('S7: 换号失败回滚后，再次手动换号能够成功', async () => {
    const h = createSwitchHarness(engine);
    await seedSession(h);

    h.setBehavior({ b: { mode: 'failLoad' } });
    const first = await h.switchAccount('b', { force: true, quota: engine === 'agy' });
    expect(first.ok).toBe(false);
    expect(h.boundAccount()).toBe('a');
    expect(h.storeAccount()).toBe('a');

    // 恢复目标账号正常后再次手动换号
    h.setBehavior({ b: { mode: 'normal' } });
    const second = await h.switchAccount('b', { force: true });
    expect(second.ok).toBe(true);
    expect(h.boundAccount()).toBe('b');
    expect(h.storeAccount()).toBe('b');

    h.send('二次换号成功聊天');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'b' && t.text?.includes('二次换号成功聊天')));
    await h.waitIdle();
  }, 30_000);
});

describe('换号加载 - 公共场景', () => {
  it('S8: 加载期间服务关闭，能在现有时限内退出且绑定与会话记录停在同一账号', async () => {
    const h = createSwitchHarness('codex', { timings: { requestTimeoutMs: 60_000 } });
    await seedSession(h);

    h.setBehavior({ b: { mode: 'hangLoad' } });
    const switching = h.switchAccount('b', { force: true });
    await until(() => h.readTrace().some(t => t.event === 'load' && t.account === 'b'));

    const shutStart = Date.now();
    await h.manager.shutdown(5_000);
    const shutElapsed = Date.now() - shutStart;
    await switching;

    expect(shutElapsed).toBeLessThan(5_000);
    const bSpawn = h.readTrace().find(t => t.event === 'spawn' && t.account === 'b');
    expect(bSpawn?.pid).toBeTruthy();
    await until(() => !isPidAlive(bSpawn!.pid!), `关闭后子进程 pid=${bSpawn!.pid} 未退出`);
    expect(h.boundAccount()).toBe(h.storeAccount());
    expect(h.boundAccount()).toBe('a');
  }, 30_000);

  it('S9: 服务重启排空期间普通 loadSession（无换号许可）仍不启动新进程', async () => {
    const h = createSwitchHarness('codex');
    await seedSession(h);

    await h.manager.coordinator.drainSession(SID, { reason: 'restart', force: true });
    await h.manager['awaitRunnerExit'](SID);
    const spawnsBefore = h.readTrace().filter(t => t.event === 'spawn').length;

    const runner = h.manager['createEngine'](SID, h.cwd, false, h.configs.get(SID)!, true);
    h.manager['runners'].set(SID, runner);
    await runner.loadSession?.();

    const spawnsAfter = h.readTrace().filter(t => t.event === 'spawn').length;
    expect(spawnsAfter).toBe(spawnsBefore);
  }, 30_000);

  it('Agy 回滚后交接兜底前账号失效：仅一次 failed，不发起交接', async () => {
    const h = createSwitchHarness('agy');
    await seedSession(h);
    h.setBehavior({ b: { mode: 'failLoad' } });
    const account = h.manager['engineAccount']!;
    const migrate = h.dual.switchAccount.bind(h.dual);
    let restored = false;
    vi.spyOn(h.dual, 'switchAccount').mockImplementation(async (...params) => {
      const result = await migrate(...params);
      if (params[2] === 'a') restored = true;
      return result;
    });
    vi.spyOn(h.manager, 'handoffSession');
    vi.spyOn(h.manager as unknown as { engineAccount: typeof account }, 'engineAccount').mockImplementation((engine, target) =>
      restored && target === 'b' ? null : account(engine, target));
    expect(await h.switchAccount('b')).toMatchObject({ ok: false, code: 409 });
    expect(restored).toBe(true);
    expect(h.switchEvents.map(e => e.state)).toEqual(['waiting', 'failed']);
    expect(h.manager.handoffSession).not.toHaveBeenCalled();
  }, 30_000);

  it('S10: Agy 手动换号加载失败时触发交接兜底，行为与 main 一致', async () => {
    const h = createSwitchHarness('agy');
    await seedSession(h);

    h.setBehavior({ b: { mode: 'failLoad' } });
    const res = await h.switchAccount('b', { force: true });

    expect(h.switchEvents.some(e => e.state === 'failed' && e.from === 'a' && e.to === 'b' && e.error === '迁移失败，改用交接')).toBe(true);
    expect(res.ok).toBe(true);
    expect(h.readTrace().some(t => t.event === 'load' && t.account === 'b')).toBe(true);
  }, 30_000);

  it('S11: 额度自动换号时 Agy 拒绝切到所选模型，返回模型未切换失败并回滚原账号', async () => {
    const h = createSwitchHarness('agy');
    await seedSession(h);

    h.setBehavior({ b: { mode: 'rejectSetModel' } });
    const res = await h.switchAccount('b', {
      force: true,
      quota: true,
      model: 'gemini-4-carbon',
      effort: 'low',
    });

    expect(res).toMatchObject({ ok: false, error: 'Agy 未能切换到所选模型' });
    expect(h.boundAccount()).toBe('a');
    expect(h.storeAccount()).toBe('a');
    expect(h.readTrace().some(t => t.event === 'set_model' && t.account === 'b' && t.model?.startsWith('gemini-4-carbon'))).toBe(true);
  }, 30_000);

  it('S12: Agy 换号并改模型时查模型挂起，按合计时限失败并干净回滚，原会话可续聊', async () => {
    const h = createSwitchHarness('agy', { timings: { requestTimeoutMs: 1_500 } });
    await seedSession(h);
    const nativeId = h.engines.get(SID)?.nativeId;

    h.setBehavior({ b: { mode: 'hangModels' } });
    const startedAt = Date.now();
    const res = await h.switchAccount('b', { force: true, quota: true, model: 'gemini-4-carbon', effort: 'low' });
    const elapsed = Date.now() - startedAt;

    expect(h.readTrace().some(t => t.event === 'models' && t.account === 'b')).toBe(true);
    expect({ res, inTime: elapsed < 6_000 }).toMatchObject({ res: { ok: false }, inTime: true });
    expect([h.boundAccount(), h.storeAccount(), h.engines.get(SID)?.nativeId]).toEqual(['a', 'a', nativeId]);
    expect(h.dual.local.store.get(SID)?.model).toBe(DEFAULT_CONFIG.agy.model);

    // 查询进程不归会话管，由适配器自己的 10 秒时限回收。
    const pid = h.readTrace().find(t => t.event === 'spawn' && t.account === 'b')!.pid!;
    const rolledBack = Date.now();
    await until(() => !isPidAlive(pid) && !h.gate.holders({ type: 'agy', machine: 'local', accountId: 'b' }).length,
      `查模型进程 pid=${pid} 或占用没有归还`, 15_000);
    console.log(`S12 换号失败用时 ${elapsed}ms，回滚后查询进程与占用归零 ${Date.now() - rolledBack}ms`);

    h.send('超时后续聊');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('超时后续聊')));
    await h.waitIdle();
    expect(h.readTrace().filter(t => t.event === 'load').at(-1)).toMatchObject({ account: 'a', sessionId: nativeId });
    expect(h.readTrace().some(t => t.event === 'user' && t.account === 'b')).toBe(false);
  }, 40_000);

  it('S13: Agy 查模型挂起时关闭服务，立即取消，不留绑定在目标账号，进程和占用归还', async () => {
    const h = createSwitchHarness('agy');
    await seedSession(h);
    const nativeId = h.engines.get(SID)?.nativeId;

    h.setBehavior({ b: { mode: 'hangModels' } });
    const switching = h.switchAccount('b', { force: true, quota: true, model: 'gemini-4-carbon', effort: 'low' });
    await until(() => h.readTrace().some(t => t.event === 'models' && t.account === 'b'), '没有开始查模型');
    const pid = h.readTrace().find(t => t.event === 'spawn' && t.account === 'b')!.pid!;

    const startedAt = Date.now();
    await h.manager.shutdown(5_000);
    // 真实服务此后立即 dispose 关库，换号必须已经退回。
    const settled = Date.now() - startedAt;
    const bound = [h.boundAccount(), h.storeAccount(), h.engines.get(SID)?.nativeId];
    await h.dispose();
    const res = await switching;
    const elapsed = Date.now() - startedAt;
    const alive = isPidAlive(pid);
    console.log(`S13 manager.shutdown ${settled}ms，合计 dual.dispose ${elapsed}ms，结束时查询进程${alive ? '仍在' : '已退出'}`);

    // index.ts 满 10 秒强制退出，两步合计必须留足余量。
    expect({ ok: res.ok, settled: settled < 3_000, inTime: elapsed < 5_000, alive, bound })
      .toEqual({ ok: false, settled: true, inTime: true, alive: false, bound: ['a', 'a', nativeId] });
    expect(h.gate.holders({ type: 'agy', machine: 'local', accountId: 'b' })).toHaveLength(0);
  }, 40_000);

  /** 会话记录、绑定、宿主配置，迟到的结果一项都不能动 */
  const saved = (h: ReturnType<typeof createSwitchHarness>) =>
    structuredClone({ row: h.dual.local.store.get(SID), bound: h.engines.get(SID), config: h.configs.get(SID) });
  const spawnsB = (h: ReturnType<typeof createSwitchHarness>) =>
    h.readTrace().filter(t => t.event === 'spawn' && t.account === 'b').length;
  const holdersB = (h: ReturnType<typeof createSwitchHarness>) => h.gate.holders({ type: 'agy', machine: 'local', accountId: 'b' }).length;

  it.each(['超时', '关闭'])('S14: Agy 查模型在%s之后才返回，不改配置、不写库、不再启动目标进程', async when => {
    const h = createSwitchHarness('agy', { timings: { requestTimeoutMs: when === '超时' ? 1_500 : 60_000 } });
    await seedSession(h);
    const nativeId = h.engines.get(SID)?.nativeId;

    h.setBehavior({ b: { mode: 'holdModels' } });
    const switching = h.switchAccount('b', { force: true, quota: true, model: 'gemini-4-carbon', effort: 'low' });
    await until(() => h.readTrace().some(t => t.event === 'models' && t.account === 'b'), '没有开始查模型');
    if (when === '关闭') await h.manager.shutdown(5_000);
    expect((await switching).ok).toBe(false);
    const before = saved(h);
    expect(before.row).toMatchObject({ account: { accountId: 'a' }, model: DEFAULT_CONFIG.agy.model });
    expect(before.bound).toMatchObject({ accountId: 'a', nativeId });

    h.releaseLoad();
    await until(() => h.readTrace().some(t => t.event === 'start' && t.account === 'b'), '查询没有迟到返回');
    const pid = h.readTrace().find(t => t.event === 'spawn' && t.account === 'b')!.pid!;
    await until(() => !isPidAlive(pid) && !holdersB(h), '查询进程或占用没有归还');
    await new Promise(r => setTimeout(r, 300));
    expect(saved(h)).toEqual(before);
    expect(spawnsB(h)).toBe(1);
    if (when === '关闭') return;

    h.send('迟到后续聊');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('迟到后续聊')));
    await h.waitIdle();
    expect(h.readTrace().filter(t => t.event === 'load').at(-1)).toMatchObject({ account: 'a', sessionId: nativeId });
    expect(saved(h).row?.model).toBe(DEFAULT_CONFIG.agy.model);
    expect(spawnsB(h)).toBe(1);
  }, 40_000);

  it.each(['超时', '关闭'])('S15: Agy 已在写入新模型时%s，写入稍后才继续，回滚后仍是原账号原模型且不再启动目标进程', async when => {
    const h = createSwitchHarness('agy', { timings: { requestTimeoutMs: when === '超时' ? 2_500 : 60_000 } });
    await seedSession(h);
    const nativeId = h.engines.get(SID)?.nativeId;

    // 第一次是会话外的查询，第二次在会话命令里，把它拖过时限。
    const query = LocalEngine.prototype.modelsIfAvailable;
    let calls = 0;
    let go!: () => void;
    const gate = new Promise<void>(r => { go = r; });
    vi.spyOn(LocalEngine.prototype, 'modelsIfAvailable').mockImplementation(async function (this: LocalEngine, ...a) {
      const list = await query.apply(this, a);
      if (++calls === 2) await gate;
      return list;
    });

    const switching = h.switchAccount('b', { force: true, quota: true, model: 'gemini-4-carbon', effort: 'low' });
    await until(() => calls === 2, '没有进入写入新模型');
    const stopping = when === '关闭' ? h.manager.shutdown(5_000) : undefined;
    await new Promise(r => setTimeout(r, when === '超时' ? 3_000 : 300));
    go();
    expect((await switching).ok).toBe(false);
    await stopping;
    await new Promise(r => setTimeout(r, 300));
    const { row, bound, config } = saved(h);
    expect(row).toMatchObject({ account: { accountId: 'a' }, ...DEFAULT_CONFIG.agy });
    expect(bound).toMatchObject({ accountId: 'a', nativeId });
    expect(config).toMatchObject(DEFAULT_CONFIG.agy);
    expect(h.readTrace().some(t => t.event === 'load' && t.account === 'b')).toBe(false);
    expect(spawnsB(h)).toBe(1);
    expect(holdersB(h)).toBe(0);
    if (when === '关闭') return;

    h.send('写入迟到后续聊');
    await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('写入迟到后续聊')));
    await h.waitIdle();
    expect(h.readTrace().filter(t => t.event === 'load').at(-1)).toMatchObject({ account: 'a', sessionId: nativeId });
    expect(h.dual.local.store.get(SID)?.model).toBe(DEFAULT_CONFIG.agy.model);
  }, 40_000);

  /** 与原来不同的模型和强度 */
  const OTHER = {
    codex: { model: 'gpt-5-mini', effort: 'medium' }, pi: { model: 'test/two', effort: 'medium' }, agy: { model: 'gemini-4-carbon', effort: 'low' },
  } satisfies Record<NativeEngine, SessionConfig>;

  it.each((['codex', 'pi', 'agy'] as const).flatMap(engine => [[engine, '已指定'], [engine, '未指定']] as const))(
    'S16: %s 原模型%s，换号同时改模型和强度，加载失败后全部退回，原账号可续聊', async (engine, kind) => {
      const initial = DEFAULT_CONFIG[engine];
      const h = createSwitchHarness(engine);
      await seedSession(h);
      const store = h.dual.local.store;
      if (kind === '未指定') store.save({ ...store.get(SID)!, model: '', effort: undefined });
      const pick = () => { const { row, bound, config } = saved(h); return { account: row?.account, native: row?.native, model: row?.model, effort: row?.effort, bound, config }; };
      const before = pick();
      expect(before).toMatchObject({ account: { accountId: 'a' }, bound: { accountId: 'a' }, config: initial });
      if (kind === '未指定') expect([before.model, before.effort]).toEqual(['', undefined]);

      h.setBehavior({ b: { mode: 'failLoad' } });
      const res = await h.switchAccount('b', { force: true, quota: engine === 'agy', ...OTHER[engine] });
      expect(res.ok).toBe(false);
      expect(h.readTrace().some(t => t.event === 'load' && t.account === 'b')).toBe(true);
      expect(pick()).toEqual(before);
      // 换号加载期间引擎回报的配置不推给界面（Agy 先写新配置再加载也一样）：session.config 与 settings 都从未出现新模型，最后为原配置
      expect(h.shownConfigs.some(c => c.model === OTHER[engine].model)).toBe(false);
      expect(h.shownSettings.some(c => c.model === OTHER[engine].model)).toBe(false);
      expect(h.shownConfigs.at(-1) ?? initial).toMatchObject(initial);

      h.send('退回后续聊');
      await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'a' && t.text?.includes('退回后续聊')));
      await h.waitIdle();
      expect(h.readTrace().filter(t => t.event === 'load').at(-1)).toMatchObject({ account: 'a' });
      expect(pick()).toMatchObject({ account: before.account, bound: before.bound, config: initial });
      expect(h.readTrace().some(t => t.event === 'user' && t.account === 'b')).toBe(false);
    }, 40_000);

  it.each([['codex', false], ['pi', false], ['agy', true], ['codex', true], ['pi', true], ['agy', false]] as const)(
    'S17: %s 额度路径=%s 换号同时改模型，加载目标会话期间发消息、随后加载失败：消息不丢，退回后在原账号原模型执行一次', async (engine, quota) => {
      const initial = DEFAULT_CONFIG[engine];
      const h = createSwitchHarness(engine);
      await seedSession(h);
      const all: Array<{ t: string; items?: Array<{ text?: string; held?: string }> }> = [];
      const spy = { send: (m: { t: string }) => { all.push(m); } };
      (h.manager['subs'].get(SID) as Set<unknown>).add(spy);
      h.setBehavior({ b: { mode: 'holdFailLoad' } });
      const switching = h.switchAccount('b', { force: true, quota, ...OTHER[engine] });
      await until(() => h.readTrace().some(t => t.event === 'load' && t.account === 'b'));
      // 加载期间界面不显示新模型（Agy 先写新配置再加载也一样）
      await new Promise(r => setTimeout(r, 150));
      expect(h.shownConfigs.some(c => c.model === OTHER[engine].model)).toBe(false);
      expect(h.shownSettings.some(c => c.model === OTHER[engine].model)).toBe(false);
      const config = { ...h.configs.get(SID)!, ...(h.shownConfigs.at(-1) ?? {}) };
      h.manager['sendInternal'](SID, h.cwd, '窗口期消息', config, { msgId: crypto.randomUUID(), mode: 'later', isNew: false });
      await new Promise(r => setTimeout(r, 150));
      expect(h.readTrace().filter(t => t.event === 'user' && t.text?.includes('窗口期消息'))).toHaveLength(0);

      const cancelDrain = vi.spyOn(h.manager.coordinator, 'cancelSessionDrain');
      h.releaseLoad();
      const res = await switching;
      if (engine !== 'agy' || quota) expect(res.ok).toBe(false);
      if (quota) {
        // 即使换号暂扣仍能挡住投递，回滚解除排空时也不能授权放行。
        expect(cancelDrain.mock.calls).toEqual([[SID, { release: false }]]);
        // 额度路径换号失败后不自动续跑（与 main 相同，performAccountSwitch 只在非额度路径 resumeSession）：消息暂存，下一次发送时一起执行
        await new Promise(r => setTimeout(r, 300));
        expect(h.readTrace().filter(t => t.event === 'user' && t.text?.includes('窗口期消息'))).toHaveLength(0);
        expect(all.filter(m => m.t === 'queue').at(-1)?.items?.map(i => i.text)).toEqual(['窗口期消息']);
        h.send('退回后续聊');
      }
      await until(() => h.readTrace().some(t => t.event === 'user' && t.text?.includes('窗口期消息')), '窗口期消息未执行', 8000);
      await h.waitIdle();
      const users = h.readTrace().filter(t => t.event === 'user' && t.text?.includes('窗口期消息'));
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({ account: 'a' });
      // 执行窗口期消息的原账号进程，在这条消息之前最后设置的模型不能是新模型
      const trace = h.readTrace();
      const at = trace.findIndex(t => t.event === 'user' && t.text?.includes('窗口期消息'));
      expect(at).toBeGreaterThan(0);
      const lastSet = trace.slice(0, at).filter(t => t.event === 'set_model' && t.account === 'a').at(-1);
      if (lastSet) expect(lastSet.model?.startsWith(OTHER[engine].model)).toBe(false);
      expect(h.dual.local.store.get(SID)?.model).toBe(initial.model);
      expect(h.configs.get(SID)).toMatchObject(initial);
      expect(h.shownConfigs.at(-1) ?? initial).toMatchObject(initial);
    }, 40_000);

  it.each([['codex', false], ['pi', false], ['agy', true], ['agy', false]] as const)(
    'S18: %s 额度路径=%s 换号同时改模型成功：宿主配置和界面都是新模型，session.config 只广播一次', async (engine, quota) => {
      const h = createSwitchHarness(engine);
      await seedSession(h);
      const configsBefore = h.shownConfigs.length;
      const res = await h.switchAccount('b', { force: true, quota, ...OTHER[engine] });
      expect(res).toMatchObject({ ok: true });
      await new Promise(r => setTimeout(r, 300));
      const during = h.shownConfigs.slice(configsBefore);
      expect(during).toHaveLength(1);
      expect(during[0]).toMatchObject(OTHER[engine]);
      expect(h.configs.get(SID)).toMatchObject(OTHER[engine]);
      expect(h.storeAccount()).toBe('b');
      if (!quota) {
        h.send('换号后续聊');
        await until(() => h.readTrace().some(t => t.event === 'user' && t.account === 'b' && t.text?.includes('换号后续聊')));
        await h.waitIdle();
      }
      expect(h.shownConfigs.slice(configsBefore).filter(c => c.model === OTHER[engine].model)).toHaveLength(1);
      expect(h.shownConfigs.at(-1)).toMatchObject(OTHER[engine]);
    }, 40_000);

  it.each(['codex', 'pi', 'agy'] as const)(
    'S19: %s 换号加载途中按当时的宿主配置快照重启：宿主配置是原值，重启后原账号按原模型续聊', async engine => {
      const initial = DEFAULT_CONFIG[engine];
      const h = createSwitchHarness(engine);
      await seedSession(h);
      h.setBehavior({ b: { mode: 'holdFailLoad' } });
      const switching = h.switchAccount('b', { force: true, quota: engine === 'agy', ...OTHER[engine] });
      await until(() => h.readTrace().some(t => t.event === 'load' && t.account === 'b'));
      await new Promise(r => setTimeout(r, 150));
      // 此刻被强杀时落盘的宿主配置
      const snapshot = structuredClone(h.configs.get(SID)!);
      expect(snapshot).toMatchObject(initial);
      h.releaseLoad();
      expect((await switching).ok).toBe(false);
      // 用快照重启：宿主配置按快照恢复，停掉进程后重新加载
      h.configs.set(SID, snapshot);
      await h.manager.coordinator.drainSession(SID, { reason: 'restart', force: true });
      await h.manager['awaitRunnerExit'](SID);
      h.manager.coordinator.cancelSessionDrain(SID, { release: true });
      h.send('快照重启后续聊');
      await until(() => h.readTrace().some(t => t.event === 'user' && t.text?.includes('快照重启后续聊')));
      await h.waitIdle();
      const trace = h.readTrace();
      const at = trace.findIndex(t => t.event === 'user' && t.text?.includes('快照重启后续聊'));
      expect(trace[at]).toMatchObject({ account: 'a' });
      const lastSet = trace.slice(0, at).filter(t => t.event === 'set_model' && t.account === 'a').at(-1);
      if (lastSet) expect(lastSet.model?.startsWith(OTHER[engine].model)).toBe(false);
      expect(h.configs.get(SID)).toMatchObject(initial);
      expect(h.shownConfigs.some(c => c.model === OTHER[engine].model)).toBe(false);
    }, 40_000);

  /** 加载期间用户自己改的配置，与原值、换号带的值都不同 */
  const PICKED = {
    codex: { model: 'gpt-5-max', effort: 'medium' }, pi: { model: 'test/three', effort: 'high' }, agy: { model: 'gemini-4-neon', effort: 'low' },
  } satisfies Record<NativeEngine, SessionConfig>;

  /** 加载目标会话途中，按界面的真实入口改模型 */
  async function pickDuringLoad(h: ReturnType<typeof createSwitchHarness>, mode: 'holdLoad' | 'holdFailLoad', extra: Parameters<typeof h.switchAccount>[1]) {
    h.setBehavior({ b: { mode } });
    const switching = h.switchAccount('b', { force: true, ...extra });
    await until(() => h.readTrace().some(t => t.event === 'load' && t.account === 'b'));
    await new Promise(r => setTimeout(r, 150));
    const at = h.shownConfigs.length;
    const picked = { ...h.configs.get(SID)!, ...PICKED[h.engine] };
    h.manager.handle([...h.manager['clients']][0] as never, { t: 'config', sessionId: SID, config: picked } as never);
    expect(h.errors).toEqual([]);
    expect(h.configs.get(SID)).toMatchObject(PICKED[h.engine]);
    await new Promise(r => setTimeout(r, 150));
    h.releaseLoad();
    const res = await switching;
    await new Promise(r => setTimeout(r, 500));
    return { res, shown: () => h.shownConfigs.slice(at) };
  }
  const settled = (h: ReturnType<typeof createSwitchHarness>, shown: SessionConfig[]) => {
    const row = h.dual.local.store.get(SID);
    return { config: h.configs.get(SID), shown, row: { model: row?.model, effort: row?.effort, account: row?.account.accountId }, live: h.manager['runners'].get(SID)?.config };
  };

  it.each((['codex', 'pi', 'agy'] as const).flatMap(engine => [[engine, true], [engine, false]] as const))(
    'S20: %s 换号带模型=%s，加载期间用户改了模型和强度，换号成功后最终取值与 main 一致', async (engine, withModel) => {
      const h = createSwitchHarness(engine);
      await seedSession(h);
      const { res, shown } = await pickDuringLoad(h, 'holdLoad', withModel ? OTHER[engine] : {});
      const first = settled(h, shown());
      h.send('换号后续聊');
      await until(() => h.readTrace().some(t => t.event === 'user' && t.text?.includes('换号后续聊')));
      await h.waitIdle();
      console.log(`S20 ${engine} 带模型=${withModel}`, JSON.stringify({ res, first, after: settled(h, shown()) }));
      expect(res).toMatchObject({ ok: true });
      // main：applyConfig 用换号带的模型和强度；没带模型时用换号前的模型，强度取用户刚改的
      const want = withModel ? OTHER[engine] : { model: DEFAULT_CONFIG[engine].model, effort: PICKED[engine].effort };
      expect(first.config).toMatchObject(want);
      expect(first.shown.at(-1) ?? first.config).toMatchObject(want);
      expect(settled(h, shown())).toMatchObject({ config: want, row: { model: want.model, account: 'b' } });
    }, 40_000);

  it.each([['codex', false], ['pi', false], ['agy', true], ['agy', false]] as const)(
    'S21: %s 额度路径=%s 加载期间用户改了模型和强度，加载失败退回后仍是用户改的值', async (engine, quota) => {
      const h = createSwitchHarness(engine);
      await seedSession(h);
      const { res, shown } = await pickDuringLoad(h, 'holdFailLoad', { quota, ...OTHER[engine] });
      const first = settled(h, shown());
      h.send('退回后续聊');
      await until(() => h.readTrace().some(t => t.event === 'user' && t.text?.includes('退回后续聊')));
      await h.waitIdle();
      console.log(`S21 ${engine} 额度=${quota}`, JSON.stringify({ res, first, after: settled(h, shown()) }));
      // Agy 手动路径加载失败后走交接兜底，仍留在原账号续聊，整体返回成功
      if (engine !== 'agy' || quota) expect(res.ok).toBe(false);
      expect(first.config).toMatchObject(PICKED[engine]);
      expect(first.shown.at(-1) ?? PICKED[engine]).toMatchObject(PICKED[engine]);
      expect(settled(h, shown())).toMatchObject({ config: PICKED[engine], row: { model: PICKED[engine].model, effort: PICKED[engine].effort, account: 'a' } });
      expect(h.errors).toEqual([]);
      // 真正下发：原账号的命令行执行这条消息时，用的就是用户改的模型和强度
      const got = h.readTrace().find(t => t.event === 'user' && t.text?.includes('退回后续聊'))!;
      expect(got).toMatchObject(engine === 'agy' ? { account: 'a', model: 'gemini-4-neon-low' } : { account: 'a', ...PICKED[engine] });
      if (engine === 'agy') expect(h.readTrace().filter(t => t.event === 'set_model' && t.account === 'a').at(-1)?.model).toBe('gemini-4-neon-low');
    }, 40_000);

  it.each([['codex', false], ['pi', false], ['agy', true], ['agy', false]] as const)(
    'S23: %s 额度路径=%s 用户选了只有目标账号支持的模型，退回后保留原值并提示一次', async (engine, quota) => {
      const h = createSwitchHarness(engine);
      await seedSession(h);
      const initial = { ...h.configs.get(SID)! };
      const list = (...models: string[]) => models.map(id => ({ id, displayName: id, efforts: ['low', 'medium', 'high'] })) as never;
      h.manager['modelLists'].set(engine + ':a', list(initial.model, OTHER[engine].model));
      h.manager['modelLists'].set(engine + ':b', list(initial.model, OTHER[engine].model, PICKED[engine].model));
      const { res, shown } = await pickDuringLoad(h, 'holdFailLoad', { quota, ...OTHER[engine] });
      if (engine !== 'agy' || quota) expect(res).toMatchObject({ ok: false, code: 409 });
      expect(h.errors).toEqual(['模型不可用']);
      expect(h.configs.get(SID)).toMatchObject(initial);
      expect(shown().at(-1)).toMatchObject(initial);
      h.send('退回后续聊');
      await until(() => h.readTrace().some(t => t.event === 'user' && t.text?.includes('退回后续聊')));
      await h.waitIdle();
      expect(h.errors).toEqual(['模型不可用']);
      expect(settled(h, shown())).toMatchObject({ config: initial, row: { model: initial.model, account: 'a' } });
      expect(h.readTrace().find(t => t.event === 'user' && t.text?.includes('退回后续聊'))?.account).toBe('a');
      expect(h.readTrace().some(t => t.account === 'a' && t.model?.startsWith(PICKED[engine].model))).toBe(false);
    }, 40_000);
});
