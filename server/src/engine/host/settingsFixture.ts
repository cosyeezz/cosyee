// 会话设置项对照测试夹具：真 Manager + 真 DualApplication + 真适配器 + 假 CLI 子进程（四家引擎）。
// 假 CLI 上下文用量格式依据：
// - Claude: shared/fixtures/control-probe.jsonl 的真实 c0 control_response
// - Codex: server/src/engine/codex/codex.test.ts 与 adapters/codex/driver.ts:615-635 的 thread/tokenUsage/updated
// - Pi: server/src/engine/pi/pi.test.ts:408-426 与 adapters/pi/driver.ts 的 get_session_stats / message_end
// - Agy: server/src/engine/agy/agy.test.ts 与 adapters/agy/driver.ts:713 的 session/update usage_update
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import type { SessionConfig, SkillMode } from '@cosyee/shared';
import { Manager } from '../../claude/manager.js';
import { PromptStore } from '../../claude/promptStore.js';
import { QueueStore } from '../../claude/queueStore.js';
import { encodeCwd } from '../../paths.js';
import { Sessions } from '../../sessions.js';
import { DotState } from '../../state.js';
import { StopStore } from '../../stops.js';
import { StateStore } from '../../workspaces.js';
import * as agyHost from '../adapters/agy/host.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import { engineRoute } from '../consumers/routes.js';
import { SessionStore } from '../../session/store.js';
import { DualApplication } from './application.js';
import { registerTestMailbox } from '../testing/mainMailbox.js';
import * as assemble from './assemble.js';
import type { LocalDualOptions } from './assemble.js';

export const SID = '44444444-4444-4444-8444-444444444444';
const REAL_FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../shared/fixtures/control-probe.jsonl');

export function realClaudeContextRaw(): Record<string, unknown> {
  const lines = fs.readFileSync(REAL_FIXTURE, 'utf8').split('\n').filter(Boolean);
  for (const l of lines) {
    const j = JSON.parse(l);
    if (j.type === 'control_response' && j.response?.request_id === 'c0') return j.response.response;
  }
  throw new Error('control-probe.jsonl 缺少 c0');
}

export const until = (check: () => unknown, message = '尚未满足') =>
  vi.waitFor(() => { if (!check()) throw new Error(message); }, { timeout: 15_000, interval: 15 });

const claudeCliSource = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.351'); process.exit(0); }
const arg = n => argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined;
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const trace = m => fs.appendFileSync(process.env.TEST_CLI_TRACE, JSON.stringify(m) + '\n');
const id = arg('--resume') || arg('--session-id');
const cfgDir = process.env.CLAUDE_CONFIG_DIR;
const file = path.join(cfgDir, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
const mcpFile = path.join(cfgDir, 'mcp-state.json');
const readMcp = () => fs.existsSync(mcpFile) ? JSON.parse(fs.readFileSync(mcpFile, 'utf8')) : { demo: true };
const saveMcp = s => fs.writeFileSync(mcpFile, JSON.stringify(s));
const readSettings = () => {
  const s = arg('--settings');
  if (!s) return {};
  try { return JSON.parse(s.trim().startsWith('{') ? s : fs.readFileSync(s, 'utf8')); } catch { return {}; }
};
const bootSettings = readSettings();
let model = arg('--model') || 'sonnet';
let effort = arg('--effort') || 'low';
let ultracode = !!bootSettings.ultracode;
let skillOverrides = { ...(bootSettings.skillOverrides || {}) };
let compactWindow = bootSettings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW ? Number(bootSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) : null;
const realCtx = JSON.parse(fs.readFileSync(process.env.TEST_REAL_CTX, 'utf8'));
if (id) {
  trace({ start: id, resume: argv.includes('--resume'), model, effort, settings: bootSettings, compactProc: !argv.includes('--disable-slash-commands') });
  if (argv.includes('--resume') !== fs.existsSync(file)) { process.stderr.write('session mismatch'); process.exit(1); }
}
const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
let parentUuid = lines.length ? lines[lines.length - 1].uuid : null, buffer = '';
const save = m => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { ...m, uuid: m.uuid || crypto.randomUUID(), parentUuid, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString() };
  fs.appendFileSync(file, JSON.stringify(row) + '\n');
  lines.push(row); parentUuid = row.uuid;
};
process.stdin.on('data', d => {
  buffer += d;
  for (let i; (i = buffer.indexOf('\n')) >= 0;) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (m.type === 'user') {
      const text = typeof m.message.content === 'string' ? m.message.content : m.message.content.map(c => c.text || '').join('');
      trace({ user: text, model, effort });
      if (text.startsWith('/compact')) {
        send({ type: 'system', subtype: 'compact_boundary', session_id: id, compact_metadata: { trigger: 'manual', pre_tokens: 1000, post_tokens: 200 } });
        send({ type: 'result', subtype: 'success', is_error: false, session_id: id, stop_reason: 'end_turn', result: '', usage: { input_tokens: 10, output_tokens: 5 } });
        continue;
      }
      save(m);
      send({ type: 'system', subtype: 'init', session_id: id, model, tools: ['Read', 'Bash'], skills: ['demo-skill'] });
      const um = /\[USAGE:(\d+)\]/.exec(text);
      const usage = um ? { input_tokens: Number(um[1]), output_tokens: 0 } : { input_tokens: 20, output_tokens: 5 };
      const a = { type: 'assistant', message: { role: 'assistant', id: 'm' + crypto.randomUUID(), model, content: [{ type: 'text', text: 'ok:' + text }], usage } };
      save(a); send(a);
      send({ type: 'result', subtype: 'success', is_error: false, session_id: id, stop_reason: 'end_turn', result: '', usage });
    } else if (m.type === 'control_request') {
      const r = m.request;
      const ok = (response = {}) => send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response } });
      if (r.subtype === 'initialize') {
        ok({ models: [
          { value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'medium', 'high'], contextWindow: 200000 },
          { value: 'opus', displayName: 'Opus', supportedEffortLevels: ['low', 'medium', 'high'], contextWindow: 1000000 },
        ] });
      } else if (r.subtype === 'set_model') {
        const done = () => { model = r.model; trace({ setModel: model }); ok(); };
        if (process.env.TEST_CLAUDE_SLOW_MODEL && r.model === process.env.TEST_CLAUDE_SLOW_MODEL) setTimeout(done, 250);
        else done();
      } else if (r.subtype === 'apply_flag_settings') {
        trace({ flags: r.settings });
        if (r.settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '999999' || r.settings.skillOverrides?.['fail-flag-skill'] === 'off') {
          send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'error', error: 'apply_flag_settings rejected' } });
          continue;
        }
        if (r.settings.effortLevel) effort = r.settings.effortLevel;
        if (r.settings.ultracode !== undefined) ultracode = !!r.settings.ultracode;
        if (r.settings.skillOverrides) skillOverrides = { ...r.settings.skillOverrides };
        if (r.settings.env && 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' in r.settings.env) {
          compactWindow = Number(r.settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
        } else if (r.settings.env && Object.keys(r.settings.env).length === 0) {
          compactWindow = null;
        }
        ok();
      } else if (r.subtype === 'mcp_toggle') {
        if (r.serverName === 'fail-mcp') {
          send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'error', error: 'mcp toggle rejected' } });
          continue;
        }
        const s = readMcp(); s[r.serverName] = r.enabled; saveMcp(s);
        trace({ mcpToggle: { server: r.serverName, enabled: r.enabled } });
        ok();
      } else if (r.subtype === 'mcp_status') {
        const s = readMcp();
        ok({ mcpServers: Object.entries(s).map(([name, en]) => ({ name, status: en ? 'connected' : 'disabled', scope: 'project', tools: en ? [{ name: 'ping' }] : [] })) });
      } else if (r.subtype === 'get_settings') {
        const resolvedModel = process.env.TEST_CLAUDE_RESOLVED_SETTINGS && model === 'sonnet' ? 'claude-sonnet-4-6' : model;
        const resolvedEffort = process.env.TEST_CLAUDE_RESOLVED_SETTINGS && ultracode ? 'high' : effort;
        const external = path.join(cfgDir, 'external.json');
        const effective = fs.existsSync(external) ? JSON.parse(fs.readFileSync(external, 'utf8')) : { skillOverrides };
        ok({ applied: { model: resolvedModel, effort: resolvedEffort, ultracode, ultracodeAvailable: true }, effective });
      } else if (r.subtype === 'get_context_usage') {
        const threshold = compactWindow ? compactWindow - 33000 : realCtx.autoCompactThreshold;
        ok({ ...realCtx, autoCompactThreshold: threshold });
      } else ok();
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const codexCliSource = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2), home = process.env.CODEX_HOME;
if (argv.includes('--version')) { console.log('codex-cli 0.177.1'); process.exit(0); }
const trace = m => fs.appendFileSync(process.env.TEST_CLI_TRACE, JSON.stringify(m) + '\n');
const write = m => process.stdout.write(JSON.stringify(m) + '\n');
const file = id => path.join(home, 'thread-' + id + '.json');
const load = id => JSON.parse(fs.readFileSync(file(id), 'utf8'));
const save = (id, turns) => fs.writeFileSync(file(id), JSON.stringify(turns));
let currentModel = 'gpt-5.3-codex';
require('readline').createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', line => {
  const m = JSON.parse(line), p = m.params || {}, id = p.threadId;
  const reply = result => write({ id: m.id, result });
  const notify = (method, params) => write({ method, params: { threadId: id, ...params } });
  switch (m.method) {
    case 'initialized': return;
    case 'initialize': return reply({ userAgent: 'codex/0.177.1' });
    case 'config/read': return reply({ config: { mcp_servers: {} } });
    case 'account/read': return reply({ account: { type: 'apiKey' } });
    case 'model/list': return reply({ data: [
      { model: 'gpt-5.3-codex', id: 'gpt-5.3-codex', isDefault: true, inputModalities: ['text'], supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' },
      { model: 'gpt-5.4', id: 'gpt-5.4', isDefault: false, inputModalities: ['text'], supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' },
    ] });
    case 'thread/start': {
      const next = crypto.randomUUID(); save(next, []);
      if (p.model) currentModel = p.model;
      trace({ start: next, resume: false, model: p.model, effort: p.effort });
      return reply({ thread: { id: next }, model: currentModel });
    }
    case 'thread/resume': {
      if (!fs.existsSync(file(id))) return write({ id: m.id, error: { code: -32600, message: 'not found' } });
      if (p.model) currentModel = p.model;
      trace({ start: id, resume: true, model: p.model, effort: p.effort });
      return reply({ thread: { id }, model: currentModel });
    }
    case 'thread/turns/list': return reply({ data: load(id), nextCursor: null });
    case 'turn/start': {
      const turn = crypto.randomUUID(), text = p.input.map(b => b.text || '').join('');
      const items = [{ id: p.clientUserMessageId, type: 'userMessage', clientId: p.clientUserMessageId, content: p.input },
        { id: crypto.randomUUID(), type: 'agentMessage', text: 'ok:' + text }];
      trace({ user: text, model: p.model, effort: p.effort });
      save(id, [...load(id), { id: turn, status: 'completed', items }]);
      reply({ turn: { id: turn } });
      notify('turn/started', { turn: { id: turn } });
      notify('thread/tokenUsage/updated', { turnId: turn, tokenUsage: {
        last: { inputTokens: 2000, cachedInputTokens: 500, outputTokens: 300, totalTokens: 2300 },
        total: { inputTokens: 2000, cachedInputTokens: 500, outputTokens: 300, totalTokens: 2300 },
        modelContextWindow: 258400,
      } });
      notify('item/completed', { turnId: turn, item: items[1] });
      notify('turn/completed', { turn: { id: turn, status: 'completed' } });
      return;
    }
    default: return reply({});
  }
});
`;

const piCliSource = String.raw`
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('0.55.0'); process.exit(0); }
const arg = f => process.argv.includes(f) ? process.argv[process.argv.indexOf(f) + 1] : undefined;
const trace = m => fs.appendFileSync(process.env.TEST_CLI_TRACE, JSON.stringify(m) + '\n');
const send = m => console.log(JSON.stringify(m));
const file = arg('--session');
const hooks = {}, tools = new Map();
let active = ['read', 'bash', 'edit', 'write'];
for (const name of active) tools.set(name, { name });
if (arg('-e')) {
  const ext = await import(pathToFileURL(arg('-e')));
  ext.default({
    on: (name, fn) => hooks[name] = fn,
    registerTool: tool => tools.set(tool.name, tool),
    getAllTools: () => [...tools.values()],
    getActiveTools: () => active,
    setActiveTools: names => active = names,
  });
  await hooks.session_start?.();
}
const models = [
  { provider: 'test', id: 'sonnet', name: 'Sonnet', reasoning: true, contextWindow: 200000 },
  { provider: 'test', id: 'opus', name: 'Opus', reasoning: true, contextWindow: 1000000 },
];
let curModel = models.find(m => (m.provider + '/' + m.id) === arg('--model') || m.id === arg('--model')) || models[0];
let curLevel = arg('--thinking') || 'low';
trace({ start: file, model: curModel.provider + '/' + curModel.id, effort: curLevel });
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  const reply = data => send({ type: 'response', success: true, id: msg.id, data });
  if (msg.type === 'get_state') reply({ sessionFile: file, model: curModel, thinkingLevel: curLevel });
  else if (msg.type === 'get_available_models') reply({ models });
  else if (msg.type === 'get_available_thinking_levels') reply({ levels: ['low', 'medium', 'high'] });
  else if (msg.type === 'set_model') {
    curModel = models.find(m => m.provider === msg.provider && m.id === msg.modelId) || curModel;
    trace({ setModel: curModel.provider + '/' + curModel.id });
    reply({});
  } else if (msg.type === 'set_thinking_level') {
    curLevel = msg.level;
    trace({ setEffort: curLevel });
    reply({});
  } else if (msg.type === 'get_session_stats') {
    reply({ contextUsage: { tokens: 3500, contextWindow: curModel.contextWindow } });
  } else if (msg.type === 'prompt') {
    trace({ user: msg.message, model: curModel.provider + '/' + curModel.id, effort: curLevel });
    reply({});
    send({ type: 'agent_start' });
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'pi-s1', cwd: process.cwd() }) + '\n');
    send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok:' + msg.message }], usage: { input: 3000, output: 500, totalTokens: 3500 } } });
    send({ type: 'agent_end' });
    send({ type: 'agent_settled', aborted: false });
  } else reply({});
}
hooks.session_shutdown?.();
`;

const agyCliSource = String.raw`
import fs from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const trace = m => fs.appendFileSync(process.env.TEST_CLI_TRACE, JSON.stringify(m) + '\n');
const send = m => console.log(JSON.stringify(m));
let sid = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
let model = 'gemini-4-hydrogen-low';
let effort = 'low';
const splitModel = id => {
  const m = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id);
  return m ? { base: m[1], effort: m[2] } : { base: id, effort };
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  } else if (method === 'session/new' || method === 'session/load') {
    sid = method === 'session/load' ? params.sessionId : sid;
    trace({ start: sid, resume: method === 'session/load' });
    reply({
      sessionId: sid,
      models: {
        currentModelId: model,
        availableModels: [
          { modelId: 'gemini-4-hydrogen-low', name: 'Hydrogen' },
          { modelId: 'gemini-4-hydrogen-high', name: 'Hydrogen' },
          { modelId: 'gemini-4-neon-low', name: 'Neon' },
          { modelId: 'gemini-4-neon-high', name: 'Neon' },
        ],
      },
      configOptions: [{ id: 'thought_level', currentValue: effort, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }],
    });
  } else if (method === 'session/unstable_set_model' || method === 'session/set_model') {
    model = params.modelId;
    const sp = splitModel(model);
    if (sp.effort) effort = sp.effort;
    trace({ setModel: sp.base, rawModel: model, effort });
    reply({});
  } else if (method === 'session/set_config_option') {
    if (params.configId === 'thought_level') { effort = params.value; trace({ setEffort: effort }); }
    reply({});
  } else if (method === 'session/prompt') {
    const text = (params.prompt || []).map(p => p.text || '').join('');
    const sp = splitModel(model);
    trace({ user: text, model: sp.base, effort });
    const um = /\[USAGE:(\d+)\]/.exec(text);
    const used = um ? Number(um[1]) : 4200;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used, size: 100000 } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + text } } } });
    reply({ stopReason: 'end_turn' });
  } else if (id !== undefined) reply({});
}
`;

export type EngineName = 'claude' | 'codex' | 'pi' | 'agy';

export interface SettingsHost {
  manager: Manager;
  dual: DualApplication;
  sessionStore: SessionStore;
  cwd: string;
  home: string;
  claudeDir: string;
  errors: string[];
  broadcasts: Record<string, any>[];
  patchSession(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }>;
  getSession(): Promise<{ status: number; body: Record<string, any> }>;
  getSessionContext(): Promise<{ status: number; body: Record<string, any> }>;
  close(): Promise<void>;
}

export function settingsFixture(engine: EngineName, initialCfg: SessionConfig) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-settings-')));
  const cwd = path.join(root, 'work');
  const trace = path.join(root, 'trace.jsonl');
  const realCtxFile = path.join(root, 'real-ctx.json');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(realCtxFile, JSON.stringify(realClaudeContextRaw()));

  const win = process.platform === 'win32';
  const makeBin = (name: string, script: string, ext = '.cjs') => {
    const js = path.join(root, name + ext);
    fs.writeFileSync(js, script);
    const bin = path.join(root, win ? name + '.cmd' : name);
    fs.writeFileSync(bin, win ? `@"${process.execPath}" "${js}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
    return { js, bin };
  };

  const claude = makeBin('claude', claudeCliSource, '.cjs');
  const codex = makeBin('codex', codexCliSource, '.cjs');
  const pi = makeBin('pi', piCliSource, '.mjs');
  const agy = makeBin('agy', agyCliSource, '.mjs');

  vi.stubEnv('COSYEE_CLAUDE', claude.bin);
  vi.stubEnv('COSYEE_CODEX', codex.bin);
  vi.stubEnv('TEST_CLI_TRACE', trace);
  vi.stubEnv('TEST_REAL_CTX', realCtxFile);

  const createDual = assemble.createLocalDualRuntime;
  const createAgy = agyHost.createAgyHost;
  if (engine === 'agy') {
    vi.spyOn(agyHost, 'createAgyHost').mockImplementation(o =>
      Object.defineProperty(createAgy(o), 'cli', { value: { command: process.execPath, args: [agy.js] } }));
  }
  if (engine === 'pi' || engine === 'agy') {
    vi.spyOn(assemble, 'createLocalDualRuntime').mockImplementation((o, main) => {
      const accDir = o.codexAccounts.accountFor('a')!.dir!;
      return createDual({
        ...o,
        ...(engine === 'pi' ? {
          piLaunch: () => ({ command: process.execPath, args: [pi.js], dir: accDir }),
          piAdapter: createPiAdapter({
            machine: 'local',
            locate: async () => ({ command: process.execPath, args: [pi.js] }),
            accounts: async () => [{ id: 'a', label: 'A', home: accDir, state: 'ready', isDefault: true }],
            install: async () => ({ kind: 'npm', package: 'fake', version: '0.55.0', bin: 'fake' }),
          }),
        } : { agy: { accounts: o.codexAccounts as never } }),
      }, main);
    });
  }

  const hosts: SettingsHost[] = [];
  const home = path.join(root, 'home');
  const claudeDir = path.join(home, 'claude');
  const accDir = path.join(home, 'acc');
  const stateDir = path.join(home, 'state');
  fs.mkdirSync(path.join(claudeDir, 'projects', encodeCwd(cwd)), { recursive: true });
  fs.mkdirSync(accDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  let latestState: StateStore | null = null;
  const readConfigs = (): Record<string, SessionConfig> => {
    if (latestState) return { ...latestState.state.sessionConfigs };
    const stateFile = path.join(stateDir, 'state.json');
    if (!fs.existsSync(stateFile)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { sessionConfigs?: Record<string, SessionConfig> };
      return parsed.sessionConfigs ?? {};
    } catch { return {}; }
  };

  const skillModes: Record<string, SkillMode> = {};
  let compactWin: number | null = null;

  function boot(): SettingsHost {
    // 共享技能目录从用户主目录找，必须一起隔离，否则会读写真实的 ~/.agents/skills。
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    if (path.relative(home, os.homedir()) !== '') throw new Error('主目录没有隔离');
    vi.stubEnv('COSYEE_HOME', stateDir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
    vi.stubEnv('CODEX_HOME', accDir);

    const state = new StateStore(path.join(stateDir, 'state.json'));
    latestState = state;
    const sessionStore = new SessionStore({
      state,
      enginesFile: path.join(stateDir, 'bindings.json'),
      engineDbFile: path.join(stateDir, 'engine.db'),
    });
    const dots = new DotState(state);
    const stops = new StopStore(state);
    const queues = new QueueStore(stateDir);
    const sessions = new Sessions(dots);
    const prompts = new PromptStore(stateDir);
    const accounts = {
      listAsync: async () => ({ list: [{ id: 'a', label: 'A', loggedIn: true, active: true }] }),
      dirFor: (id: string) => id === 'a' ? claudeDir : undefined,
      activeId: () => 'a',
      subagentClaudeId: () => 'a',
      sessionAccountState: () => ({ id: 'a', missing: false }),
      resolveApi: () => null,
      resolve: () => ({ id: 'a', dir: claudeDir }),
      prepare() {},
      boundAccount: () => 'a',
      validateTarget: (id: string) => id === 'a' ? { ok: true, dir: claudeDir } : { ok: false, code: 404, error: '账号不存在' },
    };
    const codexAccounts = {
      list: () => ({ list: [{ id: 'a', label: 'A', loggedIn: true, active: true }] }),
      accountFor: (id: string) => id === 'a' ? { id, dir: accDir } : null,
    };
    const dual = new DualApplication(() => ({
      accounts,
      database: path.join(stateDir, 'engine.db'),
      codexAccounts,
    }) as unknown as Omit<LocalDualOptions, 'createAppTools'>);
    if (engine !== 'claude' && sessionStore.binding(SID).engine !== engine) sessionStore.bind(SID, { engine, accountId: 'a' });
    if (!sessionStore.configOf(SID)) sessionStore.setConfig(SID, initialCfg);

    const manager = new Manager({
      dual,
      ...(engine !== 'claude' && { engineAccount: () => ({ id: 'a', dir: accDir }) }),
      dots, stops, queues, sessions, prompts, store: state, retryPollMs: 0, deferRecover: true,
      accounts: accounts as never,
      sessionStore,
      skills: {
        get: () => ({ ...skillModes }),
        setMany: (patch: Record<string, SkillMode>) => { Object.assign(skillModes, patch); },
        set: (k: string, v: SkillMode) => { skillModes[k] = v; },
        remove: (k: string) => { delete skillModes[k]; },
      } as never,
      compactWindow: {
        get: () => compactWin,
        set: (w: number | null) => { compactWin = w; },
      },
    });
    manager['cwdOf'].set(SID, cwd);
    registerTestMailbox(dual, stateDir, manager);

    const errors: string[] = [];
    const broadcasts: Record<string, any>[] = [];
    manager.addClient({
      send: (m: Record<string, any>) => { broadcasts.push(m); },
    } as never);
    manager['subs'].set(SID, new Set([{
      send: (m: { t: string; message?: string }) => { if (m.t === 'error' && m.message) errors.push(m.message); },
    }]) as never);

    // 与 server.ts:2800-2818 保持一致：接入 updated 回调，还原生产路由接线。
    const api = {
      get registry() { return dual.local.registry; },
      updated: (info: Parameters<Manager['syncEngineConfigured']>[0], result: Parameters<Manager['syncEngineConfigured']>[1]) =>
        manager.syncEngineConfigured(info, result),
      ownsChat(id: string, machine: string) {
        const row = dual.local.store.get(id);
        return machine === dual.local.registry.machine && row?.account.machine === machine && row.kind === 'chat' && !row.ephemeral;
      },
    };
    const callRoute = async (method: string, url: string, bodyObj?: Record<string, unknown>) => {
      const res = await engineRoute(
        api,
        method,
        new URL(url, 'http://localhost'),
        bodyObj !== undefined ? async () => bodyObj : undefined,
      );
      if (!res) throw new Error(`route not matched: ${method} ${url}`);
      return { status: res.status, body: res.body as Record<string, any> };
    };

    let closed: Promise<void> | undefined;
    const host: SettingsHost = {
      manager, dual, sessionStore, cwd, home, claudeDir, errors, broadcasts,
      patchSession: bodyObj => callRoute('PATCH', `/api/engine/sessions/${SID}`, bodyObj),
      getSession: () => callRoute('GET', `/api/engine/sessions/${SID}`),
      getSessionContext: () => callRoute('GET', `/api/engine/sessions/${SID}/context`),
      close: () => closed ??= (async () => { await manager.shutdown(); await dual.dispose(); await state.idle().catch(() => {}); })(),
    };
    hosts.push(host);
    return host;
  }

  const readTrace = () => fs.existsSync(trace)
    ? fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, any>)
    : [];

  return {
    root, cwd, home, claudeDir, boot, readTrace, readConfigs,
    async dispose() {
      await Promise.allSettled(hosts.map(h => h.close()));
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (root.startsWith(os.tmpdir()) && path.basename(root).startsWith('cosyee-')) {
        try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch {}
      }
    },
  };
}
