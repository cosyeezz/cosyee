// 换号加载默认 180s 时限（Codex、Pi、Agy）与 Agy migrateLegacy 中途失败验证：真 Manager、真宿主、真适配器、假 CLI。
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
import { RuntimeGate } from '../runtime/index.js';
import { DualApplication } from './application.js';
import type { LocalDualOptions } from './assemble.js';

type NativeEngine = 'codex' | 'pi' | 'agy';

interface AccountBehavior {
  mode?:
    | 'normal'
    | 'twoStepHold'
    | 'migrateSummaryHang'
    | 'migrateSummaryExit'
    | 'migrateReconnectHang'
    | 'migrateReconnectFail';
  holdReplay?: boolean;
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
  agent?: string;
  mode?: string;
}

const SID = '44444444-4444-4444-8444-444444444444';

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
const waitGate = (suffix, fn) => {
  const file = traceFile + suffix;
  if (fs.existsSync(file)) return fn();
  const iv = setInterval(() => {
    if (!fs.existsSync(file)) return;
    clearInterval(iv);
    fn();
  }, 15);
  iv.unref();
};

trace({ event: 'spawn', mode: readBehavior().mode || 'normal' });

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

require('readline').createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', line => {
  if (!line.trim()) return;
  const m = JSON.parse(line), p = m.params || {}, id = p.threadId;
  const reply = result => write({ id: m.id, result });
  const fail = (message, code = -32600) => write({ id: m.id, error: { code, message } });
  const notify = (method, params) => write({ method, params: { threadId: id, ...params } });
  const b = readBehavior();
  switch (m.method) {
    case 'initialized': return;
    case 'initialize': {
      if (b.mode === 'twoStepHold') {
        trace({ event: 'step1_waiting' });
        waitGate('.release-step1', () => {
          reply({ userAgent: 'codex/0.177.1' });
          trace({ event: 'step1_done' });
        });
        return;
      }
      return reply({ userAgent: 'codex/0.177.1' });
    }
    case 'config/read': return reply({ config: { mcp_servers: {} } });
    case 'account/read': return reply({ account: { type: 'apiKey' } });
    case 'model/list': return reply({ data: [{ model: 'gpt-5', id: 'gpt-5', isDefault: true, inputModalities: ['text'],
      supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'low' }] });
    case 'thread/start': {
      const next = crypto.randomUUID();
      saveTurns(next, []);
      trace({ event: 'start', resume: false, sessionId: next });
      return reply({ thread: { id: next }, model: p.model || 'gpt-5' });
    }
    case 'thread/resume': {
      trace({ event: 'load', resume: true, sessionId: id, mode: b.mode || 'normal' });
      if (!findRollout(id)) return fail('thread not found');
      const finish = () => reply({ thread: { id, turns: loadTurns(id) || [] }, model: p.model || 'gpt-5' });
      if (b.mode === 'twoStepHold') {
        trace({ event: 'step2_waiting', sessionId: id });
        waitGate('.release-step2', () => {
          finish();
          trace({ event: 'step2_done', sessionId: id });
        });
        return;
      }
      return finish();
    }
    case 'thread/turns/list': return reply({ data: (loadTurns(id) || []).map(t => ({ ...t, itemsView: 'full' })), nextCursor: null });
    case 'turn/start': {
      const turn = crypto.randomUUID();
      const text = (p.input || []).map(x => x.text || '').join('');
      const items = [
        { id: p.clientUserMessageId || crypto.randomUUID(), type: 'userMessage', clientId: p.clientUserMessageId, content: p.input },
        { id: crypto.randomUUID(), type: 'agentMessage', text: '回复:' + text },
      ];
      trace({ event: 'user', sessionId: id, text });
      saveTurns(id, [...(loadTurns(id) || []), { id: turn, status: 'completed', items }]);
      reply({ turn: { id: turn } });
      notify('turn/started', { turn: { id: turn } });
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
const waitGate = (suffix, fn) => {
  const file = traceFile + suffix;
  if (fs.existsSync(file)) return fn();
  const iv = setInterval(() => {
    if (!fs.existsSync(file)) return;
    clearInterval(iv);
    fn();
  }, 15);
  iv.unref();
};

trace({ event: 'spawn', mode: readBehavior().mode || 'normal' });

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

const rl = createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', line => {
  void (async () => {
    await ready;
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const reply = (data = {}) => send({ type: 'response', id: msg.id, command: msg.type, success: true, data });
    const b = readBehavior();
    if (msg.type === 'get_state') {
      const resume = fs.existsSync(sessionFile);
      trace({ event: 'load', resume, sessionId: path.basename(sessionFile), mode: b.mode || 'normal' });
      const finish = () => { save(); reply({ sessionFile, model, thinkingLevel }); };
      if (b.mode === 'twoStepHold') {
        trace({ event: 'step1_waiting' });
        waitGate('.release-step1', () => {
          finish();
          trace({ event: 'step1_done' });
        });
        return;
      }
      return finish();
    }
    if (msg.type === 'get_available_models') {
      if (b.mode === 'twoStepHold') {
        trace({ event: 'step2_waiting' });
        waitGate('.release-step2', () => {
          reply({ models: [model] });
          trace({ event: 'step2_done' });
        });
        return;
      }
      return reply({ models: [model] });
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
    if (msg.type === 'prompt' || msg.type === 'steer') {
      const text = String(msg.message || '');
      trace({ event: 'user', sessionId: path.basename(sessionFile), text });
      reply({ disposition: 'accepted' });
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      messages.push({ role: 'assistant', content: [{ type: 'text', text: '回复:' + text }] });
      save();
      send({ type: 'message_start', message: { role: 'assistant', content: [] } });
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '回复:' + text } });
      send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '回复:' + text }], stopReason: 'stop', usage: { input: 5, output: 3 } } });
      send({ type: 'turn_end' });
      send({ type: 'agent_end' });
      send({ type: 'agent_settled', aborted: false });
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
const agentName = arg('--agent') || '';
const isSummaryAgent = agentName.includes('summary');
const home = path.join(geminiDir, appDataDir);
const account = path.basename(home);
const traceFile = process.env.SWITCHLOAD_TRACE;
const behaviorFile = process.env.SWITCHLOAD_BEHAVIOR;
const readBehavior = () => {
  try { return (JSON.parse(fs.readFileSync(behaviorFile, 'utf8'))[account]) || {}; } catch { return {}; }
};
const trace = entry => fs.appendFileSync(traceFile, JSON.stringify({ engine: 'agy', account, pid: process.pid, agent: agentName, ...entry }) + '\n');
const send = obj => console.log(JSON.stringify({ jsonrpc: '2.0', ...obj }));
const waitGate = (suffix, fn) => {
  const file = traceFile + suffix;
  if (fs.existsSync(file)) return fn();
  const iv = setInterval(() => {
    if (!fs.existsSync(file)) return;
    clearInterval(iv);
    fn();
  }, 15);
  iv.unref();
};

trace({ event: 'spawn', mode: readBehavior().mode || 'normal' });

let sessionId = '';
let currentModelId = 'gemini-4-hydrogen-low';
const availableModels = [
  { modelId: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen' },
  { modelId: 'gemini-4-carbon-low', name: 'Gemini Carbon' },
];
const update = (sessionUpdate, extra) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...extra } } });
const convFile = sid => path.join(home, 'conversations', sid + '.db');

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { method, id, params } = JSON.parse(line);
  const b = readBehavior();
  if (method === 'initialize') {
    if (b.mode === 'twoStepHold') {
      trace({ event: 'step1_waiting' });
      waitGate('.release-step1', () => {
        send({ id, result: { agentInfo: { version: '1.5.30' } } });
        trace({ event: 'step1_done' });
      });
    } else {
      send({ id, result: { agentInfo: { version: '1.5.30' } } });
    }
  } else if (method === 'session/new') {
    if (!isSummaryAgent && (b.mode === 'migrateReconnectHang' || b.mode === 'migrateReconnectFail')) {
      trace({ event: 'reconnect_new', mode: b.mode });
      if (b.mode === 'migrateReconnectHang') continue;
      send({ id, error: { code: -32000, message: 'simulated reconnect session/new failure' } });
      continue;
    }
    sessionId = crypto.randomUUID();
    fs.mkdirSync(path.dirname(convFile(sessionId)), { recursive: true });
    fs.writeFileSync(convFile(sessionId), 'agy-conv-' + sessionId);
    trace({ event: 'start', resume: false, sessionId });
    send({ id, result: { sessionId, models: { currentModelId, availableModels }, modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] } } });
  } else if (method === 'session/load') {
    sessionId = params.sessionId;
    trace({ event: 'load', resume: true, sessionId, mode: b.mode || 'normal' });
    if (!fs.existsSync(convFile(sessionId))) {
      send({ id, error: { code: -32000, message: 'conversation not found' } });
      continue;
    }
    const finishLoad = () => {
      // 回放历史片段，保证 replayOldSession 拿到非空 transcript
      update('user_message_chunk', { content: { type: 'text', text: '旧会话用户消息' } });
      update('agent_message_chunk', { content: { type: 'text', text: '旧会话助手回复' } });
      send({ id, result: { models: { currentModelId, availableModels }, modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] } } });
    };
    if (b.mode === 'twoStepHold') {
      trace({ event: 'step2_waiting', sessionId });
      waitGate('.release-step2', () => {
        finishLoad();
        trace({ event: 'step2_done', sessionId });
      });
      continue;
    }
    if (b.holdReplay) {
      trace({ event: 'replay_waiting', sessionId });
      waitGate('.release-replay', () => {
        finishLoad();
        trace({ event: 'replay_done', sessionId });
      });
      continue;
    }
    finishLoad();
  } else if (method === 'session/set_model') {
    currentModelId = params.modelId;
    send({ id, result: {} });
  } else if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close' || method === 'session/cancel') {
    send({ id, result: {} });
  } else if (method === 'session/prompt') {
    const text = (params.prompt || []).map(x => x.text || '').join('');
    const isCompact = isSummaryAgent || Boolean(params?._meta?.messageIds?.includes('cosyee-compact'));
    if (isCompact) {
      trace({ event: 'summary_prompt', sessionId, mode: b.mode || 'normal' });
      if (b.mode === 'migrateSummaryHang') continue;
      if (b.mode === 'migrateSummaryExit') {
        process.stderr.write('simulated summary agent crash\n');
        process.exit(1);
      }
      update('agent_message_chunk', { content: { type: 'text', text: '迁移摘要：保留旧会话上下文。' } });
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 8 } } });
    } else {
      trace({ event: 'user', sessionId, text });
      update('agent_message_chunk', { content: { type: 'text', text: '回复:' + text } });
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4 } } });
    }
  } else {
    send({ id, result: {} });
  }
}
`;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realUntil = async (check: () => unknown, message = '条件未满足', timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise<void>(r => realSetTimeout(r, 15));
  }
  throw new Error(message);
};

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function createHarness(engine: NativeEngine, opts: { timings?: Partial<RunnerTimings> } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-switchmigrate-')));
  const cwd = path.join(root, 'work');
  const home = path.join(root, 'cosyee-home');
  const traceFile = path.join(root, 'trace.jsonl');
  const behaviorFile = path.join(root, 'behavior.json');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(behaviorFile, JSON.stringify({}));
  vi.stubEnv('COSYEE_HOME', home);
  // 先在空的 cosyee-home 初始化 StateStore，再建账号子目录，避免触发新装遗留检查
  const state = new StateStore(path.join(home, 'state.json'));

  const win = process.platform === 'win32';
  const accountDir = (eng: NativeEngine, id: string) => path.join(home, `${eng}-accounts`, id);
  for (const id of ['a', 'b']) fs.mkdirSync(accountDir(engine, id), { recursive: true });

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
  const switchEvents: Array<{ state: string; from: string; to: string; error?: string }> = [];
  manager['subs'].set(SID, new Set([{
    send: (m: { t: string; state?: string; from?: string; to?: string; error?: string; message?: string }) => {
      if (m.t === 'error' && m.message) errors.push(m.message);
      if (m.t === 'account-switch') {
        switchEvents.push({ state: m.state!, from: m.from!, to: m.to!, error: m.error });
      }
    },
  }]) as never);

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

  const waitIdle = () => realUntil(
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

  const switchAccount = (target: string, extra: { force?: boolean; quota?: boolean } = {}) => {
    const model = DEFAULT_CONFIG[engine].model;
    const effort = DEFAULT_CONFIG[engine].effort;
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
    return manager.switchSessionAccount(SID, target, { force: extra.force ?? true });
  };

  return {
    engine, root, cwd, home, traceFile, manager, dual, engines, configs, gate, switchEvents, errors,
    setBehavior,
    readTrace,
    send,
    waitIdle,
    switchAccount,
    releaseGate: (suffix: string) => fs.writeFileSync(traceFile + suffix, ''),
    storeAccount: () => dual.local.store.get(SID)?.account.accountId,
    boundAccount: () => engines.get(SID)?.accountId,
    dispose,
  };
}

async function seedSession(h: ReturnType<typeof createHarness>) {
  h.send('你好', true);
  await realUntil(
    () => h.readTrace().some(t => t.event === 'user' && t.text?.includes('你好')),
    `未收到首条消息 trace=${JSON.stringify(h.readTrace())} errors=${JSON.stringify(h.errors)}`,
  );
  await h.waitIdle();
  expect(h.engines.get(SID)?.nativeId).toBeTruthy();
}

const TWO_STEP_DELAYS: Record<NativeEngine, { step1Ms: number; step2Ms: number }> = {
  // Codex: initialize 20s (< 30s) + thread/resume 55s (< 180s) = 75s (> 旧 60s, < 新 180s)
  codex: { step1Ms: 20_000, step2Ms: 55_000 },
  // Pi: get_state 20s (< 30s) + get_available_models 20s (< 30s) = 40s (> 旧 30s, < 新 180s)
  pi: { step1Ms: 20_000, step2Ms: 20_000 },
  // Agy: initialize 5s (< 10s) + session/load 40s (< 180s) = 45s (> 旧 30s, < 新 180s)
  agy: { step1Ms: 5_000, step2Ms: 40_000 },
};

describe.each<NativeEngine>(['codex', 'pi', 'agy'])('换号加载默认 180 秒总时限 - %s', engine => {
  it('B1: 不注入 requestTimeoutMs，单步未超时且合计超旧上限（60s/30s）未达 180s 时换号成功', async () => {
    // 不传 timings，确保走 mainEngine.ts 默认常数 180_000
    const h = createHarness(engine);
    await seedSession(h);

    const { step1Ms, step2Ms } = TWO_STEP_DELAYS[engine];
    h.setBehavior({ b: { mode: 'twoStepHold' } });

    const origCreate = h.manager['createEngine'].bind(h.manager);
    vi.spyOn(h.manager as never, 'createEngine' as never).mockImplementation(((...args: unknown[]) => {
      // 在原账号退出、目标引擎刚创建且 loadSession 尚未登记 setTimeout 前切入假时钟
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      return (origCreate as (...a: unknown[]) => unknown)(...args);
    }) as never);

    let switchSettled = false;
    const switchPromise = h.switchAccount('b', { force: true, quota: engine === 'agy' }).finally(() => {
      switchSettled = true;
    });
    try {
      await realUntil(
        () => h.readTrace().some(t => t.account === 'b' && t.event === 'step1_waiting'),
        `${engine} 未进入 step1_waiting`,
      );
      await vi.advanceTimersByTimeAsync(step1Ms);
      h.releaseGate('.release-step1');

      await realUntil(
        () => h.readTrace().some(t => t.account === 'b' && t.event === 'step2_waiting') || switchSettled,
        `${engine} 未进入 step2_waiting`,
      );
      if (!switchSettled) {
        await vi.advanceTimersByTimeAsync(step2Ms);
        h.releaseGate('.release-step2');
      }
      // 在还原真时钟前让换号或超时回滚期间已挂起的假定时器自然走完，避免被 useRealTimers 清掉导致 Promise 永不落定
      const settleDeadline = Date.now() + 10_000;
      while (!switchSettled && Date.now() < settleDeadline) {
        await new Promise<void>(r => realSetTimeout(r, 20));
        if (!switchSettled) await vi.advanceTimersByTimeAsync(100);
      }
    } finally {
      vi.useRealTimers();
    }

    const res = await switchPromise;
    expect(res.ok).toBe(true);
    expect(h.boundAccount()).toBe('b');
    expect(h.storeAccount()).toBe('b');
    expect(h.switchEvents.some(e => e.state === 'done' && e.from === 'a' && e.to === 'b')).toBe(true);

    // 换号后可在目标账号继续聊
    h.send('默认 180s 时限换号后继续聊');
    await realUntil(() => h.readTrace().some(t => t.account === 'b' && t.event === 'user' && t.text?.includes('默认 180s 时限换号后继续聊')));
    await h.waitIdle();
  }, 30_000);
});

describe('Agy 旧会话迁移（migrateLegacy）中途失败', () => {
  async function seedLegacyAgy(h: ReturnType<typeof createHarness>) {
    await seedSession(h);
    const origId = h.engines.get(SID)!.nativeId!;
    const row = h.dual.local.store.get(SID)!;
    // 写入与当前不同的 agent 名，确保目标账号启动时真正进入 migrateLegacy
    h.dual.local.store.save({
      ...row,
      native: { kind: 'session', id: origId, extra: { agent: 'legacy-different-agent' } },
    });
    return origId;
  }

  async function runMigrateFailureCase(
    mode: 'migrateSummaryHang' | 'migrateSummaryExit' | 'migrateReconnectHang' | 'migrateReconnectFail',
    expectReconnectEvent: boolean,
  ) {
    const hanging = mode.endsWith('Hang');
    const h = createHarness('agy', hanging ? { timings: { requestTimeoutMs: 4000 } } : {});
    const origId = await seedLegacyAgy(h);
    if (hanging) {
      const create = h.manager['createEngine'].bind(h.manager);
      vi.spyOn(h.manager as never, 'createEngine' as never).mockImplementationOnce(((...params: unknown[]) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        return (create as (...a: unknown[]) => unknown)(...params);
      }) as never);
    }

    // holdReplay 让我们在 migrateLegacy 进行期间写入一条暂存用户消息
    h.setBehavior({ b: { mode, holdReplay: true } });

    const switchPromise = h.switchAccount('b', { force: true, quota: true });

    try {
      await realUntil(() => h.readTrace().some(t => t.account === 'b' && t.event === 'replay_waiting' && t.sessionId === origId),
        'b 未进入 migrateLegacy replayOldSession');
      h.send('迁移期间暂存消息');
      h.releaseGate('.release-replay');
      if (hanging) {
        const stage = expectReconnectEvent ? 'reconnect_new' : 'summary_prompt';
        await realUntil(() => h.readTrace().some(t => t.account === 'b' && t.event === stage), `未进入 ${stage}`);
        vi.advanceTimersByTime(4000);
      }
    } finally {
      if (hanging) vi.useRealTimers();
    }

    const res = await switchPromise;

    // 1. 换号返回失败
    expect(res.ok).toBe(false);
    expect(h.switchEvents.some(e => e.state === 'failed' && e.from === 'a' && e.to === 'b')).toBe(true);

    // 确认确实走进了 migrateLegacy（回放 + 摘要，C3/C4 还走到清空原生号后重连）
    const traceAfterFail = h.readTrace();
    expect(traceAfterFail.some(t => t.account === 'b' && t.event === 'load' && t.sessionId === origId)).toBe(true);
    expect(traceAfterFail.some(t => t.account === 'b' && t.event === 'summary_prompt')).toBe(true);
    if (expectReconnectEvent) {
      expect(traceAfterFail.some(t => t.account === 'b' && t.event === 'reconnect_new')).toBe(true);
    }

    // 2. 绑定和会话记录回到原账号，且仍指向原原生会话号（无 pendingSummary 污染）
    expect(h.boundAccount()).toBe('a');
    expect(h.engines.get(SID)?.nativeId).toBe(origId);
    const storeRow = h.dual.local.store.get(SID);
    expect(storeRow?.account.accountId).toBe('a');
    expect(storeRow?.native?.id).toBe(origId);
    expect(storeRow?.native?.extra?.pendingSummary).toBeUndefined();

    // 3. 暂存消息未在迁移期间发给目标进程 b
    expect(traceAfterFail.some(t => t.account === 'b' && t.event === 'user')).toBe(false);

    // 4. 目标进程全部退出，且账号 b 的 RuntimeGate 占用已释放
    const bPids = [...new Set(traceAfterFail.filter(t => t.account === 'b' && t.pid).map(t => t.pid!))];
    expect(bPids.length).toBeGreaterThan(0);
    await realUntil(
      () => bPids.every(pid => !isPidAlive(pid)),
      `目标账号 b 子进程未全部退出 pids=${JSON.stringify(bPids)}`,
    );
    expect(h.gate.holders({ type: 'agy', machine: 'local', accountId: 'b' })).toHaveLength(0);

    // 5. 之后在原账号发消息，假 CLI 收到的是对原会话号的 session/load，而不是直接新建会话
    const beforeResumeIdx = h.readTrace().length;
    h.send('回滚后原账号续聊');
    await realUntil(
      () => h.readTrace().slice(beforeResumeIdx).some(t => t.account === 'a' && t.event === 'user' && t.text?.includes('回滚后原账号续聊')),
      `原账号未能续聊 trace=${JSON.stringify(h.readTrace().slice(beforeResumeIdx))}`,
    );
    await h.waitIdle();
    const afterResume = h.readTrace().slice(beforeResumeIdx).filter(t => t.account === 'a');
    const firstSessionOp = afterResume.find(t => t.event === 'load' || t.event === 'start');
    expect(firstSessionOp?.event).toBe('load');
    expect(firstSessionOp?.sessionId).toBe(origId);
  }

  it('C1: 生成摘要过程中超时（注入小时限），回滚到原账号并保留原原生会话号', async () => {
    await runMigrateFailureCase('migrateSummaryHang', false);
  }, 30_000);

  it('C2: 生成摘要过程中目标进程失败退出，回滚到原账号并保留原原生会话号', async () => {
    await runMigrateFailureCase('migrateSummaryExit', false);
  }, 30_000);

  it('C3: 原生号已清空、重新连接时超时，回滚到原账号并保留原原生会话号', async () => {
    await runMigrateFailureCase('migrateReconnectHang', true);
  }, 30_000);

  it('C4: 原生号已清空、重新连接时失败，回滚到原账号并保留原原生会话号', async () => {
    await runMigrateFailureCase('migrateReconnectFail', true);
  }, 30_000);

  it('C4-manual: 手动换号重连失败后不交接，用户续聊仍加载原账号原生会话号', async () => {
    const h = createHarness('agy');
    const origId = await seedLegacyAgy(h);

    h.setBehavior({ b: { mode: 'migrateReconnectFail' } });
    const beforeSwitchIdx = h.readTrace().length;
    const res = await h.switchAccount('b', { force: true, quota: false });

    expect(res.ok).toBe(false);
    expect(h.switchEvents.some(e => e.state === 'failed' && e.from === 'a' && e.to === 'b')).toBe(true);
    expect(h.manager.handoffs.active.size).toBe(0);
    expect(h.boundAccount()).toBe('a');
    expect(h.dual.local.store.get(SID)?.native?.id).toBe(origId);
    expect(h.readTrace().slice(beforeSwitchIdx).some(t => t.account === 'a' && t.event === 'user')).toBe(false);
    h.send('手动换号失败后续聊');
    await realUntil(
      () => h.readTrace().slice(beforeSwitchIdx).some(t => t.account === 'a' && (t.event === 'load' || t.event === 'start')),
      `原账号未续接 trace=${JSON.stringify(h.readTrace().slice(beforeSwitchIdx))}`,
    );
    await h.waitIdle();
    const duringSwitch = h.readTrace().slice(beforeSwitchIdx);
    expect(duringSwitch.some(t => t.account === 'b' && t.event === 'reconnect_new')).toBe(true);

    // 只有用户续聊才重新加载原生记录。
    const aEvents = duringSwitch.filter(t => t.account === 'a');
    const firstAOp = aEvents.find(t => t.event === 'load' || t.event === 'start');
    expect(firstAOp?.event).toBe('load');
    expect(firstAOp?.sessionId).toBe(origId);
    expect(aEvents.some(t => t.event === 'user' && t.text?.includes('手动换号失败后续聊'))).toBe(true);
    const holders = () => h.gate.holders({ type: 'agy', machine: 'local', accountId: 'b' });
    expect(holders().some(row => row.sessionId === SID)).toBe(false);
    expect(duringSwitch.filter(t => t.account === 'b' && t.event === 'reconnect_new')).toHaveLength(1);
    await realUntil(() => !holders().length, '重连失败后没有释放账号');
    const bPids = [...new Set(h.readTrace().slice(beforeSwitchIdx).filter(t => t.account === 'b' && t.pid).map(t => t.pid!))];
    await realUntil(() => bPids.every(pid => !isPidAlive(pid)), `b 进程未退出 pids=${JSON.stringify(bPids)}`);
    expect(h.gate.holders({ type: 'agy', machine: 'local', accountId: 'b' })).toHaveLength(0);
  }, 30_000);
});
