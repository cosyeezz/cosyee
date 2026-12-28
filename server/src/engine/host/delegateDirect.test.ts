// 委派直连正式验收测试（覆盖任务书第 1–10 组）：
// 全部走真实生产装配（createLocalDualRuntime / bindLocalDelegates / createScheduledAgent / createEngineRunnerFactory）
// → 真实适配器与驱动 → 真实 localSpawn → 写出自身环境的假 CLI。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS, type DelegateBackendId } from '@cosyee/shared';
import { createLocalDualRuntime, type LocalDualOptions, type LocalDualRuntime } from './assemble.js';
import { bindLocalDelegates } from './bindLocalDelegates.js';
import { createAppTools } from './appTools.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import { applyProxyEnv, PROXY_VARS, resetProxyEnvForTest } from '../../proxy/env.js';
import { resetProxyRuntimeForTest, setProxyRuntime, type ProxyRuntime } from '../../proxy/runtime.js';
import { initChildRegistry, resetChildRegistry } from '../../childRegistry.js';
import { createDirectMatcher } from '../../proxy/match.js';
import { Journal, leaks, Tree } from '../../proxy/monitor/tracker.js';
import { createEngineRunnerFactory } from './oneshotRunner.js';
import { createScheduledAgent } from './automation.js';
import type { GenericDelegateBackend } from './delegateBackend.js';
import { CodexPool } from '../adapters/codex/pool.js';
import { localSpawn } from './localProcess.js';
import { resolveSpawnDirect, withDirectScope, withoutDirectScope } from './directScope.js';

const ENGINE_LIST = ['claude', 'codex', 'pi', 'agy', 'codebuddy', 'dsh', 'kirocli'] as const;
type EngineKey = (typeof ENGINE_LIST)[number];
const ACCOUNT_IDS: Record<EngineKey, string> = {
  claude: 'claude1', codex: 'codex1', pi: 'pi1', agy: 'agy1',
  codebuddy: 'cb1', dsh: 'dsh1', kirocli: 'kiro1',
};
const GROUPS: Record<EngineKey, string> = {
  claude: 'claude', codex: 'codex', pi: 'pi', agy: 'agy',
  codebuddy: 'codebuddy', dsh: 'dsh', kirocli: 'kirocli',
};
const PROXY_PORT = 18991;
const PROXY_PORT_2 = 18992;
const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'];

function capturePrefix(stream: string) {
  return String.raw`
const __dpFs = require('node:fs');
const __dpPath = require('node:path');
try {
  const __dpOut = process.env.DDIRECT_OUT;
  if (__dpOut) {
    __dpFs.mkdirSync(__dpPath.dirname(__dpOut), { recursive: true });
    const __dpArgv = process.argv.slice(2);
    if (!__dpArgv.includes('--version')) {
      let __dpSettings = null;
      const __dpSi = __dpArgv.indexOf('--settings');
      if (__dpSi >= 0) {
        try {
          const __dpRaw = __dpArgv[__dpSi + 1];
          if (__dpRaw && __dpRaw.trim().startsWith('{')) __dpSettings = JSON.parse(__dpRaw);
          else if (__dpRaw && __dpFs.existsSync(__dpRaw)) __dpSettings = JSON.parse(__dpFs.readFileSync(__dpRaw, 'utf8'));
        } catch {}
      }
      __dpFs.appendFileSync(__dpOut, JSON.stringify({ kind: 'spawn', stream: ${JSON.stringify(stream)}, pid: process.pid, ppid: process.ppid,
        argv: __dpArgv, env: process.env, settings: __dpSettings }) + '\n');
    }
  }
} catch {}
`;
}

const claudeSource = String.raw`
const readline = require('node:readline');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { process.stdout.write('2.1.351\n'); process.exit(0); }
${capturePrefix('claude')}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (!m || m.type !== 'control_request') return;
  const subtype = m.request && m.request.subtype;
  let response = {};
  if (subtype === 'initialize') response = { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'high'] }] };
  else if (subtype === 'get_settings') response = { applied: { model: 'sonnet' } };
  process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } }) + '\n');
});
rl.on('close', () => process.exit(0));
process.stdin.on('end', () => process.exit(0));
`;

const acpSource = String.raw`
const readline = require('node:readline');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { process.stdout.write('1.0.0\n'); process.exit(0); }
${capturePrefix('acp')}
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const notify = (method, params) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
let seq = 0;
let sid = 'acp-' + process.pid;
let model = 'probe-model';
const modelList = value => [{ modelId: value, name: 'Probe model', description: 'Probe model', _meta: { kiro: { rateMultiplier: 1 } } }];
const configOptions = value => [
  { id: 'model', currentValue: value, options: modelList(value).map(m => ({ value: m.modelId, name: m.name, description: m.description, _meta: m._meta })) },
];
const sessionResult = (id, value = model) => ({
  sessionId: id,
  models: { currentModelId: value, availableModels: modelList(value) },
  configOptions: configOptions(value),
  modes: { availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'cosyee-delegate' }] },
});
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (!m || m.id == null || !m.method) return;
  const method = m.method, p = m.params || {};
  if (method === 'initialize') return send(m.id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: false, sse: false } }, authMethods: [] });
  if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
    if (p.sessionId) sid = p.sessionId; else sid = 'acp-' + process.pid + '-' + (++seq);
    return send(m.id, sessionResult(sid));
  }
  if (method === 'session/set_config_option') {
    if (p.configId === 'model' && typeof p.value === 'string') model = p.value;
    return send(m.id, {
      models: { currentModelId: model, availableModels: modelList(model) },
      configOptions: configOptions(model).map(o => o.id === p.configId ? { ...o, currentValue: p.value } : o),
    });
  }
  if (method === 'session/set_mode') return send(m.id, { modes: { currentModeId: p.modeId || 'auto', availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'cosyee-delegate' }] } });
  if (method === 'session/set_model') {
    if (typeof p.modelId === 'string') model = p.modelId;
    return send(m.id, { models: { currentModelId: model, availableModels: modelList(model) }, configOptions: configOptions(model) });
  }
  if (method === 'session/close') return send(m.id, {});
  if (method === 'session/fork') return send(m.id, { sessionId: sid + '-fork' });
  if (method === 'session/prompt') {
    if (process.env.DDIRECT_ACP_REPLY === '1') {
      notify('session/update', { sessionId: p.sessionId || sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp-ok' } } });
      return send(m.id, { stopReason: 'end_turn' });
    }
    return;
  }
  if (method === 'session/cancel') return;
  return send(m.id, {});
});
rl.on('close', () => process.exit(0));
process.stdin.on('end', () => process.exit(0));
`;

const codexSource = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { process.stdout.write('codex-cli 0.179.0\n'); process.exit(0); }
if (!argv.includes('app-server')) process.exit(0);
const out = process.env.DDIRECT_OUT;
const append = obj => {
  if (!out) return;
  try { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.appendFileSync(out, JSON.stringify(obj) + '\n'); } catch {}
};
append({ kind: 'spawn', stream: 'codex', pid: process.pid, ppid: process.ppid, argv, env: process.env });
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
let threadSeq = 0, turnSeq = 0, currentThread = '';

function waitFile(gate, cb) {
  if (!gate || fs.existsSync(gate)) return cb();
  const timer = setInterval(() => {
    if (fs.existsSync(gate)) { clearInterval(timer); cb(); }
  }, 20);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id == null) return;
  const method = m.method, params = m.params || {};
  const ok = result => send({ id: m.id, result });
  if (method === 'initialize') {
    const gate = process.env.DDIRECT_CODEX_INIT_GATE;
    if (gate && !fs.existsSync(gate)) {
      append({ kind: 'init-wait', pid: process.pid, gate });
      return waitFile(gate, () => ok({ userAgent: 'codex/0.179.0' }));
    }
    return ok({ userAgent: 'codex/0.179.0' });
  }
  if (method === 'config/read') return ok({ config: { mcp_servers: {} } });
  if (method === 'model/list') return ok({ data: [
    { model: 'gpt-probe', displayName: 'Probe', isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: null, inputModalities: ['text'] },
  ] });
  if (method === 'thread/start') {
    currentThread = 'thread-' + process.pid + '-' + (++threadSeq);
    append({ kind: 'thread/start', pid: process.pid, threadId: currentThread });
    return ok({ thread: { id: currentThread }, model: 'gpt-probe' });
  }
  if (method === 'thread/resume') {
    currentThread = params.threadId || ('thread-' + process.pid + '-' + (++threadSeq));
    append({ kind: 'thread/start', pid: process.pid, threadId: currentThread, resume: true });
    return ok({ thread: { id: currentThread, turns: [] }, model: 'gpt-probe' });
  }
  if (method === 'mcpServerStatus/list') return ok({ data: [] });
  if (method === 'hooks/list') return ok({ data: [] });
  if (method === 'thread/turns/list') return ok({ data: [] });
  if (method === 'thread/unsubscribe') return ok({});
  if (method === 'thread/inject_items') return ok({});
  if (method === 'turn/start') {
    const turnId = 'turn-' + process.pid + '-' + (++turnSeq);
    ok({ turn: { id: turnId } });
    const text = (params.input || []).map(x => x && x.text || '').join('');
    const threadId = params.threadId || currentThread || '';
    const finish = () => {
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'msg-' + turnSeq, type: 'agentMessage', text: 'echo:' + text.slice(0, 60), status: 'completed' } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
    };
    const holdMatch = /HOLD:(\S+)/.exec(text);
    if (holdMatch) {
      append({ kind: 'turn-hold', pid: process.pid, gate: holdMatch[1], threadId });
      return waitFile(holdMatch[1], finish);
    }
    setTimeout(finish, 10);
    return;
  }
  return ok({});
});
`;

const ENV_RESTORE_KEYS = [
  'JAVA_TOOL_OPTIONS', 'GIT_SSH_COMMAND', 'TZ', 'DDIRECT_OUT', 'DDIRECT_ACP_REPLY', 'DDIRECT_CODEX_INIT_GATE',
  ...PROXY_VARS.flatMap(k => [k, k.toLowerCase()]),
];

let savedEnv: Record<string, string | undefined> = {};
const cleanups: (() => void | Promise<void>)[] = [];

function proxyRuntime(directBackends: EngineKey[] = [], extra: Partial<ProxyRuntime> = {}): ProxyRuntime {
  return {
    mode: 'custom',
    gatewayPort: PROXY_PORT,
    directCidrs: [...DEFAULT_DIRECT_CIDRS],
    directDomains: [...DEFAULT_DIRECT_DOMAINS],
    directBackends,
    browserLang: 'auto',
    exit: { ip: '1.2.3.4', country: 'US', timezone: 'America/Los_Angeles', acceptLanguage: 'en-US,en', source: 'test', at: 1 },
    ...extra,
  };
}

function offProxyRuntime(): ProxyRuntime {
  return {
    mode: 'off', gatewayPort: null, directCidrs: [], directDomains: [], directBackends: [],
    browserLang: 'auto', exit: null,
  };
}

function clearProxyVars() {
  for (const name of PROXY_KEYS) {
    for (const key of Object.keys(process.env)) if (key.toUpperCase() === name) delete process.env[key];
  }
}

function setScenario(directBackends: EngineKey[] | null, opts: { customSsh?: string; extra?: Partial<ProxyRuntime> } = {}) {
  clearProxyVars();
  if (directBackends === null) {
    process.env.JAVA_TOOL_OPTIONS = '-Xmx1g';
    if (opts.customSsh !== undefined) process.env.GIT_SSH_COMMAND = opts.customSsh;
    else delete process.env.GIT_SSH_COMMAND;
    const rt = offProxyRuntime();
    setProxyRuntime(rt);
    applyProxyEnv(rt);
  } else {
    process.env.JAVA_TOOL_OPTIONS = '-Xmx1g -Dhttp.proxyHost=old -Dhttp.proxyPort=8080';
    if (opts.customSsh !== undefined) process.env.GIT_SSH_COMMAND = opts.customSsh;
    else delete process.env.GIT_SSH_COMMAND;
    const rt = proxyRuntime(directBackends, opts.extra);
    setProxyRuntime(rt);
    applyProxyEnv(rt);
  }
}

function sleep(ms: number) { return new Promise<void>(resolve => setTimeout(resolve, ms)); }
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }

async function waitUntil(cond: () => boolean, timeoutMs = 10000, label = 'condition') {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await sleep(25);
  }
}

function readRecords(file: string) {
  try {
    if (!fs.existsSync(file)) return [] as any[];
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l) as any);
  } catch { return [] as any[]; }
}

function spawnRecords(file: string) {
  return readRecords(file).filter(r => r.kind === 'spawn' && Array.isArray(r.argv));
}

async function waitSpawnRecords(file: string, count: number, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const rows = spawnRecords(file);
    if (rows.length >= count) return rows;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待假 CLI 环境记录超时: ${file}, spawnCount=${rows.length}, want=${count}`);
    }
    await sleep(25);
  }
}

function envGetCI(env: Record<string, string | undefined>, name: string) {
  const key = Object.keys(env).find(k => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function assertDirectEnv(rec: { env: Record<string, string | undefined>; settings?: { env?: Record<string, string> } }, opts: { claudeSettings?: boolean; customSsh?: string } = {}) {
  for (const k of PROXY_KEYS) expect(envGetCI(rec.env, k), `直连不应带 ${k}`).toBeUndefined();
  expect(envGetCI(rec.env, 'JAVA_TOOL_OPTIONS')).toBe('-Xmx1g');
  expect(envGetCI(rec.env, 'TZ')).toBe('America/Los_Angeles');
  if (opts.customSsh !== undefined) expect(envGetCI(rec.env, 'GIT_SSH_COMMAND')).toBe(opts.customSsh);
  else expect(envGetCI(rec.env, 'GIT_SSH_COMMAND')).toBeUndefined();
  if (opts.claudeSettings) {
    const sEnv = rec.settings?.env ?? {};
    for (const k of PROXY_VARS) {
      expect(sEnv[k]).toBe('');
      expect(sEnv[k.toLowerCase()]).toBe('');
    }
  }
}

function assertProxiedEnv(rec: { env: Record<string, string | undefined>; settings?: { env?: Record<string, string> } }, port = PROXY_PORT, opts: { claudeSettings?: boolean } = {}) {
  expect(envGetCI(rec.env, 'HTTP_PROXY')).toBe(`http://127.0.0.1:${port}`);
  expect(envGetCI(rec.env, 'HTTPS_PROXY')).toBe(`http://127.0.0.1:${port}`);
  expect(envGetCI(rec.env, 'ALL_PROXY')).toBe(`http://127.0.0.1:${port}`);
  expect(envGetCI(rec.env, 'NO_PROXY')).toBeTruthy();
  expect(envGetCI(rec.env, 'NODE_USE_ENV_PROXY')).toBe('1');
  expect(envGetCI(rec.env, 'JAVA_TOOL_OPTIONS')).toContain(`-Dhttp.proxyPort=${port}`);
  expect(envGetCI(rec.env, 'GIT_SSH_COMMAND')).toBeTruthy();
  expect(envGetCI(rec.env, 'TZ')).toBe('America/Los_Angeles');
  if (opts.claudeSettings) {
    const sEnv = rec.settings?.env ?? {};
    expect(sEnv.HTTP_PROXY).toBe(`http://127.0.0.1:${port}`);
    expect(sEnv.HTTPS_PROXY).toBe(`http://127.0.0.1:${port}`);
  }
}

function assertProxyOffEnv(rec: { env: Record<string, string | undefined> }) {
  for (const k of PROXY_KEYS) expect(envGetCI(rec.env, k), `代理关闭不应带 ${k}`).toBeUndefined();
  expect(envGetCI(rec.env, 'TZ')).toBeUndefined();
  expect(envGetCI(rec.env, 'JAVA_TOOL_OPTIONS')).toBe('-Xmx1g');
  expect(envGetCI(rec.env, 'GIT_SSH_COMMAND')).toBeUndefined();
}

type Harness = {
  root: string;
  work: string;
  dirs: Record<EngineKey, string>;
  claudeCmd: string;
  codexCmd: string;
  runtime: LocalDualRuntime;
  table: Record<EngineKey, GenericDelegateBackend>;
  unbind: () => void;
  runs: string;
};

function writeCaptureScripts(root: string, work: string) {
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  const win = process.platform === 'win32';
  const wrapper = (name: string, cjsName: string, source: string) => {
    const script = path.join(scripts, cjsName);
    fs.writeFileSync(script, source);
    const cmd = path.join(scripts, win ? name + '.cmd' : name);
    fs.writeFileSync(cmd, win
      ? `@"${process.execPath}" "%~dp0${cjsName}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${path.join(scripts, cjsName)}" "$@"\n`, { mode: 0o755 });
    return { cmd, script };
  };
  const claude = wrapper('claude', 'claude.cjs', claudeSource);
  const codex = wrapper('codex', 'codex.cjs', codexSource);
  const piOriginal = fs.readFileSync(fileURLToPath(new URL('../testing/fake-pi.mjs', import.meta.url)), 'utf8');
  const piPrefix = [
    "import __dpFs from 'node:fs';",
    "import __dpPath from 'node:path';",
    'try {',
    "  const __dpOut = process.env.DDIRECT_OUT;",
    '  if (__dpOut) {',
    '    __dpFs.mkdirSync(__dpPath.dirname(__dpOut), { recursive: true });',
    "    __dpFs.appendFileSync(__dpOut, JSON.stringify({ kind: 'spawn', stream: 'pi', pid: process.pid, ppid: process.ppid, argv: process.argv.slice(2), env: process.env }) + '\\n');",
    '  }',
    '} catch {}',
    '',
  ].join('\n');
  const piScript = path.join(scripts, 'pi-fake.mjs');
  fs.writeFileSync(piScript, piPrefix + piOriginal);
  const cbScript = path.join(scripts, 'codebuddy.cjs');
  fs.writeFileSync(cbScript, acpSource);
  const dshPkg = path.join(scripts, 'dsh-pkg');
  fs.mkdirSync(path.join(dshPkg, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dshPkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0', engines: { node: '>=24.9.0' } }));
  fs.writeFileSync(path.join(dshPkg, 'lib', 'bin.js'), acpSource);
  const acpTemplate = path.join(work, 'acp');
  fs.writeFileSync(acpTemplate, acpSource);
  const preload = path.join(scripts, 'acp-preload.cjs');
  fs.writeFileSync(preload, String.raw`
const fs = require('node:fs');
const path = require('node:path');
try {
  const target = process.argv[1] ? path.resolve(process.argv[1]) : '';
  if (target && path.basename(target) === 'acp' && !fs.existsSync(target) && process.env.DDIRECT_ACP_TEMPLATE) {
    fs.writeFileSync(target, fs.readFileSync(process.env.DDIRECT_ACP_TEMPLATE));
  }
} catch {}
`);
  return { claudeCmd: claude.cmd, codexCmd: codex.cmd, piScript, cbScript, dshPkg, acpTemplate, preload };
}

async function makeHarness(opts: { onToolCall?: (call: { name: string }) => Promise<unknown> } = {}): Promise<Harness> {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-directtest-')));
  cleanups.push(() => {
    if (!root.startsWith(os.tmpdir() + path.sep) || !path.basename(root).startsWith('cosyee-directtest-')) {
      throw new Error('unexpected temp path: ' + root);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const work = path.join(root, 'work');
  const runs = path.join(root, 'runs');
  const dirs = Object.fromEntries(ENGINE_LIST.map(e => [e, path.join(root, 'accounts', e)])) as Record<EngineKey, string>;
  for (const dir of [work, runs, ...Object.values(dirs), path.join(root, 'state')]) fs.mkdirSync(dir, { recursive: true });
  const assets = writeCaptureScripts(root, work);

  vi.stubEnv('COSYEE_CLAUDE', assets.claudeCmd);
  vi.stubEnv('COSYEE_CODEX', assets.codexCmd);
  vi.stubEnv('COSYEE_CODEBUDDY', assets.cbScript);
  vi.stubEnv('COSYEE_DSH', assets.dshPkg);
  vi.stubEnv('COSYEE_KIROCLI', process.execPath);
  vi.stubEnv('COSYEE_HOME', path.join(root, 'cosyee-home'));
  vi.stubEnv('COSYEE_SUBAGENT_ACCOUNTS_DIR', path.join(root, 'legacy-subagents'));
  vi.stubEnv('DDIRECT_ACP_TEMPLATE', assets.acpTemplate);
  vi.stubEnv('NODE_OPTIONS', [process.env.NODE_OPTIONS, '--require', assets.preload].filter(Boolean).join(' '));

  const piCli = { command: process.execPath, args: [assets.piScript] };
  const piAdapter = createPiAdapter({
    machine: 'local',
    locate: async () => piCli,
    accounts: async () => [{ id: ACCOUNT_IDS.pi, home: dirs.pi, label: 'Pi test', state: 'ready' as const }],
    install: async () => { throw new Error('no VM'); },
  });

  const wrappedTools: typeof createAppTools = (o) => {
    const base = createAppTools(o);
    if (!opts.onToolCall) return base;
    return {
      ...base,
      callTool: async (call, callOpts) => {
        await opts.onToolCall!(call);
        return base.callTool(call, callOpts);
      },
    };
  };

  const runtime = createLocalDualRuntime({
    accounts: {
      listAsync: async () => ({ list: [{ id: ACCOUNT_IDS.claude, label: 'Claude test', loggedIn: true, active: true, disabled: false, isDefault: true }] }),
      dirFor: (id: string) => id === ACCOUNT_IDS.claude ? dirs.claude : undefined,
      activeId: () => ACCOUNT_IDS.claude,
      subagentClaudeId: () => ACCOUNT_IDS.claude,
      sessionAccountState: () => ({ id: ACCOUNT_IDS.claude, missing: false }),
      resolveApi: () => null,
    },
    codexAccounts: {
      list: () => ({ list: [{ id: ACCOUNT_IDS.codex, label: 'Codex test', loggedIn: true, active: true, disabled: false, isDefault: true }] }),
      accountFor: (id: string) => id === ACCOUNT_IDS.codex ? { id, dir: dirs.codex } : null,
    },
    piAdapter,
    piLaunch: (id: string) => id === ACCOUNT_IDS.pi ? { ...piCli, dir: dirs.pi } : undefined,
    agy: {
      accounts: {
        list: () => ({ list: [{ id: ACCOUNT_IDS.agy, label: 'Agy test', loggedIn: true, active: true, disabled: false }] }),
        accountFor: (id: string) => id === ACCOUNT_IDS.agy ? { dir: dirs.agy } : null,
      },
      watch: () => () => {},
      env: { ...process.env, COSYEE_AGY: process.execPath },
    },
    codebuddy: {
      accounts: {
        list: () => ({ list: [{ id: ACCOUNT_IDS.codebuddy, label: 'CB test', loggedIn: true, active: true, disabled: false }] }),
        accountFor: (id: string) => id === ACCOUNT_IDS.codebuddy ? { dir: dirs.codebuddy } : null,
        noteQuota: () => {},
      },
      env: { ...process.env, COSYEE_CODEBUDDY: assets.cbScript },
    },
    dsh: {
      accounts: {
        list: () => ({ list: [{ id: ACCOUNT_IDS.dsh, label: 'DSH test', loggedIn: true, active: true, disabled: false, authMode: 'apiKey' }] }),
        accountFor: (id: string) => id === ACCOUNT_IDS.dsh ? { dir: dirs.dsh } : null,
        quotaSnapshots: () => [],
      },
      env: { ...process.env, COSYEE_DSH: assets.dshPkg },
    },
    kirocli: {
      listKiroAccounts: () => [{ id: ACCOUNT_IDS.kirocli, dir: dirs.kirocli, label: 'Kiro test' }],
      accountSource: {
        check: (id: string) => ({ usable: id === ACCOUNT_IDS.kirocli }),
        accountFor: (id: string) => id === ACCOUNT_IDS.kirocli ? { id, dir: dirs.kirocli } : null,
        activeAccount: () => ({ id: ACCOUNT_IDS.kirocli, dir: dirs.kirocli }),
      },
      pool: { resolve: async () => ({ baseUrl: 'http://127.0.0.1:1', group: 'test', credentialId: 1 }) },
      tokens: {
        apiKey: async () => null,
        accessToken: async () => ({ accessToken: 'test-token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), authMethod: 'social', provider: 'kiro' }),
      },
      service: { balance: async () => ({ limit: 0, used: 0 }), cachedBalance: () => null },
      credentialIdOf: () => 1,
      watch: () => () => {},
      env: { ...process.env, COSYEE_KIROCLI: process.execPath },
    },
    createAppTools: wrappedTools,
    database: path.join(root, 'engine.sqlite'),
  } as unknown as LocalDualOptions);

  const table = {
    claude: {} as any, codex: {} as any, pi: {} as any,
    agy: {} as any, codebuddy: {} as any, dsh: {} as any, kirocli: {} as any,
  } as Record<EngineKey, GenericDelegateBackend>;
  const unbind = await bindLocalDelegates(runtime.registry, table, {
    owns: () => true,
    readId: async () => null,
    claude: {
      apiConfigFor: () => null,
      accountLabel: (id: string) => id,
      subagentAccountId: () => ACCOUNT_IDS.claude,
      claudeGeneration: () => 1,
      useAccount: () => ({ release() {} }),
    },
  });
  cleanups.push(async () => {
    try { unbind(); } catch { /* ignore */ }
    await runtime.dispose().catch(() => {});
  });
  return { root, work, dirs, claudeCmd: assets.claudeCmd, codexCmd: assets.codexCmd, runtime, table, unbind, runs };
}

async function disposeHarness(h: Harness) {
  try { h.unbind(); } catch { /* ignore */ }
  await h.runtime.dispose().catch(() => {});
}

async function runDelegateCapture(h: Harness, engine: EngineKey, file: string, opts: { prompt?: string; expectedCount?: number } = {}) {
  process.env.DDIRECT_OUT = file;
  const ac = new AbortController();
  const task = h.table[engine].run({
    cwd: h.work,
    prompt: opts.prompt ?? ('delegate ' + engine),
    routeAccountId: ACCOUNT_IDS[engine],
    parentSessionId: 'test-parent',
    taskId: 'dlg_' + engine + '_' + randomUUID().slice(0, 8),
    signal: ac.signal,
  }).catch((e: unknown) => e);
  const count = opts.expectedCount ?? (engine === 'claude' ? 1 : 2);
  const rows = await waitSpawnRecords(file, count);
  const rec = rows[count - 1];
  ac.abort();
  await Promise.race([task, sleep(1500)]);
  return rec;
}

async function startMain(h: Harness, engine: 'claude' | 'codex' | 'pi' | 'agy', file: string, expectedCount = 1) {
  process.env.DDIRECT_OUT = file;
  const sessionId = randomUUID();
  const context = {
    engine,
    accountId: ACCOUNT_IDS[engine],
    onNativeId() {},
    init: {
      sessionId,
      cwd: h.work,
      isNew: true,
      ...(engine === 'claude' ? { claudePath: h.claudeCmd } : {}),
      ...((engine === 'pi' || engine === 'agy') ? { account: { id: ACCOUNT_IDS[engine], dir: h.dirs[engine] } } : {}),
      config: { model: null, effort: null, permissionMode: 'default' },
    },
  };
  const session = await h.runtime.open(context as never);
  await session.warm();
  const rows = await waitSpawnRecords(file, expectedCount);
  return { session, sessionId, rec: rows[rows.length - 1] };
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_RESTORE_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_RESTORE_KEYS) delete process.env[k];
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch { /* ignore */ }
  }
  vi.unstubAllEnvs();
  for (const k of ENV_RESTORE_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetProxyEnvForTest();
  resetProxyRuntimeForTest();
  resetChildRegistry();
});

describe('新引擎委派直连', () => {
  it('1. 七家委派：直连开、直连关、代理关闭环境与 main 一致', async () => {
    for (const engine of ENGINE_LIST) {
      for (const scenario of ['direct-on', 'direct-off', 'proxy-off'] as const) {
        const h = await makeHarness();
        try {
          setScenario(scenario === 'proxy-off' ? null : scenario === 'direct-on' ? [engine] : []);
          const file = path.join(h.runs, `g1-${engine}-${scenario}.jsonl`);
          const rec = await runDelegateCapture(h, engine, file);
          if (scenario === 'direct-on') {
            assertDirectEnv(rec, { claudeSettings: engine === 'claude' });
          } else if (scenario === 'direct-off') {
            assertProxiedEnv(rec, PROXY_PORT, { claudeSettings: engine === 'claude' });
          } else {
            assertProxyOffEnv(rec);
          }
        } finally {
          await disposeHarness(h);
        }
      }
    }
  }, 240000);

  it('2. 主会话在同后端勾了直连时仍带全部代理变量', async () => {
    for (const engine of ['claude', 'codex', 'pi', 'agy'] as const) {
      const h = await makeHarness();
      try {
        setScenario(ENGINE_LIST as unknown as EngineKey[]);
        const file = path.join(h.runs, `g2-main-${engine}.jsonl`);
        const { session, sessionId, rec } = await startMain(h, engine, file);
        assertProxiedEnv(rec, PROXY_PORT, { claudeSettings: engine === 'claude' });
        await h.runtime.release(sessionId, session);
      } finally {
        await disposeHarness(h);
      }
    }
  }, 180000);

  it('3. 标记不泄漏：子进程回调、委派结束、工具调用启动主会话均走代理，Codex 池复用标记正确', async () => {
    const h = await makeHarness();
    initChildRegistry(path.join(h.root, 'state'));
    try {
      setScenario(['codex', 'claude']);
      const file = path.join(h.runs, 'g3-leak.jsonl');
      process.env.DDIRECT_OUT = file;

      // 3a: 在直连 Codex 委派池进程的事件回调（onUpdate）里启动 Codex 主会话
      let callbackMain: Promise<{ rec: any; session: any; sessionId: string }> | undefined;
      const mainFileCb = path.join(h.runs, 'g3-main-cb.jsonl');
      const r1 = await h.table.codex.run({
        cwd: h.work, prompt: 'first-direct', routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p1', taskId: 'dlg_leak_1', signal: AbortSignal.timeout(15000),
        onUpdate: () => {
          if (!callbackMain) {
            callbackMain = startMain(h, 'codex', mainFileCb, 1);
          }
        },
      });
      expect(r1.response).toContain('echo:first-direct');
      expect(callbackMain).toBeTruthy();
      const cbRes = await callbackMain!;
      assertProxiedEnv(cbRes.rec, PROXY_PORT);
      await h.runtime.release(cbRes.sessionId, cbRes.session);

      // 3b: 委派结束后触发的主会话启动仍带全部代理
      const mainFileAfter = path.join(h.runs, 'g3-main-after.jsonl');
      const afterRes = await startMain(h, 'codex', mainFileAfter, 1);
      assertProxiedEnv(afterRes.rec, PROXY_PORT);
      await h.runtime.release(afterRes.sessionId, afterRes.session);

      // 3c: 委派工具调用（registry.callTool）内间接启动主会话仍带全部代理
      const mainFileTool = path.join(h.runs, 'g3-main-tool.jsonl');
      const { withDirectScope } = await import('./directScope.js');
      let toolMainRec: any;
      await withDirectScope({ origin: 'delegate', backend: 'codex' }, async () => {
        // 通过运行时 callTool 触发主会话启动（验证 assemble.ts 的 callTool 切断了 directScope）
        const toolH = await makeHarness({
          onToolCall: async () => {
            const res = await startMain(toolH, 'codex', mainFileTool, 1);
            toolMainRec = res.rec;
            await toolH.runtime.release(res.sessionId, res.session);
          },
        });
        try {
          await (toolH.runtime.registry as any).options.callTool({
            sessionId: 'nonexistent', name: 'dummy', input: {}, callId: 'c1',
          }, { signal: AbortSignal.timeout(10000) }).catch(() => {});
        } finally {
          await disposeHarness(toolH);
        }
      });
      expect(toolMainRec).toBeTruthy();
      assertProxiedEnv(toolMainRec, PROXY_PORT);

      // 3d: Codex 第二个委派复用第一个委派启动的池进程，环境与登记标记都保持 direct=true
      process.env.DDIRECT_OUT = file;
      const beforeSpawns = spawnRecords(file).length;
      const pid1 = readRecords(file).filter(r => r.kind === 'thread/start').at(-1)?.pid;
      const r2 = await h.table.codex.run({
        cwd: h.work, prompt: 'second-direct', routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p1', taskId: 'dlg_leak_2', signal: AbortSignal.timeout(15000),
      });
      expect(r2.response).toContain('echo:second-direct');
      const pid2 = readRecords(file).filter(r => r.kind === 'thread/start').at(-1)?.pid;
      expect(pid2).toBe(pid1);
      expect(spawnRecords(file).length).toBe(beforeSpawns);
      const spawn1 = spawnRecords(file).find(r => r.pid === pid1);
      assertDirectEnv(spawn1);
      const childrenDir = path.join(h.root, 'state', 'children');
      const entries = fs.readdirSync(childrenDir).filter(f => f.endsWith('.jsonl'))
        .flatMap(f => fs.readFileSync(path.join(childrenDir, f), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)));
      const rec1 = entries.find(e => e.pid === pid1 || e.pid === spawn1?.ppid);
      expect(rec1?.backend).toBe('codex');
      expect(rec1?.direct).toBe(true);
    } finally {
      await disposeHarness(h);
    }
  }, 120000);

  it('4. Codex 池：切换后空闲退、忙进程跑完退且新任务用新环境、并发不混用、切他家不动、主会话不受影响、启动途中切换不复用', async () => {
    const h = await makeHarness();
    try {
      // 4a & 4c & 4d: 空闲委派 + 主会话 + 切其他后端不动 + 切 codex 空闲立即退
      setScenario([]);
      const file = path.join(h.runs, 'g4-codex.jsonl');
      process.env.DDIRECT_OUT = file;

      const main = await startMain(h, 'codex', path.join(h.runs, 'g4-main.jsonl'), 1);
      const mainPid = main.rec.pid;
      expect(alive(mainPid)).toBe(true);

      process.env.DDIRECT_OUT = file;
      const r1 = await h.table.codex.run({
        cwd: h.work, prompt: 'idle-test', routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p1', taskId: 'dlg_c1', signal: AbortSignal.timeout(15000),
      });
      expect(r1.response).toContain('echo:idle-test');
      const idlePid = readRecords(file).filter(r => r.kind === 'thread/start').at(-1)?.pid;
      expect(alive(idlePid)).toBe(true);

      // 只切换其他后端（pi）：Codex 空闲进程不动
      setProxyRuntime({ directBackends: ['pi'] });
      await sleep(200);
      expect(alive(idlePid)).toBe(true);
      expect(alive(mainPid)).toBe(true);

      // 切换 codex 为直连：空闲进程立即退出，主会话不受影响
      setProxyRuntime({ directBackends: ['pi', 'codex'] });
      await waitUntil(() => !alive(idlePid), 8000, '空闲 Codex 委派进程退出');
      expect(alive(mainPid)).toBe(true);

      // 新任务拿到新环境（直连）
      const r2 = await h.table.codex.run({
        cwd: h.work, prompt: 'after-toggle', routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p1', taskId: 'dlg_c2', signal: AbortSignal.timeout(15000),
      });
      expect(r2.response).toContain('echo:after-toggle');
      const directPid = readRecords(file).filter(r => r.kind === 'thread/start').at(-1)?.pid;
      expect(directPid).not.toBe(idlePid);
      assertDirectEnv(spawnRecords(file).find(r => r.pid === directPid));

      // 4b: 忙进程不中断、跑完后退出；期间新任务拿新环境（代理），并发不混用
      const holdGate = path.join(h.root, 'busy.gate');
      const busyRun = h.table.codex.run({
        cwd: h.work, prompt: `HOLD:${holdGate}`, routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p1', taskId: 'dlg_busy', signal: AbortSignal.timeout(20000),
      });
      await waitUntil(() => readRecords(file).some(r => r.kind === 'turn-hold' && r.gate === holdGate), 10000, 'busy turn hold');
      // 忙时切回非直连
      setProxyRuntime({ directBackends: [] });
      await sleep(200);
      expect(alive(directPid)).toBe(true); // 忙进程不中断

      // 并发新任务必须起新进程并拿到代理环境，不混用旧直连进程
      const concurrentRun = await h.table.codex.run({
        cwd: h.work, prompt: 'concurrent-proxied', routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p1', taskId: 'dlg_conc', signal: AbortSignal.timeout(15000),
      });
      expect(concurrentRun.response).toContain('echo:concurrent-proxied');
      const concPid = readRecords(file).filter(r => r.kind === 'thread/start').at(-1)?.pid;
      expect(concPid).not.toBe(directPid);
      assertProxiedEnv(spawnRecords(file).find(r => r.pid === concPid), PROXY_PORT);
      expect(alive(directPid)).toBe(true); // 旧忙进程仍在等 gate

      // 放行旧忙进程，跑完后自动退出
      fs.writeFileSync(holdGate, 'go');
      const busyRes = await busyRun;
      expect(busyRes.response).toContain('echo:HOLD:');
      await waitUntil(() => !alive(directPid), 8000, '忙 Codex 进程跑完后退出');

      // 4e: 启动途中切换直连设置，正在启动的进程不被新任务复用
      const initGate = path.join(h.root, 'init.gate');
      // 先清空当前空闲进程（切到直连）
      setProxyRuntime({ directBackends: ['codex'] });
      await waitUntil(() => !alive(concPid), 8000, '旧非直连进程退出');

      process.env.DDIRECT_CODEX_INIT_GATE = initGate;
      const midStartRun = h.table.codex.run({
        cwd: h.work, prompt: 'mid-start-1', routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p1', taskId: 'dlg_mid1', signal: AbortSignal.timeout(20000),
      });
      await waitUntil(() => readRecords(file).some(r => r.kind === 'init-wait' && r.gate === initGate), 10000, 'codex init-wait');
      const midPid = readRecords(file).find(r => r.kind === 'init-wait' && r.gate === initGate)!.pid;

      // 在握手未完成时切换为非直连，并去掉 initGate 让新任务正常启动
      delete process.env.DDIRECT_CODEX_INIT_GATE;
      setProxyRuntime({ directBackends: [] });

      const afterMidRun = await h.table.codex.run({
        cwd: h.work, prompt: 'mid-start-2', routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p1', taskId: 'dlg_mid2', signal: AbortSignal.timeout(15000),
      });
      expect(afterMidRun.response).toContain('echo:mid-start-2');
      const afterMidPid = readRecords(file).filter(r => r.kind === 'thread/start').at(-1)?.pid;
      expect(afterMidPid).not.toBe(midPid);
      assertProxiedEnv(spawnRecords(file).find(r => r.pid === afterMidPid), PROXY_PORT);

      // 放行启动途中的进程，跑完后退出
      fs.writeFileSync(initGate, 'go');
      const midRes = await midStartRun;
      expect(midRes.response).toContain('echo:mid-start-1');
      await waitUntil(() => !alive(midPid), 8000, '启动途中切换的旧进程跑完退出');

      expect(alive(mainPid)).toBe(true);
      await h.runtime.release(main.sessionId, main.session);
    } finally {
      await disposeHarness(h);
    }
  }, 150000);

  it('5. 端口变化与直连域名收紧时，直连委派不被停，非直连委派和主会话照旧被停', async () => {
    const h = await makeHarness();
    try {
      // 场景 A：端口变化
      setScenario(['codex', 'agy'], { extra: { directDomains: [...DEFAULT_DIRECT_DOMAINS, 'keep.example.com'] } });
      const fileDirect = path.join(h.runs, 'g5-direct.jsonl');
      process.env.DDIRECT_OUT = fileDirect;
      const acAgy = new AbortController();
      const agyTask = h.table.agy.run({
        cwd: h.work, prompt: 'hold-direct', routeAccountId: ACCOUNT_IDS.agy,
        parentSessionId: 'p1', taskId: 'dlg_w1', signal: acAgy.signal,
      }).catch((e: unknown) => e);
      const agyRows = await waitSpawnRecords(fileDirect, 2);
      const directAgyPid = agyRows[1].pid;

      // 非直连委派（dsh）
      const fileNonDirect = path.join(h.runs, 'g5-nondirect.jsonl');
      process.env.DDIRECT_OUT = fileNonDirect;
      const acDsh = new AbortController();
      const dshTask = h.table.dsh.run({
        cwd: h.work, prompt: 'hold-nondirect', routeAccountId: ACCOUNT_IDS.dsh,
        parentSessionId: 'p1', taskId: 'dlg_w2', signal: acDsh.signal,
      }).catch((e: unknown) => e);
      const dshRows = await waitSpawnRecords(fileNonDirect, 2);
      const nonDirectDshPid = dshRows[1].pid;

      // 主会话（agy，即使 agy 在 directBackends 里）
      const mainAgy = await startMain(h, 'agy', path.join(h.runs, 'g5-main.jsonl'), 1);
      const mainAgyPid = mainAgy.rec.pid;

      // 触发端口变化
      setProxyRuntime({ gatewayPort: PROXY_PORT_2 });
      await waitUntil(() => !alive(nonDirectDshPid) && !alive(mainAgyPid), 10000, '非直连与主会话被端口变化回收');
      await sleep(300);
      expect(alive(directAgyPid)).toBe(true); // 直连委派存活

      // 再触发直连域名收紧（移除 keep.example.com），另起一个非直连主会话验证
      const mainCodex = await startMain(h, 'codex', path.join(h.runs, 'g5-main-codex.jsonl'), 1);
      const mainCodexPid = mainCodex.rec.pid;
      setProxyRuntime({ directDomains: [...DEFAULT_DIRECT_DOMAINS] });
      await waitUntil(() => !alive(mainCodexPid), 10000, '主会话被直连域名收紧回收');
      await sleep(300);
      expect(alive(directAgyPid)).toBe(true); // 直连委派仍存活

      acAgy.abort();
      acDsh.abort();
      await Promise.all([
        Promise.race([agyTask, sleep(2000)]),
        Promise.race([dshTask, sleep(2000)]),
        h.runtime.release(mainAgy.sessionId, mainAgy.session).catch(() => {}),
        h.runtime.release(mainCodex.sessionId, mainCodex.session).catch(() => {}),
      ]);
    } finally {
      await disposeHarness(h);
    }
  }, 120000);

  it('6. 登记的 direct 标记正确，泄漏监视器对直连委派不报、对非直连委派报', async () => {
    const h = await makeHarness();
    initChildRegistry(path.join(h.root, 'state'));
    try {
      setScenario(['agy']);
      const fileDirect = path.join(h.runs, 'g6-direct.jsonl');
      const directRec = await runDelegateCapture(h, 'agy', fileDirect);
      const fileNonDirect = path.join(h.runs, 'g6-nondirect.jsonl');
      const nonDirectRec = await runDelegateCapture(h, 'dsh', fileNonDirect);
      const main = await startMain(h, 'agy', path.join(h.runs, 'g6-main.jsonl'), 1);
      const mainPid = main.rec.pid;
      await h.runtime.release(main.sessionId, main.session);

      const childrenDir = path.join(h.root, 'state', 'children');
      const journalFile = path.join(childrenDir, fs.readdirSync(childrenDir).find(f => f.endsWith('.jsonl'))!);
      const entries = fs.readFileSync(journalFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
      const directEntry = entries.find(e => e.pid === directRec.pid);
      const nonDirectEntry = entries.find(e => e.pid === nonDirectRec.pid);
      const mainEntry = entries.find(e => e.pid === mainPid);
      expect(directEntry).toMatchObject({ backend: 'agy', direct: true });
      expect(nonDirectEntry).toMatchObject({ backend: 'dsh', direct: false });
      expect(mainEntry).toMatchObject({ backend: 'agy', direct: false });

      // 经真实 Journal + Tree + leaks 核对泄漏监视器判定
      const now = Date.now();
      const procs = [
        { pid: process.pid, ppid: 1, name: 'node', startTime: now - 10000 },
        { pid: directRec.pid, ppid: process.pid, name: 'node', startTime: directEntry.recordedAt },
        { pid: nonDirectRec.pid, ppid: process.pid, name: 'node', startTime: nonDirectEntry.recordedAt },
        { pid: mainPid, ppid: process.pid, name: 'node', startTime: mainEntry.recordedAt },
      ];
      const journal = new Journal(journalFile);
      const roots = journal.roots(procs);
      const tree = new Tree().update(procs, roots);
      const found = leaks({
        procs,
        listens: [],
        conns: [
          { pid: directRec.pid, localAddress: '127.0.0.1', localPort: 40001, remoteAddress: '93.184.216.34', remotePort: 443, state: 'ESTABLISHED' },
          { pid: nonDirectRec.pid, localAddress: '127.0.0.1', localPort: 40002, remoteAddress: '93.184.216.34', remotePort: 443, state: 'ESTABLISHED' },
          { pid: mainPid, localAddress: '127.0.0.1', localPort: 40003, remoteAddress: '93.184.216.34', remotePort: 443, state: 'ESTABLISHED' },
        ],
      }, tree, {
        matcher: createDirectMatcher(DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS),
        direct: [], kernel: [], upstream: [], port: PROXY_PORT,
      }, now);
      expect(found.some(e => e.pid === directRec.pid)).toBe(false);
      expect(found.some(e => e.pid === nonDirectRec.pid)).toBe(true);
      expect(found.some(e => e.pid === mainPid)).toBe(true);
    } finally {
      await disposeHarness(h);
    }
  }, 120000);

  it('7. 文本服务：Codex 与四家 ACP 直连生效；反向：Claude、Pi 文本仍带代理且注册变化监视', async () => {
    // 7a: Codex、Agy、CodeBuddy、DSH、KiroCLI 文本直连生效
    for (const engine of ['codex', 'agy', 'codebuddy', 'dsh', 'kirocli'] as const) {
      const h = await makeHarness();
      try {
        setScenario([engine]);
        const file = path.join(h.runs, `g7-text-${engine}.jsonl`);
        process.env.DDIRECT_OUT = file;
        const factory = createEngineRunnerFactory({
          registry: h.runtime.registry, cwd: h.work,
          candidates: route => route.backend === engine ? [ACCOUNT_IDS[engine]] : [],
          accountKind: () => 'subscription',
        });
        const runner = factory.create({ backend: engine, group: GROUPS[engine], model: null, effort: null }, { rawMessage: true });
        const ac = new AbortController();
        const task = runner.run({ lang: 'zh', text: 'hold', signal: ac.signal, onDelta() {} }).catch((e: unknown) => e);
        const rows = await waitSpawnRecords(file, 2);
        assertDirectEnv(rows[1]);
        ac.abort();
        await Promise.race([task, sleep(1200)]);
        runner.dispose();
      } finally {
        await disposeHarness(h);
      }
    }

    // 7b: 反向：直连开时 Claude、Pi 文本子进程仍带全部代理变量，且端口变化时被回收
    for (const engine of ['claude', 'pi'] as const) {
      const h = await makeHarness();
      try {
        setScenario([engine]);
        const file = path.join(h.runs, `g7-reverse-${engine}.jsonl`);
        process.env.DDIRECT_OUT = file;
        const factory = createEngineRunnerFactory({
          registry: h.runtime.registry, cwd: h.work,
          candidates: route => route.backend === engine ? [ACCOUNT_IDS[engine]] : [],
          accountKind: () => 'subscription',
        });
        const runner = factory.create({ backend: engine, group: GROUPS[engine], model: null, effort: null }, { rawMessage: true });
        await runner.ready;
        const rows = spawnRecords(file);
        const target = rows[rows.length - 1];
        expect(target, `${engine} 文本应已拉起常驻进程`).toBeTruthy();
        assertProxiedEnv(target, PROXY_PORT, { claudeSettings: engine === 'claude' });
        expect(alive(target.pid)).toBe(true);
        const ac = new AbortController();
        const task = runner.run({ lang: 'zh', text: 'hold', signal: ac.signal, onDelta() {} }).catch((e: unknown) => e);
        setProxyRuntime({ gatewayPort: PROXY_PORT_2 });
        await waitUntil(() => !alive(target.pid), 10000, `${engine} 文本进程应被 watchProxyChild 回收`);
        ac.abort();
        await Promise.race([task, sleep(1200)]);
        runner.dispose();
      } finally {
        await disposeHarness(h);
      }
    }
  }, 240000);

  it('8. 真实 automation 入口：Codex 和 Agy 均拿到直连环境', async () => {
    for (const engine of ['codex', 'agy'] as const) {
      const h = await makeHarness();
      try {
        setScenario([engine]);
        const file = path.join(h.runs, `g8-auto-${engine}.jsonl`);
        process.env.DDIRECT_OUT = file;
        process.env.DDIRECT_ACP_REPLY = '1';
        const runScheduled = createScheduledAgent({
          engine: { registry: h.runtime.registry, toolkitCommand: 'cosyee-toolkit' },
          supports: () => true,
          owns: () => false,
        });
        const res = await runScheduled({
          kind: 'agent',
          backend: engine,
          account: ACCOUNT_IDS[engine],
          cwd: h.work,
          prompt: 'scheduled ' + engine,
          session: 'new',
        }, {
          id: 'run-' + engine,
          taskName: 'direct-auto-' + engine,
          number: 1,
          signal: AbortSignal.timeout(20000),
          onSession() {},
        });
        expect(res.status).toBe('ok');
        const rows = spawnRecords(file);
        expect(rows.length).toBeGreaterThanOrEqual(1);
        assertDirectEnv(rows[rows.length - 1]);
      } finally {
        await disposeHarness(h);
      }
    }
  }, 120000);

  it('9. 用户自定义 GIT_SSH_COMMAND 在直连时保留，本服务注入的被删', async () => {
    const h = await makeHarness();
    try {
      const customSsh = 'ssh -i /custom/key -o IdentitiesOnly=yes';
      setScenario(['codex', 'agy'], { customSsh });
      const fileCustom = path.join(h.runs, 'g9-custom.jsonl');
      const recCustom = await runDelegateCapture(h, 'agy', fileCustom);
      assertDirectEnv(recCustom, { customSsh });

      setScenario(['codex', 'agy']);
      const fileInjected = path.join(h.runs, 'g9-injected.jsonl');
      const recInjected = await runDelegateCapture(h, 'codex', fileInjected);
      assertDirectEnv(recInjected);
    } finally {
      await disposeHarness(h);
    }
  }, 120000);

  it('10. 非直连的 Agy、DSH、Kiro、Pi 委派因代理变化被回收时，明确报错退出不一直等待', async () => {
    for (const engine of ['agy', 'dsh', 'kirocli', 'pi'] as const) {
      const h = await makeHarness();
      try {
        setScenario([]);
        const file = path.join(h.runs, `g10-kill-${engine}.jsonl`);
        process.env.DDIRECT_OUT = file;
        const ac = new AbortController();
        const runPromise = h.table[engine].run({
          cwd: h.work,
          prompt: 'hold',
          routeAccountId: ACCOUNT_IDS[engine],
          parentSessionId: 'p1',
          taskId: 'dlg_kill_' + engine,
          signal: ac.signal,
        });
        const rows = await waitSpawnRecords(file, 2);
        const pid = rows[1].pid;
        expect(alive(pid)).toBe(true);

        // 触发端口变化让 watchProxyChild 回收子进程
        setProxyRuntime({ gatewayPort: PROXY_PORT_2 });
        const settled = await Promise.race([
          runPromise.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error })),
          sleep(12000).then(() => ({ ok: 'timeout' as const })),
        ]);
        ac.abort();
        expect(settled.ok, `${engine} 被代理变化回收后不能一直等待`).toBe(false);
        expect(String((settled as { error: unknown }).error)).toBeTruthy();
      } finally {
        await disposeHarness(h);
      }
    }
  }, 180000);

  it('11a. Codex 探测隔离（委派先探测 → 主会话后探测）：主会话探测与对话均带代理且不复用委派直连探测进程', async () => {
    const h = await makeHarness();
    let offsetMs = 0;
    const realNow = Date.now;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    try {
      setScenario(['codex']);
      const dlgFile = path.join(h.runs, 'g11a-delegate.jsonl');
      process.env.DDIRECT_OUT = dlgFile;
      const r1 = await h.table.codex.run({
        cwd: h.work,
        prompt: 'probe-first-delegate',
        routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p11a',
        taskId: 'dlg_11a',
        signal: AbortSignal.timeout(15000),
      });
      expect(r1.response).toBeTruthy();
      const dlgRows = await waitSpawnRecords(dlgFile, 2);
      const dlgProbe = dlgRows[0];
      const dlgWorker = dlgRows[1];
      assertDirectEnv(dlgProbe);
      assertDirectEnv(dlgWorker);
      expect(alive(dlgProbe.pid)).toBe(true);

      // 推进时钟绕过 driver 60s catalog 缓存，确保主会话侧真正触发第二次模型探测
      offsetMs += 65_000;
      const mainProbeFile = path.join(h.runs, 'g11a-main-probe.jsonl');
      process.env.DDIRECT_OUT = mainProbeFile;
      const codexEngine = await h.runtime.registry.get('codex');
      const models = await codexEngine.models({
        account: { machine: 'local', type: 'codex', accountId: ACCOUNT_IDS.codex },
      });
      expect(models.length).toBeGreaterThan(0);
      const mainProbeRows = spawnRecords(mainProbeFile);
      expect(mainProbeRows.length, '主会话探测不得复用委派的直连探测进程').toBeGreaterThanOrEqual(1);
      const mainProbe = mainProbeRows[mainProbeRows.length - 1];
      expect(mainProbe.pid).not.toBe(dlgProbe.pid);
      assertProxiedEnv(mainProbe, PROXY_PORT);

      // 主会话对话进程也必须带全部代理变量
      const mainChatFile = path.join(h.runs, 'g11a-main-chat.jsonl');
      const main = await startMain(h, 'codex', mainChatFile, 1);
      assertProxiedEnv(main.rec, PROXY_PORT);
      await h.runtime.release(main.sessionId, main.session);

      // 主会话探测进程挂有 watchProxyChild，端口变化时会被回收，而委派直连探测进程不受影响
      setProxyRuntime({ gatewayPort: PROXY_PORT_2 });
      await waitUntil(() => !alive(mainProbe.pid), 8000, '主会话探测进程应挂 watchProxyChild 并在端口变化时回收');
      expect(alive(dlgProbe.pid)).toBe(true);
    } finally {
      nowSpy.mockRestore();
      await disposeHarness(h);
    }
  }, 120000);

  it('11b. Codex 探测隔离（主会话先探测 → 委派后探测）：主会话探测走代理，委派探测为直连', async () => {
    const h = await makeHarness();
    let offsetMs = 0;
    const realNow = Date.now;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    try {
      setScenario(['codex']);
      const mainProbeFile = path.join(h.runs, 'g11b-main-probe.jsonl');
      process.env.DDIRECT_OUT = mainProbeFile;
      const codexEngine = await h.runtime.registry.get('codex');
      const models = await codexEngine.models({
        account: { machine: 'local', type: 'codex', accountId: ACCOUNT_IDS.codex },
      });
      expect(models.length).toBeGreaterThan(0);
      const mainProbeRows = spawnRecords(mainProbeFile);
      expect(mainProbeRows.length).toBeGreaterThanOrEqual(1);
      const mainProbe = mainProbeRows[mainProbeRows.length - 1];
      assertProxiedEnv(mainProbe, PROXY_PORT);
      expect(alive(mainProbe.pid)).toBe(true);

      // 推进时钟绕过 60s catalog 缓存，再由委派触发第二次模型探测
      offsetMs += 65_000;
      const dlgFile = path.join(h.runs, 'g11b-delegate.jsonl');
      process.env.DDIRECT_OUT = dlgFile;
      const r1 = await h.table.codex.run({
        cwd: h.work,
        prompt: 'probe-second-delegate',
        routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p11b',
        taskId: 'dlg_11b',
        signal: AbortSignal.timeout(15000),
      });
      expect(r1.response).toBeTruthy();
      const dlgRows = await waitSpawnRecords(dlgFile, 2);
      const dlgProbe = dlgRows[0];
      const dlgWorker = dlgRows[1];
      expect(dlgProbe.pid).not.toBe(mainProbe.pid);
      assertDirectEnv(dlgProbe);
      assertDirectEnv(dlgWorker);
      expect(alive(mainProbe.pid)).toBe(true);
    } finally {
      nowSpy.mockRestore();
      await disposeHarness(h);
    }
  }, 120000);

  it('11c. 关掉直连后，空闲的直连探测进程退出，非直连的探测进程和主会话进程还在', async () => {
    const h = await makeHarness();
    let offsetMs = 0;
    const realNow = Date.now;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    try {
      setScenario(['codex']);
      const dlgFile = path.join(h.runs, 'g11c-delegate.jsonl');
      process.env.DDIRECT_OUT = dlgFile;
      const r1 = await h.table.codex.run({
        cwd: h.work,
        prompt: 'probe-retire-delegate',
        routeAccountId: ACCOUNT_IDS.codex,
        parentSessionId: 'p11c',
        taskId: 'dlg_11c',
        signal: AbortSignal.timeout(15000),
      });
      expect(r1.response).toBeTruthy();
      const dlgRows = await waitSpawnRecords(dlgFile, 2);
      const dlgProbePid = dlgRows[0].pid;
      expect(alive(dlgProbePid)).toBe(true);

      offsetMs += 65_000;
      const mainProbeFile = path.join(h.runs, 'g11c-main-probe.jsonl');
      process.env.DDIRECT_OUT = mainProbeFile;
      const codexEngine = await h.runtime.registry.get('codex');
      await codexEngine.models({
        account: { machine: 'local', type: 'codex', accountId: ACCOUNT_IDS.codex },
      });
      const mainProbeRows = spawnRecords(mainProbeFile);
      expect(mainProbeRows.length).toBeGreaterThanOrEqual(1);
      const mainProbePid = mainProbeRows[mainProbeRows.length - 1].pid;
      expect(mainProbePid).not.toBe(dlgProbePid);
      expect(alive(mainProbePid)).toBe(true);

      const mainChatFile = path.join(h.runs, 'g11c-main-chat.jsonl');
      const main = await startMain(h, 'codex', mainChatFile, 1);
      const mainChatPid = main.rec.pid;
      expect(alive(mainChatPid)).toBe(true);

      // 关闭直连开关：空闲直连探测进程退出，非直连探测进程与主会话进程保持存活
      setScenario([]);
      await waitUntil(() => !alive(dlgProbePid), 8000, '关掉直连后空闲的直连探测进程应退出');
      await sleep(500);
      expect(alive(mainProbePid), '非直连的探测进程不受影响').toBe(true);
      expect(alive(mainChatPid), '主会话进程不受影响').toBe(true);

      await h.runtime.release(main.sessionId, main.session);
    } finally {
      nowSpy.mockRestore();
      await disposeHarness(h);
    }
  }, 120000);

  it('12. CodexPool 分组键含 direct：不触发 retire 时同池在直连与非直连上下文各取一次互不复用', async () => {
    const h = await makeHarness();
    const spawn = localSpawn({} as LocalDualOptions, () => undefined, undefined, 'codex');
    const pool = new CodexPool(
      {
        machine: 'local',
        platform: process.platform,
        workDir: h.work,
        spawn,
        host: {} as never,
        fetch: async () => { throw new Error('no fetch'); },
        log: async () => {},
      },
      { command: h.codexCmd, version: '0.179.0' },
      60000,
      () => resolveSpawnDirect('codex').direct,
    );
    try {
      setScenario(['codex']);
      const file = path.join(h.runs, 'g12-pool-key.jsonl');
      process.env.DDIRECT_OUT = file;
      const account = { accountId: ACCOUNT_IDS.codex, home: h.dirs.codex, env: {} };

      // 直连上下文取一次并归还（不触发 retire，进程空闲留在池中）
      const leaseDirect = await withDirectScope({ origin: 'delegate', backend: 'codex' }, () =>
        pool.acquire(account, h.work, 'probe'));
      await leaseDirect.release();
      const rows1 = await waitSpawnRecords(file, 1);
      assertDirectEnv(rows1[0]);
      expect(alive(rows1[0].pid)).toBe(true);

      // 非直连上下文在同一个池、同账号、同目录再取一次：不得复用直连进程
      const leaseProxied = await withoutDirectScope(() =>
        pool.acquire(account, h.work, 'probe'));
      await leaseProxied.release();
      const rows2 = await waitSpawnRecords(file, 2);
      expect(rows2[1].pid).not.toBe(rows1[0].pid);
      assertProxiedEnv(rows2[1], PROXY_PORT);
    } finally {
      await pool.release();
      await disposeHarness(h);
    }
  }, 60000);
});
