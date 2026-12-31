// 取消集成测试：真实 createLocalDualRuntime -> GenericDelegateBackend -> 真实适配器 -> 假 CLI。
// 只通过 DelegateJobs.callTool / stopByToolUse 走正式入口；假 CLI 在 hang-init / hang-prompt 下不回应初始化或 prompt，也忽略取消请求。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createLocalDualRuntime, type LocalDualOptions, type LocalDualRuntime } from './assemble.js';
import { bindLocalDelegates } from './bindLocalDelegates.js';
import { createAppTools } from './appTools.js';
import { abortCodexDelegate, createCodexDriver } from '../adapters/codex/driver.js';
import { testDriverStart } from '../testing/specFixture.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import { currentStartSignal } from '../shared/startScope.js';
import { spawnHost } from '../runtime/process.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import type { DelegateCtx } from '../../delegate/jobTypes.js';
import { WorkspaceLimiter } from '../../delegate/limiter.js';
import type { RouteDeps } from '../../delegate/routes.js';
import { SqliteSchedulerPersist } from '../../scheduler/db.js';
import { Scheduler } from '../../scheduler/engine.js';
import { ScheduleService } from '../../scheduler/tasks.js';
import { createScheduledAgent } from './automation.js';

type Backend = 'pi' | 'codex' | 'codebuddy';
const ACCOUNT_IDS: Record<Backend | 'claude', string> = { claude: 'cancl', pi: 'cancpi', codex: 'canx', codebuddy: 'cancb' };
const PROMPT = 'CANCELPROBE-PROMPT-UNIQUE';

const traceRows = (file: string): any[] => {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
};
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
};
async function waitFor(fn: () => boolean, ms = 15000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(20);
  }
  return fn();
}

const PRELUDE = String.raw`
const __cpFs = require('node:fs');
const __cpPath = require('node:path');
const __cpTrace = process.env.CANCELPROBE_TRACE;
const __cpControl = process.env.CANCELPROBE_CONTROL;
const __cpReadMode = () => { try { return __cpFs.readFileSync(__cpControl, 'utf8').trim(); } catch { return process.env.CANCELPROBE_MODE || 'normal'; } };
const __cpMode0 = __cpReadMode();
const __cpLog = obj => {
  if (!__cpTrace) return;
  try {
    __cpFs.mkdirSync(__cpPath.dirname(__cpTrace), { recursive: true });
    __cpFs.appendFileSync(__cpTrace, JSON.stringify({ ...obj, pid: process.pid, ts: Date.now() }) + '\n');
  } catch {}
};
__cpLog({ kind: 'spawn', stream: STREAM, argv: process.argv.slice(2), mode: __cpMode0 });
`;

const acpSource = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { process.stdout.write('1.0.0\n'); process.exit(0); }
${PRELUDE.replace('STREAM', "'acp'")}
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const sendResult = (id, result) => send({ id, result });
let seq = 0, sid = 'acp-' + process.pid;
const modelList = value => [{ modelId: value, name: 'Probe model', description: 'Probe model', _meta: { effortOptions: [{ value: 'low' }] } }];
const configOptions = value => [
  { id: 'model', currentValue: value, options: modelList(value).map(m => ({ value: m.modelId, name: m.name, description: m.description, _meta: m._meta })) },
];
const sessionResult = (id, value = 'probe-model') => ({
  sessionId: id,
  models: { currentModelId: value, availableModels: modelList(value) },
  configOptions: configOptions(value),
  modes: { availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'cosyee-delegate' }] },
});
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (!m || m.id == null || !m.method) {
    if (m && m.method === 'session/cancel') return;
    return;
  }
  const method = m.method, p = m.params || {};
  const promptText = method === 'session/prompt' ? (p.prompt || []).map(x => x && x.text || '').join('') : undefined;
  __cpLog({ kind: 'in', stream: 'acp', method, id: m.id, prompt: method === 'session/prompt', text: promptText });
  if (__cpMode0 === 'hang-init' && (method === 'initialize' || method === 'session/new')) return;
  if (__cpMode0 === 'hang-prompt' && (method === 'session/prompt' || method === 'session/cancel')) return;
  if (method === 'initialize') return sendResult(m.id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: false, sse: false } }, authMethods: [] });
  if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
    if (p.sessionId) sid = p.sessionId; else sid = 'acp-' + process.pid + '-' + (++seq);
    return sendResult(m.id, sessionResult(sid));
  }
  if (method === 'session/set_config_option') return sendResult(m.id, {
    models: { currentModelId: 'probe-model', availableModels: modelList('probe-model') },
    configOptions: configOptions('probe-model').map(o => o.id === p.configId ? { ...o, currentValue: p.value } : o),
  });
  if (method === 'session/set_mode') return sendResult(m.id, { modes: { currentModeId: p.modeId || 'auto', availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'cosyee-delegate' }] } });
  if (method === 'session/set_model') return sendResult(m.id, { models: { currentModelId: p.modelId || 'probe-model', availableModels: modelList(p.modelId || 'probe-model') }, configOptions: configOptions(p.modelId || 'probe-model') });
  if (method === 'session/close') return sendResult(m.id, {});
  if (method === 'session/fork') return sendResult(m.id, { sessionId: sid + '-fork' });
  if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CANCELPROBE-OK' } } } });
    return sendResult(m.id, { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } });
  }
  if (method === 'session/cancel') return;
  return sendResult(m.id, {});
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
${PRELUDE.replace('STREAM', "'codex'")}
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
let threadSeq = 0, turnSeq = 0, currentThread = '';
const sessionDir = path.join(process.env.CODEX_HOME || process.cwd(), 'sessions');
const sessionFileFor = tid => path.join(sessionDir, tid + '.jsonl');
const readTurns = tid => {
  try {
    return fs.readFileSync(sessionFileFor(tid), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
};
const appendTurn = (tid, entry) => {
  try {
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.appendFileSync(sessionFileFor(tid), JSON.stringify(entry) + '\n');
  } catch {}
};
const pendingInterrupt = new Map();
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => { __cpLog({ kind: 'eof', stream: 'codex' }); process.exit(0); });
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (!m || m.id == null) return;
  const method = m.method, params = m.params || {};
  const mode = __cpReadMode();
  let promptText;
  if (method === 'turn/start' || method === 'turn/steer') promptText = (params.input || []).map(x => x && x.text || '').join('');
  __cpLog({ kind: 'in', stream: 'codex', method, id: m.id, threadId: params.threadId, prompt: method === 'turn/start' || method === 'turn/steer', text: promptText });
  const ok = result => send({ id: m.id, result });
  if (__cpMode0 === 'hang-init' && (method === 'initialize' || method === 'thread/start')) return;
  if ((__cpMode0 === 'hang-prompt' || mode === 'hang-prompt') && (method === 'turn/start' || method === 'turn/interrupt')) return;
  if (method === 'initialize') return ok({ userAgent: 'codex/0.179.0' });
  if (method === 'config/read') return ok({ config: { mcp_servers: {} } });
  if (method === 'model/list') return ok({ data: [{ model: 'gpt-probe', displayName: 'Probe', isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: null, inputModalities: ['text'] }] });
  if (method === 'thread/start') {
    const tid = 'thread-' + process.pid + '-' + (++threadSeq);
    currentThread = tid;
    try { fs.mkdirSync(sessionDir, { recursive: true }); fs.writeFileSync(sessionFileFor(tid), '', { flag: 'a' }); } catch {}
    return ok({ thread: { id: tid }, model: 'gpt-probe' });
  }
  if (method === 'thread/resume') {
    const tid = params.threadId || ('thread-' + process.pid + '-' + (++threadSeq));
    currentThread = tid;
    const loaded = readTurns(tid);
    __cpLog({ kind: 'resume', stream: 'codex', threadId: tid, loaded });
    return ok({ thread: { id: tid, turns: loaded }, model: 'gpt-probe' });
  }
  if (method === 'mcpServerStatus/list') return ok({ data: [] });
  if (method === 'hooks/list') return ok({ data: [] });
  if (method === 'thread/turns/list') return ok({ data: [] });
  if (method === 'thread/unsubscribe') return ok({});
  if (method === 'thread/inject_items') return ok({});
  if (method === 'turn/interrupt') {
    ok({});
    const entry = pendingInterrupt.get(params.turnId);
    if (entry) {
      pendingInterrupt.delete(params.turnId);
      send({ method: 'turn/completed', params: { threadId: entry.threadId, turn: { id: params.turnId, status: 'interrupted', items: [] } } });
    }
    return;
  }
  if (method === 'turn/start') {
    const text = promptText || '';
    const threadId = params.threadId || currentThread || '';
    if (mode === 'shared-hang' && text.includes('HANG-THIS')) return;
    if (mode === 'shared-hang') {
      const turnId = 'turn-' + process.pid + '-' + (++turnSeq);
      ok({ turn: { id: turnId } });
      setTimeout(() => {
        send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
        __cpLog({ kind: 'output', stream: 'codex', threadId, turnId, text });
        appendTurn(threadId, { id: turnId, status: 'completed', text });
        send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'msg-' + turnSeq, type: 'agentMessage', text: 'CANCELPROBE-OK:' + text.slice(0, 30), status: 'completed' } } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
      }, 900);
      return;
    }
    if (mode === 'delay-2000') {
      const turnId = 'turn-' + process.pid + '-' + (++turnSeq);
      setTimeout(() => {
        ok({ turn: { id: turnId } });
        send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
        __cpLog({ kind: 'tool_call', stream: 'codex', threadId, turnId, text });
        __cpLog({ kind: 'output', stream: 'codex', threadId, turnId, text });
        appendTurn(threadId, { id: turnId, status: 'completed', text });
        send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'msg-' + turnSeq, type: 'agentMessage', text: 'DELAYED-OK:' + text.slice(0, 30), status: 'completed' } } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
      }, 2000);
      return;
    }
    if (mode === 'delay-200') {
      const turnId = 'turn-' + process.pid + '-' + (++turnSeq);
      setTimeout(() => {
        ok({ turn: { id: turnId } });
        send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
        pendingInterrupt.set(turnId, { threadId });
      }, 200);
      return;
    }
    const turnId = 'turn-' + process.pid + '-' + (++turnSeq);
    ok({ turn: { id: turnId } });
    setTimeout(() => {
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
      __cpLog({ kind: 'output', stream: 'codex', threadId, turnId, text });
      appendTurn(threadId, { id: turnId, status: 'completed', text });
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'msg-' + turnSeq, type: 'agentMessage', text: 'CANCELPROBE-OK:' + text.slice(0, 30), status: 'completed' } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
    }, 10);
    return;
  }
  return ok({});
});
`;

function fakePiSource() {
  const original = fs.readFileSync(fileURLToPath(new URL('../testing/fake-pi.mjs', import.meta.url)), 'utf8');
  const prelude = String.raw`
import __cpFs from 'node:fs';
import __cpPath from 'node:path';
const __cpTrace = process.env.CANCELPROBE_TRACE;
const __cpControl = process.env.CANCELPROBE_CONTROL;
const __cpReadMode = () => { try { return __cpFs.readFileSync(__cpControl, 'utf8').trim(); } catch { return process.env.CANCELPROBE_MODE || 'normal'; } };
const __cpMode0 = __cpReadMode();
const __cpLog = obj => {
  if (!__cpTrace) return;
  try {
    __cpFs.mkdirSync(__cpPath.dirname(__cpTrace), { recursive: true });
    __cpFs.appendFileSync(__cpTrace, JSON.stringify({ ...obj, pid: process.pid, ts: Date.now() }) + '\n');
  } catch {}
};
__cpLog({ kind: 'spawn', stream: 'pi', argv: process.argv.slice(2), mode: __cpMode0, sessionFile, loaded: messages });
process.stdin.once('end', () => __cpLog({ kind: 'eof' }));
`;
  let s = original.replaceAll('\r\n', '\n');
  s = s.replace("const lines = createInterface({ input: process.stdin });", prelude + "\nconst lines = createInterface({ input: process.stdin });");
  s = s.replace("  log(cmd);\n", "  log(cmd);\n  __cpLog({ kind: 'in', stream: 'pi', type: cmd.type, id: cmd.id, prompt: cmd.type === 'prompt' || cmd.type === 'steer', text: typeof cmd.message === 'string' ? cmd.message : undefined });\n");
  s = s.replace("case 'get_state': return reply({ sessionFile, model, thinkingLevel });",
    "case 'get_state': if (__cpMode0 === 'hang-init') return; return reply({ sessionFile, model, thinkingLevel });");
  s = s.replace("    case 'abort':\n", "    case 'abort':\n      if (__cpMode0 !== 'normal') return;\n");
  s = s.replace("    case 'prompt':\n    case 'steer':\n",
    "    case 'prompt':\n    case 'steer':\n      if (__cpMode0 === 'hang-prompt') { messages.push({ entryId: String(messages.length), text: cmd.message }); save(); return; }\n");
  return s;
}

type Harness = {
  root: string;
  work: string;
  trace: string;
  control: string;
  runtime: LocalDualRuntime;
  jobs: DelegateJobs;
  table: Record<string, any>;
  rec: { startedAt?: number; settledAt?: number; outcome?: any; sessionId?: string; accountId?: string; pid?: number };
  uses: () => number;
  spawning: Map<number, number>;
  killStarted: Map<number, number>;
  exited: Map<number, number>;
  cleanup: () => Promise<void>;
};


function writeWrapper(dir: string, name: string, cjsName: string, source: string) {
  const script = path.join(dir, cjsName);
  fs.writeFileSync(script, source);
  const cmd = path.join(dir, name + '.cmd');
  fs.writeFileSync(cmd, `@"${process.execPath}" "%~dp0${cjsName}" %*\r\n`);
  return { script, cmd };
}

async function makeHarness(closeWaitMs?: number): Promise<Harness> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cancelprobe-'));
  const work = path.join(root, 'work');
  const scripts = path.join(root, 'scripts');
  const dirs = Object.fromEntries(['claude', 'pi', 'codex', 'codebuddy'].map(k => [k, path.join(root, 'accounts', k)])) as Record<string, string>;
  for (const d of [work, scripts, ...Object.values(dirs), path.join(root, 'state')]) fs.mkdirSync(d, { recursive: true });
  const trace = path.join(root, 'trace.jsonl');
  const control = path.join(root, 'control.txt');
  fs.writeFileSync(control, 'hang-init');
  const piScript = path.join(scripts, 'pi-fake.mjs');
  fs.writeFileSync(piScript, fakePiSource());
  const codex = writeWrapper(scripts, 'codex', 'codex.cjs', codexSource);
  const acp = path.join(scripts, 'codebuddy.cjs');
  fs.writeFileSync(acp, acpSource);
  vi.stubEnv('CANCELPROBE_TRACE', trace);
  vi.stubEnv('CANCELPROBE_CONTROL', control);
  vi.stubEnv('COSYEE_CODEX', codex.cmd);
  vi.stubEnv('COSYEE_CODEBUDDY', acp);
  vi.stubEnv('COSYEE_HOME', path.join(root, 'cosyee-home'));
  vi.stubEnv('COSYEE_SUBAGENT_ACCOUNTS_DIR', path.join(root, 'legacy-subagents'));
  const piCli = { command: process.execPath, args: [piScript] };
  const piAdapter = createPiAdapter({
    machine: 'local',
    locate: async () => piCli,
    accounts: async () => [{ id: ACCOUNT_IDS.pi, home: dirs.pi, label: 'Pi probe', state: 'ready' as const }],
    install: async () => { throw new Error('no VM'); },
  });
  // 生产的 trackStartSpawn 将此信号交给 spawnHost，同步发起停止；系统扫描进程树的时间另计。
  const spawning = new Map<number, number>();
  const killStarted = new Map<number, number>();
  const exited = new Map<number, number>();
  const create = piAdapter.createDriver.bind(piAdapter);
  piAdapter.createDriver = ctx => create({ ...ctx, spawn(command, args, options) {
    const signal = currentStartSignal();
    const proc = ctx.spawn(command, args, options);
    if (proc.pid) spawning.set(proc.pid, Date.now());
    const stopped = () => { if (proc.pid) killStarted.set(proc.pid, Date.now()); };
    signal?.addEventListener('abort', stopped, { once: true });
    void proc.exited.then(() => {
      if (proc.pid) exited.set(proc.pid, Date.now());
      signal?.removeEventListener('abort', stopped);
    });
    return proc;
  } });
  let uses = 0;
  const runtime = createLocalDualRuntime({
    acquireSessionUse: () => { uses++; return { release() { uses--; } }; },
    accounts: {
      listAsync: async () => ({ list: [{ id: ACCOUNT_IDS.claude, label: 'Claude probe', loggedIn: true, active: true, disabled: false, isDefault: true }] }),
      dirFor: (id: string) => id === ACCOUNT_IDS.claude ? dirs.claude : undefined,
      activeId: () => ACCOUNT_IDS.claude,
      subagentClaudeId: () => ACCOUNT_IDS.claude,
      sessionAccountState: () => ({ id: ACCOUNT_IDS.claude, missing: false }),
      resolveApi: () => null,
    },
    codexAccounts: {
      list: () => ({ list: [{ id: ACCOUNT_IDS.codex, label: 'Codex probe', loggedIn: true, active: true, disabled: false, isDefault: true }] }),
      accountFor: (id: string) => id === ACCOUNT_IDS.codex ? { id, dir: dirs.codex } : null,
    },
    piAdapter,
    piLaunch: (id: string) => id === ACCOUNT_IDS.pi ? { ...piCli, dir: dirs.pi } : undefined,
    codebuddy: {
      accounts: {
        list: () => ({ list: [{ id: ACCOUNT_IDS.codebuddy, label: 'CB probe', loggedIn: true, active: true, disabled: false }] }),
        accountFor: (id: string) => id === ACCOUNT_IDS.codebuddy ? { id, dir: dirs.codebuddy } : null,
        noteQuota: () => {},
      },
      env: { ...process.env, COSYEE_CODEBUDDY: acp },
    },
    createAppTools,
    database: path.join(root, 'engine.sqlite'),
  } as unknown as LocalDualOptions);
  const table: Record<string, any> & { codex: any; pi: any } = { claude: {}, codex: {}, pi: {}, agy: {}, codebuddy: {}, dsh: {}, kirocli: {} };
  const unbind = await bindLocalDelegates(runtime.registry, table, {
    closeWaitMs,
    claude: {
      apiConfigFor: () => null,
      accountLabel: (id: string) => id,
      subagentAccountId: () => ACCOUNT_IDS.claude,
      claudeGeneration: () => 1,
      useAccount: () => ({ release() {} }),
    },
  });
  const rec: Harness['rec'] = {};
  for (const t of Object.keys(table)) {
    if (!table[t] || typeof table[t].run !== 'function') continue;
    const backend = table[t];
    const orig = backend.run.bind(backend);
    backend.run = async (o: any) => {
      rec.startedAt = Date.now();
      rec.settledAt = rec.outcome = undefined;
      rec.sessionId = undefined;
      rec.pid = undefined;
      const os = o.onSession, op = o.onPid;
      o.onSession = (sid: string, aid?: string) => { rec.sessionId = sid; rec.accountId = aid; try { os?.(sid, aid); } catch {} };
      o.onPid = (pid: number) => { rec.pid = pid; try { op?.(pid); } catch {} };
      try {
        const r = await orig(o);
        rec.settledAt = Date.now();
        rec.outcome = { ok: true, stopReason: r?.stopReason, response: String(r?.response ?? '').slice(0, 80) };
        return r;
      } catch (e: any) {
        rec.settledAt = Date.now();
        rec.outcome = { ok: false, error: String(e?.message ?? e), name: e?.name };
        throw e;
      }
    };
  }
  const routeDeps: RouteDeps = {
    backendFor: id => table[id] ?? null,
    accountsForGroup: group => (group in ACCOUNT_IDS ? [ACCOUNT_IDS[group as keyof typeof ACCOUNT_IDS]] : []),
    defaultAccountForGroup: group => (group in ACCOUNT_IDS ? ACCOUNT_IDS[group as keyof typeof ACCOUNT_IDS] : null),
    cachedModels: (id, accountId) => table[id]?.cachedModels?.(accountId) ?? null,
  };
  const jobs = new DelegateJobs({
    git: async () => { throw new Error('no git'); },
    limiter: new WorkspaceLimiter(12),
    routeDeps,
    sessionId: 'caller',
    retryDelaysMs: [0, 0, 0],
    tailThrottleMs: 0,
    persistDebounceMs: 1,
    onEvents: () => {},
    onFinish: () => {},
  });
  const cleanup = async () => {
    try { (jobs as any).forget?.(); } catch {}
    unbind();
    await runtime.dispose();
    vi.unstubAllEnvs();
    expect(uses).toBe(0);
    expect(traceRows(trace).filter(r => r.kind === 'spawn' && alive(r.pid))).toEqual([]);
    const tmp = path.resolve(os.tmpdir());
    const target = path.resolve(root);
    if (!target.startsWith(tmp + path.sep) || !path.basename(target).startsWith('cosyee-cancelprobe-')) {
      throw new Error('unexpected cleanup path ' + target);
    }
    try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  };
  return {
    root, work, trace, control, runtime, jobs, table, rec, spawning, killStarted, exited,
    uses: () => uses,
    cleanup,
  };
}

function ctxOf(h: Harness, type: Backend): DelegateCtx {
  const backend = h.table[type];
  const routeDeps = {
    backendFor: (id: string) => h.table[id] ?? null,
    accountsForGroup: (g: string) => g === type ? [ACCOUNT_IDS[type]] : [],
    defaultAccountForGroup: (g: string) => g === type ? ACCOUNT_IDS[type] : null,
    cachedModels: (id: string, aid: string) => h.table[id]?.cachedModels?.(aid) ?? null,
  } as RouteDeps;
  return {
    cwd: h.work,
    backend,
    backendFor: routeDeps.backendFor,
    routeDeps,
    agents: { configDir: '', cwd: '', disabled: [] },
    route: () => ({
      backend,
      accountId: ACCOUNT_IDS[type],
      group: type,
      route: { backend: type, group: type, model: null, effort: null },
      defaults: { model: null, effort: null },
    }),
  };
}

it('迟到绑定：打开竞争立即取消，dispose 等到绑定关闭', async () => {
  const h = await makeHarness();
  fs.writeFileSync(h.control, 'normal');
  const engine = await h.runtime.registry.get('pi');
  const bound = await engine.open({ cwd: h.work, kind: 'delegate', unattended: true });
  const close = vi.spyOn(bound, 'close');
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const open = vi.spyOn(engine, 'open').mockImplementationOnce(async () => { await delayed; return bound; });
  const ac = new AbortController();
  const running = h.table.pi.run({ cwd: h.work, prompt: PROMPT, signal: ac.signal }).catch((e: Error) => e.message);
  try {
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    ac.abort();
    expect(await Promise.race([running, sleep(500)])).toBe('已取消');
    expect(h.table.pi.busy.size).toBe(0);
    const disposing = h.runtime.dispose().then(() => 'done');
    expect(await Promise.race([disposing, sleep(30)])).toBeUndefined();
    release();
    await disposing;
    expect(close).toHaveBeenCalledOnce();
    expect(prompts(h)).toEqual([]);
  } finally { release(); await h.cleanup(); }
}, 10_000);

it('续接配置写入后取消，关闭等待旧只读标记还原，不投递消息', async () => {
  const h = await makeHarness();
  try {
    fs.writeFileSync(h.control, 'normal');
    const engine = await h.runtime.registry.get('pi');
    const bound = await engine.open({ cwd: h.work, kind: 'delegate', unattended: true, resources: { readOnly: true } });
    const ac = new AbortController();
    const configure = bound.configure.bind(bound);
    const spy = vi.spyOn(bound, 'configure').mockImplementationOnce(async patch => {
      const result = await configure(patch);
      ac.abort();
      return result;
    });
    const sessionId = bound.sessionId;
    await expect(h.table.pi.run({ cwd: h.work, sessionId, prompt: PROMPT, readOnly: false, signal: ac.signal }))
      .rejects.toMatchObject({ message: '已取消' });
    expect(h.table.pi.isBusy(sessionId)).toBe(false);
    await h.table.pi.closing.get(sessionId);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(h.runtime.registry.store.get(sessionId)?.resources?.readOnly).toBe(true);
    expect(prompts(h)).toEqual([]);
  } finally { await h.cleanup(); }
}, 10_000);

it('关闭跟踪：取消后旧会话未退，续接超时报冲突且不另起进程', async () => {
  const h = await makeHarness(40);
  try {
    fs.writeFileSync(h.control, 'hang-prompt');
    const ac = new AbortController();
    const opts = { cwd: h.work, prompt: PROMPT, signal: ac.signal };
    const running = h.table.pi.run(opts);
    expect(await waitFor(() => prompts(h).length === 1)).toBe(true);
    const sessionId = h.rec.sessionId;
    const before = traceRows(h.trace).filter(r => r.kind === 'spawn');
    ac.abort();
    await expect(running).rejects.toMatchObject({ message: '已取消' });
    expect(h.table.pi.isBusy(sessionId)).toBe(false);
    await expect(h.table.pi.run({ ...opts, sessionId, signal: new AbortController().signal }))
      .rejects.toMatchObject({ message: '等待会话关闭超时，无法继续该会话' });
    expect(traceRows(h.trace).filter(r => r.kind === 'spawn')).toEqual(before);
    expect(alive(prompts(h)[0].pid)).toBe(true);
    expect(await waitFor(() => traceRows(h.trace).some(r => r.type === 'abort'), 500)).toBe(true);
  } finally { await h.cleanup(); }
}, 20_000);

const refOf = (type: Backend) => ({ machine: 'local', type, accountId: ACCOUNT_IDS[type] });
const forbidden = /撤回|撤销|withdraw/i;
const handshake = (h: Harness) => traceRows(h.trace).find(r => r.type === 'get_state' || r.method === 'initialize');
const prompts = (h: Harness) => traceRows(h.trace).filter(r => r.prompt && !r.text?.includes(PROMPT + '-CONT'));
function accepted(text: string) {
  const receipt = JSON.parse(text);
  expect(receipt).toMatchObject({ status: 'accepted', task_id: expect.any(String) });
  return receipt;
}
async function follow(h: Harness, type: Backend, cid?: string) {
  fs.writeFileSync(h.control, 'normal');
  const start = Date.now();
  const previous = h.rec.outcome;
  const result = await h.jobs.callTool(cid ? 'AgentAppend' : 'AgentStart', cid
    ? { session_id: cid, message: PROMPT + '-CONT' }
    : { type: 'general-purpose', description: '续接', prompt: PROMPT + '-CONT' },
    ctxOf(h, type), randomUUID(), new AbortController().signal);
  expect(result.isError, result.content[0].text).toBeFalsy();
  expect(await waitFor(() => !!h.rec.outcome && h.rec.outcome !== previous)).toBe(true);
  expect(result.content[0].text).not.toMatch(forbidden);
  expect(h.rec.outcome).toMatchObject({ ok: true });
  return Date.now() - start;
}

async function checkPi(h: Harness, cell: 'A' | 'B' | 'B-open', start: number) {
  const pid = handshake(h).pid;
  const gate = h.runtime.registry.gate;
  let holderMs: number | undefined;
  const limit = cell === 'A' ? 848 : 833;
  expect(await waitFor(() => {
    if (!gate.holders(refOf('pi')).some(x => x.label === '登记会话' || x.label === '查询模型')) holderMs ??= Date.now() - start;
    return holderMs !== undefined && (h.killStarted.has(pid) || !alive(pid));
  }, limit)).toBe(true);
  const stopMs = (h.killStarted.get(pid) ?? Date.now()) - start;
  expect(stopMs).toBeLessThanOrEqual(limit);
  expect(await waitFor(() => !alive(pid))).toBe(true);
  const exitMs = Date.now() - start;
  console.log('Pi', cell, { stopMs, exitMs, holderMs });
  expect(holderMs).toBeLessThanOrEqual(limit);
  if (cell === 'B-open') return;
  const before = traceRows(h.trace).length;
  const followMs = await follow(h, 'pi');
  const trace = traceRows(h.trace);
  const next = trace.find(r => r.prompt && r.text?.includes(PROMPT + '-CONT'));
  expect(next).toBeDefined();
  const eof = trace.find(r => r.pid === next.pid && r.kind === 'eof');
  expect(eof).toBeDefined();
  expect(alive(next.pid)).toBe(false);
  const launches = trace.slice(before).filter(r => r.kind === 'spawn');
  expect(launches).toHaveLength(2);
  const [probe, session] = launches;
  const probeEnd = trace.find(r => r.pid === probe.pid && r.kind === 'eof');
  expect(probeEnd).toBeDefined();
  expect(probeEnd.ts).toBeLessThanOrEqual(session.ts);
  expect(alive(probe.pid)).toBe(false);
  expect(session.pid).toBe(next.pid);
  expect(h.killStarted.has(probe.pid)).toBe(false);
  expect(h.killStarted.has(session.pid)).toBe(false);
  // 只扣 spawn 返回至假 CLI 第一行跟踪的时间。子进程先写跟踪时不扣，宿主启动耗时全部计入。
  const starts = launches.map(row => Math.max(0, row.ts - h.spawning.get(row.pid)!));
  const hostMs = followMs - starts[0] - starts[1];
  expect(hostMs).toBeGreaterThanOrEqual(0);
  console.log('Pi', cell, { followMs, starts, hostMs, probeMs: probeEnd.ts - probe.ts, restartMs: session.ts - probeEnd.ts,
    promptToEofMs: eof.ts - next.ts, afterEofMs: Date.now() - eof.ts,
    eofToExitMs: h.exited.has(next.pid) ? h.exited.get(next.pid)! - eof.ts : null,
    eofToOutcomeMs: h.rec.settledAt! - eof.ts });
  expect(hostMs).toBeLessThanOrEqual(1000);
}

it('Codex C 同会话续接：独占挂起取消后 ≤1117ms 续接且旧消息无输出、历史完整', async () => {
  const h = await makeHarness();
  try {
    // 先正常完成第 1 轮，确保会话文件写入历史
    fs.writeFileSync(h.control, 'normal');
    const firstRes = await h.jobs.callTool('AgentStart', {
      type: 'general-purpose', description: '首轮', prompt: 'TURN-1-HISTORY',
    }, ctxOf(h, 'codex'), randomUUID(), new AbortController().signal);
    expect(firstRes.isError, firstRes.content[0].text).toBeFalsy();
    const cid = JSON.parse(firstRes.content[0].text).session_id;
    expect(await waitFor(() => h.rec.outcome?.ok === true)).toBe(true);
    expect(cid).toBeTruthy();
    const sid = h.rec.sessionId!;
    const firstWrapperPid = h.rec.pid!;

    // 第 2 轮进入 hang-prompt 并取消
    fs.writeFileSync(h.control, 'hang-prompt');
    const id = randomUUID();
    const append = await h.jobs.callTool('AgentAppend', {
      session_id: cid, message: PROMPT,
    }, ctxOf(h, 'codex'), id, new AbortController().signal);
    expect(await waitFor(() => traceRows(h.trace).some(r => r.prompt && r.text?.includes(PROMPT) && !r.text?.includes(PROMPT + '-CONT')))).toBe(true);
    const firstNodePid = traceRows(h.trace).find(r => r.prompt && r.text?.includes(PROMPT) && !r.text?.includes(PROMPT + '-CONT'))!.pid;
    expect(h.jobs.stopByToolUse(id, accepted(append.content[0].text).task_id)).toBe(true);
    expect(await waitFor(() => !!h.rec.settledAt, 500)).toBe(true);

    // 续接第 3 轮：须 ≤1117ms，旧进程已退，旧消息无输出无工具调用，会话文件读回完整历史
    const followMs = await follow(h, 'codex', cid);
    console.log('Codex C exclusive', { followMs, firstWrapperPid, firstNodePid, nextPid: h.rec.pid });
    expect(followMs).toBeLessThanOrEqual(1117);
    expect(h.rec.sessionId).toBe(sid);
    expect(alive(firstWrapperPid)).toBe(false);
    expect(alive(firstNodePid)).toBe(false);
    const trace = traceRows(h.trace);
    expect(trace.some(r => r.kind === 'eof' && r.pid === firstNodePid)).toBe(true);
    expect(trace.filter(r => (r.kind === 'output' || r.kind === 'tool_call') && r.text?.includes(PROMPT) && !r.text?.includes(PROMPT + '-CONT'))).toEqual([]);
    const resumes = trace.filter(r => r.kind === 'resume' && r.pid !== firstNodePid);
    expect(resumes.length).toBeGreaterThanOrEqual(1);
    expect(resumes.at(-1).loaded.map((t: any) => t.text)).toEqual([expect.stringContaining('TURN-1-HISTORY')]);
  } finally { await h.cleanup(); }
}, 30_000);

it('Codex 未开始回合取消：turn/start 宽限期后第 2 秒才应答，消息不执行且续接 ≤1117ms', async () => {
  const h = await makeHarness();
  try {
    fs.writeFileSync(h.control, 'delay-2000');
    const id = randomUUID();
    const res = await h.jobs.callTool('AgentStart', {
      type: 'general-purpose', description: '延迟取消', prompt: PROMPT,
    }, ctxOf(h, 'codex'), id, new AbortController().signal);
    expect(res.isError, res.content[0].text).toBeFalsy();
    const cid = JSON.parse(res.content[0].text).session_id;
    expect(cid).toBeTruthy();
    expect(await waitFor(() => prompts(h).length === 1)).toBe(true);
    const firstPid = prompts(h)[0].pid;
    const sid = h.rec.sessionId!;
    expect(h.jobs.stopByToolUse(id, accepted(res.content[0].text).task_id)).toBe(true);
    expect(await waitFor(() => !!h.rec.settledAt, 500)).toBe(true);
    const followMs = await follow(h, 'codex', cid);
    console.log('Codex delay-2000', { followMs, firstPid, nextPid: h.rec.pid });
    expect(followMs).toBeLessThanOrEqual(1117);
    expect(h.rec.sessionId).toBe(sid);
    expect(alive(firstPid)).toBe(false);
    // 等待越过 2 秒窗口，确认旧进程已退、被取消消息无输出且未调用工具
    await sleep(1200);
    const trace = traceRows(h.trace);
    expect(trace.filter(r => (r.kind === 'output' || r.kind === 'tool_call') && r.text?.includes(PROMPT) && !r.text?.includes(PROMPT + '-CONT'))).toEqual([]);
  } finally { await h.cleanup(); }
}, 30_000);

it('Codex 未开始回合取消：500ms 宽限期内拿到编号照常发 turn/interrupt 并正常续接', async () => {
  const h = await makeHarness();
  try {
    fs.writeFileSync(h.control, 'delay-200');
    const id = randomUUID();
    const res = await h.jobs.callTool('AgentStart', {
      type: 'general-purpose', description: '期内编号', prompt: PROMPT,
    }, ctxOf(h, 'codex'), id, new AbortController().signal);
    expect(res.isError, res.content[0].text).toBeFalsy();
    const cid = JSON.parse(res.content[0].text).session_id;
    expect(cid).toBeTruthy();
    expect(await waitFor(() => prompts(h).length === 1)).toBe(true);
    const firstPid = prompts(h)[0].pid;
    const sid = h.rec.sessionId!;
    expect(h.jobs.stopByToolUse(id, accepted(res.content[0].text).task_id)).toBe(true);
    expect(await waitFor(() => !!h.rec.settledAt, 500)).toBe(true);
    expect(await waitFor(() => traceRows(h.trace).some(r => r.method === 'turn/interrupt' && r.pid === firstPid), 2000)).toBe(true);
    const followMs = await follow(h, 'codex', cid);
    console.log('Codex delay-200', { followMs, firstPid, nextPid: h.rec.pid });
    expect(h.rec.sessionId).toBe(sid);
    expect(traceRows(h.trace).some(r => r.method === 'turn/interrupt' && r.pid === firstPid)).toBe(true);
  } finally { await h.cleanup(); }
}, 30_000);

it('Codex 未开始回合取消：共享进程只退役不杀，另一线程正常完成，续接走新进程', async () => {
  const h = await makeHarness();
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  try {
    fs.writeFileSync(h.control, 'shared-hang');
    let sid1 = '';
    const run1 = h.table.codex.run({
      cwd: h.work, prompt: 'HANG-THIS-' + PROMPT, signal: ac1.signal,
      onSession: (s: string) => { sid1 = s; },
    });
    expect(await waitFor(() => traceRows(h.trace).some(r => r.prompt && r.text?.includes('HANG-THIS')))).toBe(true);
    const pid1 = traceRows(h.trace).find(r => r.prompt && r.text?.includes('HANG-THIS'))!.pid;
    const run2 = h.table.codex.run({
      cwd: h.work, prompt: 'OTHER-THREAD-OK', signal: ac2.signal,
    });
    expect(await waitFor(() => traceRows(h.trace).some(r => r.prompt && r.text?.includes('OTHER-THREAD-OK')))).toBe(true);
    const pid2 = traceRows(h.trace).find(r => r.prompt && r.text?.includes('OTHER-THREAD-OK'))!.pid;
    expect(pid1).toBeGreaterThan(0);
    expect(pid2).toBe(pid1);

    // 取消会话 1；500ms 宽限到期后只退役不杀共享进程，会话 2 不受影响
    ac1.abort();
    await expect(run1).rejects.toMatchObject({ message: '已取消' });
    await h.table.codex.closing.get(sid1);
    expect(alive(pid1)).toBe(true);

    // 续接会话 1 必须分配新进程（pid 不同）
    fs.writeFileSync(h.control, 'normal');
    const resumed = await h.table.codex.run({
      cwd: h.work, sessionId: sid1, prompt: PROMPT + '-CONT', signal: new AbortController().signal,
    });
    expect(resumed.response).toContain('CANCELPROBE-OK');
    const nextPid = traceRows(h.trace).find(r => r.prompt && r.text?.includes(PROMPT + '-CONT'))?.pid ?? 0;
    expect(nextPid).toBeGreaterThan(0);
    expect(nextPid).not.toBe(pid1);

    // 会话 2 在旧进程上正常完成，归还后旧进程退出
    const res2 = await run2;
    expect(res2.response).toContain('CANCELPROBE-OK');
    expect(await waitFor(() => !alive(pid1), 3000)).toBe(true);
  } finally {
    ac1.abort();
    ac2.abort();
    await h.cleanup();
  }
}, 30_000);

it('Codex 主会话不走委派急停分支', async () => {
  const h = await makeHarness();
  try {
    fs.writeFileSync(h.control, 'hang-prompt');
    const accountDir = path.join(h.root, 'accounts', 'codex');
    const driver = createCodexDriver({
      machine: 'local',
      platform: process.platform,
      workDir: h.work,
      cli: { command: process.execPath, args: [path.join(h.root, 'scripts', 'codex.cjs')] },
      spawn: (cmd, args, opts) => spawnHost(cmd, args, opts),
      fetch: globalThis.fetch,
      host: {
        call: async () => [] as any,
        callTool: async () => ({ content: [], isError: false }),
        api: async () => ({ ok: true, status: 200, body: {} }),
      } as any,
      log: () => {},
    });
    const chat = await driver.start(testDriverStart('codex', {
      sessionId: 'chat-' + randomUUID(),
      kind: 'chat',
      cwd: h.work,
      account: { accountId: ACCOUNT_IDS.codex, home: accountDir, env: {} },
      unattended: false,
      ephemeral: false,
      systemPrompt: '',
      resources: { revision: '1', tools: { only: undefined, disable: [] }, mcp: [], skills: [], cosyeeTools: [] },
    }), () => {});
    try {
      let promptErr: unknown;
      const sending = chat.prompt({ turnId: 't1', messages: [{ messageId: 'm1', source: 'user', content: [{ type: 'text', text: PROMPT }] }] }).catch(e => { promptErr = e; });
      expect(await waitFor(() => prompts(h).length === 1 || !!promptErr)).toBe(true);
      expect(promptErr).toBeUndefined();
      const pid = prompts(h)[0].pid;
      // 直接触发委派急停入口，主会话 kind!=='delegate' 必须忽略，不杀进程
      abortCodexDelegate(chat);
      await sleep(750);
      expect(alive(pid)).toBe(true);
      expect(traceRows(h.trace).some(r => r.kind === 'eof' && r.pid === pid)).toBe(false);
    } finally {
      await driver.dispose();
    }
  } finally { await h.cleanup(); }
}, 30_000);

it('关闭跟踪：真实 30 秒 CLOSE_WAIT_MS 到期报等待会话关闭超时且不重试', async () => {
  const h = await makeHarness();
  try {
    fs.writeFileSync(h.control, 'normal');
    const engine = await h.runtime.registry.get('codex');
    const bound = await engine.open({ cwd: h.work, kind: 'delegate', unattended: true });
    const sid = bound.sessionId;
    await bound.close();
    let releaseClose!: () => void;
    const heldClose = new Promise<void>(resolve => { releaseClose = resolve; });
    (h.table.codex as any).trackClosing(sid, heldClose);
    const before = traceRows(h.trace).filter(r => r.kind === 'spawn');
    const start = Date.now();
    try {
      await expect(h.table.codex.run({
        cwd: h.work, sessionId: sid, prompt: PROMPT + '-CONT', signal: new AbortController().signal,
      })).rejects.toMatchObject({ message: '等待会话关闭超时，无法继续该会话' });
      const elapsed = Date.now() - start;
      console.log('CLOSE_WAIT_MS real 30s timeout', { elapsed });
      expect(elapsed).toBeGreaterThanOrEqual(29_500);
      expect(elapsed).toBeLessThan(35_000);
      expect(traceRows(h.trace).filter(r => r.kind === 'spawn')).toEqual(before);
    } finally {
      releaseClose();
      await heldClose;
    }
  } finally { await h.cleanup(); }
}, 45_000);

describe.each(['pi', 'codex', 'codebuddy'] as const)('%s 委派取消', type => {
  it.each(['A', 'A2', 'C'] as const)('%s 用户取消', async cell => {
    const h = await makeHarness();
    let release: (() => void) | undefined;
    const gate = h.runtime.registry.gate;
    const ref = refOf(type);
    const backend = h.table[type];
    const enter = vi.spyOn(gate, 'enter');
    try {
      if (cell === 'C') fs.writeFileSync(h.control, 'hang-prompt');
      if (cell === 'A2') {
        void gate.exclusive(ref, '占用', () => new Promise<void>(resolve => { release = resolve; }));
        expect(await waitFor(() => !!release)).toBe(true);
      }
      const id = randomUUID();
      const res = await h.jobs.callTool('AgentStart', {
        type: 'general-purpose', description: '取消', prompt: PROMPT,
      }, ctxOf(h, type), id, new AbortController().signal);
      expect(res.isError, res.content[0].text).toBeFalsy();
      const { session_id: cid, task_id: taskId } = accepted(res.content[0].text);
      expect(cid).toBeTruthy();
      expect(await waitFor(() => cell === 'C' ? prompts(h).length > 0 : cell === 'A' ? !!handshake(h)
        : enter.mock.calls.some(([, holder]) => holder.label === '登记会话'))).toBe(true);
      const sid = h.rec.sessionId;
      if (cell === 'C') expect(backend.isBusy(sid)).toBe(true);
      if (cell === 'A') expect(gate.holders(ref).some(x => x.label === '登记会话')).toBe(true);
      const start = Date.now();
      expect(h.jobs.stopByToolUse(id, taskId)).toBe(true);
      const row = h.jobs.list().find(j => j.toolUseId === id);
      if (cell === 'C') expect(row?.stopEvidence).toBe('pending');
      release?.();
      expect(await waitFor(() => !!h.rec.settledAt, 500)).toBe(true);
      const runMs = h.rec.settledAt! - start;
      console.log(type, cell, { runMs, busy: backend.busy.size, evidence: row?.stopEvidence });
      expect(runMs).toBeLessThanOrEqual(500);
      expect(h.rec.outcome).toMatchObject({ error: '已取消' });
      expect(backend.busy.size).toBe(0);
      expect(JSON.stringify([row, res, h.rec.outcome])).not.toMatch(forbidden);
      if (cell === 'A2') {
        await sleep(250);
        expect(traceRows(h.trace).filter(r => r.kind === 'spawn')).toEqual([]);
      } else if (cell === 'A' && type === 'pi') await checkPi(h, cell, start);
      else if (cell === 'C') {
        const followMs = await follow(h, type, cid);
        console.log(type, cell, { followMs });
        expect(h.rec.sessionId).toBe(sid);
        if (type === 'codex') {
          // 所有时间都相对取消请求；先输出分段证据，再检查原有端到端门槛。
          const trace = traceRows(h.trace);
          const firstPid = prompts(h)[0].pid;
          const nextPid = trace.find(r => r.prompt && r.text?.includes(PROMPT + '-CONT'))?.pid;
          const timeline = trace.filter(r => r.ts >= start && (r.pid === firstPid || r.pid === nextPid))
            .map(r => `${r.pid === firstPid ? 'old' : 'new'}:${r.method ?? r.kind}@${r.ts - start}`);
          console.log('Codex C 取消后时间线(ms)', timeline.join(' '), 'outcome@' + (h.rec.settledAt! - start));
          expect(followMs).toBeLessThanOrEqual(1117);
          expect(alive(firstPid)).toBe(false);
          expect(trace.some(r => r.kind === 'eof' && r.pid === firstPid)).toBe(true);
        }
        if (type === 'pi') {
          expect(followMs).toBeLessThanOrEqual(1240);
          const trace = traceRows(h.trace);
          const first = trace.find(r => r.kind === 'spawn' && r.pid === prompts(h)[0].pid);
          expect(trace.some(r => r.kind === 'eof' && r.pid === first.pid)).toBe(true);
          const next = trace.find(r => r.kind === 'spawn' && r.pid !== first.pid && r.sessionFile === first.sessionFile);
          expect(next.loaded).toEqual([{ entryId: '0', text: prompts(h)[0].text }]);
          const history = JSON.parse(fs.readFileSync(first.sessionFile, 'utf8'));
          expect(history).toEqual([...next.loaded, { entryId: '1', text: expect.stringContaining(PROMPT + '-CONT') }]);
        }
      }
      expect(prompts(h)).toHaveLength(cell === 'C' ? 1 : 0);
    } finally {
      release?.();
      const before = Date.now();
      await h.cleanup();
      expect(gate.holders(ref)).toEqual([]);
      console.log(type, cell, { disposeMs: Date.now() - before, uses: h.uses() });
      expect(Date.now() - before).toBeLessThan(30_000);
    }
  }, 50_000);

  const schedules = type === 'pi' ? ['B', 'B-open', '正常'] as const : ['B', '正常'] as const;
  it.each(schedules)('%s 定时任务', async cell => {
    const h = await makeHarness();
    const broadcasts: unknown[] = [];
    const db = new SqliteSchedulerPersist(':memory:');
    const scheduler = new Scheduler();
    let service: ScheduleService | undefined;
    let ended: number | undefined;
    let reason: unknown;
    try {
      if (cell === '正常') fs.writeFileSync(h.control, 'normal');
      const runAgent = createScheduledAgent({
        engine: { registry: h.runtime.registry, toolkitCommand: 'cosyee-toolkit',
          defaultEffort: cell === 'B-open' ? () => undefined : undefined },
        supports: b => ['pi', 'codex', 'codebuddy'].includes(b),
        owns: sid => h.runtime.registry.store.get(sid)?.kind === 'automation',
      });
      service = new ScheduleService({
        db, engine: scheduler,
        notice: { sendNotice: async () => true },
        vault: { revealParam: () => null },
        workspaces: { list: () => ({ list: [] }) } as never,
        peers: { selfName: () => 'me' },
        broadcast: (msg: any) => { broadcasts.push(msg); },
        runAgent: async (payload, run) => {
          try { return await runAgent(payload, run); }
          catch (e) { reason = e; throw e; }
          finally { ended = Date.now(); }
        },
      });
      service.start();
      const task = service.create({
        name: 'cancelprobe-schedule',
        trigger: { type: 'interval', everyMs: 60_000 },
        payload: { kind: 'agent', backend: type, cwd: h.work, prompt: PROMPT, session: 'reuse' },
        notify: { on: ['success', 'failure'], channels: ['session'], sessionId: 'main-s1' },
      });
      void scheduler.runNow('user:' + task.id).catch(() => {});
      const row = () => service!.runs(task.id, 1)[0];
      if (cell === '正常') {
        expect(await waitFor(() => !!ended && row()?.status !== 'running')).toBe(true);
        expect(row()).toMatchObject({ status: 'ok' });
      } else {
        expect(await waitFor(() => !!handshake(h))).toBe(true);
        const holders = h.runtime.registry.gate.holders(refOf(type));
        expect(holders.some(x => x.label === (cell === 'B' && type !== 'codex' ? '查询模型' : '登记会话'))).toBe(true);
        const start = Date.now();
        await scheduler.shutdown({ timeoutMs: 100 });
        expect(await waitFor(() => !!ended, 500)).toBe(true);
        console.log(type, cell, { runMs: ended! - start, status: row().status });
        expect(ended! - start).toBeLessThanOrEqual(500);
        expect(reason).toMatchObject({ message: '调度器正在关闭' });
        expect(row().status).toBe('cancelled');
        expect(row().endedAt! - start).toBeLessThanOrEqual(500);
        expect(h.table[type].busy.size).toBe(0);
        if (type === 'pi') await checkPi(h, cell, start);
        expect(prompts(h)).toEqual([]);
      }
      expect(JSON.stringify([row(), broadcasts])).not.toMatch(forbidden);
    } finally {
      await scheduler.shutdown({ timeoutMs: 100 });
      service?.close();
      await h.cleanup();
      expect(h.runtime.registry.gate.holders(refOf(type))).toEqual([]);
    }
  }, 50_000);
});
