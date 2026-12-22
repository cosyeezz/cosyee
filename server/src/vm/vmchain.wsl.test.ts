// 实机验证 WSL2 引擎链路。默认跳过；用 COSYEE_ENGINE_WSL=1 开启。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { TOPOLOGY_ROUTES as routes } from '@cosyee/shared';
import { startServer, type RunningServer } from '../server.js';
import { assets } from './assets.js';
import {
  cleanupTestVm, copyCachedAssets, registeredBasePath, runningDistros, wslExe, wslTestTarget,
} from './wslTestSupport.js';

const box = vi.hoisted(() => ({
  name: '', disk: '', currentVm: null as any,
  requested: [] as { name: string; disk: string }[],
  ensureCalls: 0, progress: [] as any[], execs: [] as { cmd: string[]; at: number }[],
}));

vi.mock('./vm.js', async original => {
  const real = await original<typeof import('./vm.js')>();
  return {
    ...real,
    createVmHost: (options: any, platform?: NodeJS.Platform) => {
      if (options?.name !== 'cosyee-engine-v2') return real.createVmHost(options, platform);
      box.requested.push({ name: options.name, disk: options.disk });
      const vm = real.createVmHost({ ...options, name: box.name, disk: box.disk }, platform);
      const wrapped: any = {
        ...vm,
        ensure: async (o?: any) => {
          box.ensureCalls++;
          box.progress.push({ at: Date.now(), phase: 'ensure-start' });
          try {
            return await vm.ensure({
              ...o,
              onProgress: (s: any) => { box.progress.push({ at: Date.now(), ...s }); o?.onProgress?.(s); },
            });
          } finally {
            box.progress.push({ at: Date.now(), phase: 'ensure-end' });
          }
        },
        exec: async (cmd: string[], o?: any) => { box.execs.push({ cmd, at: Date.now() }); return vm.exec(cmd, o); },
        stop: async () => { box.progress.push({ at: Date.now(), phase: 'stop' }); return vm.stop(); },
      };
      box.currentVm = wrapped;
      return wrapped;
    },
  };
});

const target = wslTestTarget();
const enabled = target !== null;
const codexVersion = '0.179.0';
const piVersion = '1.11.0';
const setting = `wsl2:${codexVersion}:${piVersion}`;
const codexCfg = { model: 'fake-model', effort: 'low' as const };
const piCfg = { model: 'cosyee-custom/fake-model', effort: 'none' as const };

// ── 合成 CLI：宿主（登录/探测/模型列表）与客体（app-server / Pi RPC + 扩展握手）共用同一脚本 ──

const CODEX_CLI = String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('codex-cli 0.179.0'); process.exit(0); }
if (argv.includes('login')) {
  if (argv.includes('--with-api-key')) {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => { data += d; });
    process.stdin.on('end', () => {
      try {
        const key = data.trim();
        const home = process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.codex');
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'apiKey', OPENAI_API_KEY: key }));
        process.exit(0);
      } catch (e) { console.error(String(e)); process.exit(1); }
    });
    await new Promise(() => {});
  }
  process.exit(1);
}
if (typeof process.argv[1] === 'string' && process.argv[1].startsWith('/cli/bin/') && process.env.CODEX_HOME) {
  try { fs.appendFileSync(path.join(process.env.CODEX_HOME, 'guest-runs.jsonl'),
    JSON.stringify({ kind: 'codex', exe: process.argv[1], pid: process.pid, argv: argv.slice(0, 4), at: Date.now() }) + '\n'); } catch {}
}
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
let threadId = '';
let nextTurn = 0;
let current = null;
function handle(m) {
  const { id, method } = m;
  const params = m.params || {};
  const reply = result => { if (id !== undefined && id !== null) send({ jsonrpc: '2.0', id, result }); };
  switch (method) {
    case 'initialize': reply({ userAgent: 'codex-cli/0.179.0' }); return;
    case 'initialized': return;
    case 'model/list': reply({ data: [{ id: 'fake-model', model: 'fake-model', displayName: 'Fake Model', hidden: false,
      isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low', 'medium', 'high'], inputModalities: ['text'] }], nextCursor: null }); return;
    case 'account/read': reply({ account: { type: 'apiKey' }, requiresOpenaiAuth: true }); return;
    case 'account/rateLimits/read': reply({}); return;
    case 'mcpServerStatus/list': reply({ data: [], nextCursor: null }); return;
    case 'thread/start': threadId ||= 'thr_fake_' + process.pid + '_' + Math.random().toString(16).slice(2, 8); reply({ thread: { id: threadId }, model: 'fake-model' }); return;
    case 'thread/resume': threadId = params.threadId || threadId || ('thr_fake_' + process.pid); reply({ thread: { id: threadId }, model: 'fake-model' }); return;
    case 'thread/inject_items':
    case 'thread/compact/start': reply({}); return;
    case 'turn/start': {
      const tid = params.threadId || threadId;
      const turnId = 'turn_' + (++nextTurn);
      let text = '';
      try { text = (Array.isArray(params.input) ? params.input : []).map(x => x && typeof x.text === 'string' ? x.text : '').join(' ').trim(); } catch {}
      current = { tid, turnId, text };
      reply({ turn: { id: turnId } });
      const cur = current;
      setTimeout(() => {
        if (current !== cur) return;
        if (cur.text.includes('HOLD')) {
          send({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId, itemId: 'item_' + turnId, delta: 'holding' } });
          return;
        }
        const answer = 'codex-pong:' + cur.text;
        send({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId, itemId: 'item_' + turnId, delta: answer } });
        setTimeout(() => {
          if (current !== cur) return;
          send({ method: 'item/completed', params: { threadId: tid, turnId, item: { id: 'item_' + turnId, type: 'agentMessage', text: answer } } });
          send({ method: 'turn/completed', params: { threadId: tid, turnId, turn: { id: turnId, status: 'completed',
            items: [{ id: 'item_' + turnId, type: 'agentMessage', text: answer }] } } });
          current = null;
        }, 20);
      }, 30);
      return;
    }
    case 'turn/interrupt': {
      reply({});
      const cur = current;
      if (cur) {
        setTimeout(() => {
          if (current !== cur) return;
          send({ method: 'turn/completed', params: { threadId: cur.tid, turnId: cur.turnId,
            turn: { id: cur.turnId, status: 'interrupted', items: [] } } });
          current = null;
        }, 20);
      }
      return;
    }
    default:
      if (id !== undefined && id !== null) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported' } });
  }
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  handle(m);
}).on('close', () => process.exit(0));
`;

const PI_CLI = String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('1.11.0'); process.exit(0); }
const argOf = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const provider = process.env.COSYEE_PI_PROVIDER || 'cosyee-custom';
const sessionDir = argOf('--session-dir');
let sessionFile = argOf('--session');
if (!sessionFile && sessionDir) sessionFile = path.join(sessionDir, 'fake-' + process.pid + '.jsonl');
const guest = !!process.env.COSYEE_PI_PIPE;
if (guest && process.env.PI_CODING_AGENT_DIR) {
  try { fs.appendFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'guest-runs.jsonl'),
    JSON.stringify({ kind: 'pi', exe: process.argv[1], pid: process.pid, argv: argv.slice(0, 6), at: Date.now() }) + '\n'); } catch {}
}
if (sessionFile) {
  try {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    if (!fs.existsSync(sessionFile) || fs.statSync(sessionFile).size === 0) {
      fs.appendFileSync(sessionFile, JSON.stringify({ type: 'session', id: 'fake', cwd: process.cwd(), at: Date.now() }) + '\n');
    }
  } catch {}
}
function writeSession(obj) {
  if (!sessionFile) return;
  try { fs.mkdirSync(path.dirname(sessionFile), { recursive: true }); fs.appendFileSync(sessionFile, JSON.stringify(obj) + '\n'); } catch {}
}
function handshake() {
  return new Promise((resolve, reject) => {
    if (!process.env.COSYEE_PI_PIPE) return resolve(false);
    const socket = net.connect(process.env.COSYEE_PI_PIPE);
    let seq = 0, buf = '';
    const pending = new Map();
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buf += chunk;
      for (;;) {
        const i = buf.indexOf('\n'); if (i < 0) break;
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m && m.id != null && pending.has(m.id)) {
          const p = pending.get(m.id); pending.delete(m.id);
          if (m.error) p.reject(new Error('bridge error')); else p.resolve(m.result);
        }
      }
    });
    socket.on('error', reject);
    const request = (method, params = {}) => new Promise((res, rej) => {
      const id = ++seq; pending.set(id, { resolve: res, reject: rej });
      socket.write(JSON.stringify({ id, method, params }) + '\n');
    });
    (async () => {
      try { await request('tools/list', {}); await request('ready', { tools: [], activeTools: [] }); resolve(true); }
      catch (e) { reject(e); }
    })();
  });
}
let current = null;
function respond(id, data) { process.stdout.write(JSON.stringify({ type: 'response', id, success: true, data }) + '\n'); }
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function handle(m) {
  const { type, id } = m;
  switch (type) {
    case 'get_state': respond(id, { sessionFile: sessionFile || '', model: { provider, id: 'fake-model' }, thinkingLevel: 'off' }); return;
    case 'get_available_models': respond(id, { models: [{ id: 'fake-model', name: 'Fake Model', provider, reasoning: false, input: ['text'], contextWindow: 128000 }] }); return;
    case 'get_available_thinking_levels': respond(id, { levels: ['off'] }); return;
    case 'set_model':
    case 'set_thinking_level': respond(id, {}); return;
    case 'get_commands': respond(id, { commands: [] }); return;
    case 'get_session_stats': respond(id, { contextUsage: { tokens: 0, contextWindow: 128000 } }); return;
    case 'prompt': {
      const text = typeof m.message === 'string' ? m.message : '';
      respond(id, {});
      const hold = text.includes('HOLD');
      const answer = 'pi-pong:' + text;
      const cur = { hold, id, answered: false };
      current = cur;
      setTimeout(() => {
        if (current !== cur) return;
        emit({ type: 'agent_start' });
        emit({ type: 'message_update', message: { role: 'assistant' },
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: hold ? 'holding' : answer } });
        if (hold) return;
        emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }], stopReason: 'stop',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
          responseId: 'resp_' + Date.now(), id: 'msg_' + Date.now() } });
        writeSession({ type: 'message', id: 'msg_' + Date.now(), message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
        emit({ type: 'agent_settled', aborted: false });
        current = null;
      }, 30);
      return;
    }
    case 'abort': {
      respond(id, {});
      const cur = current;
      if (cur && cur.hold) {
        setTimeout(() => {
          if (current !== cur) return;
          emit({ type: 'agent_settled', aborted: true });
          current = null;
        }, 20);
      }
      return;
    }
    default: respond(id, {});
  }
}
const run = () => readline.createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  handle(m);
}).on('close', () => process.exit(0));
handshake().then(run, e => { console.error('bridge handshake failed', String(e)); process.exit(1); });
`;

const SOCKS_PY = String.raw`
import os, signal, socket, struct, sys, select
signal.signal(signal.SIGCHLD, signal.SIG_IGN)
host, port = sys.argv[1], int(sys.argv[2])
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind((host, port)); srv.listen(64)
def recvn(c, n):
    b = b''
    while len(b) < n:
        d = c.recv(n - len(b))
        if not d: raise OSError('eof')
        b += d
    return b
def relay(a, b):
    while True:
        r, _, _ = select.select([a, b], [], [], 30)
        if not r: return
        for s in r:
            d = s.recv(65536)
            if not d: return
            (b if s is a else a).sendall(d)
def handle(c):
    try:
        c.settimeout(15)
        ver, n = recvn(c, 2)
        if ver != 5: return
        recvn(c, n)
        c.sendall(b'\x05\x00')
        ver, cmd, rsv, atyp = recvn(c, 4)
        if ver != 5 or cmd != 1: return
        if atyp == 1: addr = socket.inet_ntoa(recvn(c, 4))
        elif atyp == 3:
            ln = recvn(c, 1)[0]; addr = recvn(c, ln).decode()
        elif atyp == 4: addr = socket.inet_ntop(socket.AF_INET6, recvn(c, 16))
        else: return
        p = struct.unpack('!H', recvn(c, 2))[0]
        out = socket.socket(socket.AF_INET6 if ':' in addr else socket.AF_INET, socket.SOCK_STREAM)
        out.settimeout(15)
        out.connect((addr, p))
        try:
            with open('/tmp/vmchain-socks-targets.log', 'a') as f: f.write(f'{addr}:{p}\n')
        except Exception: pass
        c.sendall(b'\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00')
        c.setblocking(True); out.setblocking(True)
        relay(c, out)
    except Exception as e:
        try:
            sys.stderr.write('ERR ' + repr(e) + '\n'); sys.stderr.flush()
        except Exception: pass
    finally:
        try: c.close()
        except Exception: pass
while True:
    c, a = srv.accept()
    pid = os.fork()
    if pid == 0:
        srv.close()
        handle(c)
        os._exit(0)
    c.close()
`;

function makeFakeHostClis(root: string) {
  const binDir = path.join(root, 'cosyee-fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const codexJs = path.join(binDir, 'fake-codex.mjs');
  const piJs = path.join(binDir, 'fake-pi.mjs');
  fs.writeFileSync(codexJs, CODEX_CLI);
  fs.writeFileSync(piJs, PI_CLI);
  const codexCmd = path.join(binDir, 'codex.cmd');
  const piCmd = path.join(binDir, 'pi.cmd');
  const wrapper = (js: string) => `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`;
  fs.writeFileSync(codexCmd, wrapper(codexJs));
  fs.writeFileSync(piCmd, wrapper(piJs));
  return { codexCmd, piCmd };
}

function setupEnv(root: string) {
  const dirs = {
    home: path.join(root, 'cosyee-home'),
    user: path.join(root, 'cosyee-user'),
    appdata: path.join(root, 'cosyee-appdata'),
    localappdata: path.join(root, 'cosyee-localappdata'),
    temp: path.join(root, 'cosyee-temp'),
    claude: path.join(root, 'cosyee-claude'),
    project: path.join(root, 'cosyee-project'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const { codexCmd, piCmd } = makeFakeHostClis(root);
  for (const [k, v] of Object.entries({
    COSYEE_HOME: dirs.home, HOME: dirs.user, USERPROFILE: dirs.user, APPDATA: dirs.appdata,
    LOCALAPPDATA: dirs.localappdata, TEMP: dirs.temp, TMP: dirs.temp, CLAUDE_CONFIG_DIR: dirs.claude,
    COSYEE_CODEX: codexCmd, COSYEE_PI: piCmd, COSYEE_ENGINE_V2: setting,
    COSYEE_NO_PRICING_FETCH: '1', COSYEE_NO_UPSTREAM_FETCH: '1',
  })) vi.stubEnv(k, v);
  return dirs;
}

function readEnv() {
  return {
    home: process.env.COSYEE_HOME!,
    user: process.env.HOME!,
    appdata: process.env.APPDATA!,
    localappdata: process.env.LOCALAPPDATA!,
    temp: process.env.TEMP!,
    claude: process.env.CLAUDE_CONFIG_DIR!,
  };
}

async function jsonFetch(url: string, init?: RequestInit) {
  const r = await fetch(url, init);
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, text };
}

async function postJson(url: string, body: unknown) {
  return jsonFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function findAccount(body: any, label: string): any {
  const list = Array.isArray(body) ? body : Array.isArray(body?.list) ? body.list : [];
  return list.find((a: any) => a && (a.label === label || a.id === label));
}

async function waitFor<T>(fn: () => T | Promise<T>, ms: number, label: string): Promise<T> {
  const end = Date.now() + ms;
  let lastErr: any;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('等待超时: ' + label + (lastErr ? ' / ' + String(lastErr) : ''));
}

function connectWs(srv: RunningServer) {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
  const frames: any[] = [];
  ws.on('message', data => {
    try { frames.push(JSON.parse(data.toString())); } catch { /* ignore */ }
  });
  const opened = new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    ws, frames,
    async open() { await opened; },
    send(obj: unknown) { ws.send(JSON.stringify(obj)); },
    close() { try { ws.terminate(); } catch { /* ignore */ } },
  };
}

function runnerIdle(srv: RunningServer, sid: string): boolean {
  const r = (srv.manager as any).runners.get(sid);
  return !!r && r.status === 'idle';
}

async function waitAnswer(srv: RunningServer, ws: ReturnType<typeof connectWs>, sid: string, answer: string, ms = 120_000) {
  await waitFor(() => {
    const hit = ws.frames.some(f => JSON.stringify(f).includes(answer));
    return hit && runnerIdle(srv, sid);
  }, ms, `answer ${answer}`);
}

async function createAccounts(srv: RunningServer, dirs: ReturnType<typeof readEnv>) {
  const base = `http://127.0.0.1:${srv.port}`;
  const modelsSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model', slug: 'fake-model', name: 'Fake Model' }] }));
  });
  await new Promise<void>(resolve => modelsSrv.listen(0, '127.0.0.1', resolve));
  const modelsPort = (modelsSrv.address() as any).port;
  try {
    const cLogin = await postJson(base + '/api/codex-accounts/login',
      { method: 'apiKey', apiKey: 'sk-fake-codex-key', label: 'fake-codex' });
    expect(cLogin.status).toBe(200);
    const codexEntry = await waitFor(async () => {
      const r = await jsonFetch(base + '/api/codex-accounts');
      return findAccount(r.body, 'fake-codex');
    }, 30_000, 'codex account');
    const codexId = codexEntry.id as string;

    const pLogin = await postJson(base + '/api/pi-accounts/login',
      { method: 'custom', baseUrl: `http://127.0.0.1:${modelsPort}`, apiKey: 'sk-fake-pi-key', models: ['fake-model'], label: 'fake-pi' });
    expect(pLogin.status).toBe(200);
    const piEntry = await waitFor(async () => {
      const r = await jsonFetch(base + '/api/pi-accounts');
      return findAccount(r.body, 'fake-pi');
    }, 30_000, 'pi account');
    const piId = piEntry.id as string;

    const codexDir = path.join(dirs.home, 'codex-accounts', codexId);
    const piDir = path.join(dirs.home, 'pi-accounts', piId);
    expect(fs.existsSync(path.join(codexDir, 'auth.json'))).toBe(true);
    expect(fs.existsSync(path.join(piDir, 'auth.json'))).toBe(true);
    expect(fs.existsSync(path.join(piDir, 'models.json'))).toBe(true);
    return { codexId, piId, codexDir, piDir, closeModels: () => new Promise<void>(r => modelsSrv.close(() => r())) };
  } catch (e) {
    await new Promise<void>(r => modelsSrv.close(() => r()));
    throw e;
  }
}

async function waitRunnerIdle(srv: RunningServer, sid: string, ms = 60_000) {
  await waitFor(() => runnerIdle(srv, sid), ms, `runner idle ${sid}`);
}

async function sendAndWait(srv: RunningServer, ws: ReturnType<typeof connectWs>, sid: string, cwd: string,
  text: string, config: any, expectPong: string, isNew = false) {
  const from = ws.frames.length;
  ws.send({ t: 'send', sessionId: sid, cwd, text,
    config: { ...config, ...(isNew ? { engine: config.engine } : {}) }, isNew });
  await waitAnswer(srv, ws, sid, expectPong);
  return from;
}

const roots: string[] = [];
let srv: RunningServer | undefined;

afterEach(async () => {
  if (!enabled) return;
  try { await srv?.stop(); } catch { /* ignore */ }
  srv = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (box.name && target) cleanupTestVm(target);
  for (const r of roots.splice(0)) {
    try {
      if (path.basename(r).startsWith('cosyee-')) fs.rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch { /* ignore */ }
  }
  box.name = ''; box.disk = ''; box.currentVm = null; box.requested = [];
  box.ensureCalls = 0; box.progress = []; box.execs = [];
});

it.runIf(enabled)('启动不安装、特性锁定、未绑定出口拒绝且不创建虚拟机', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vmchain-start-'));
  roots.push(root);
  const dirs = setupEnv(root);
  const cwd = dirs.project;
  box.name = target!.name;
  box.disk = target!.disk;
  expect(registeredBasePath(box.name)).toBe('');
  expect(fs.existsSync(box.disk)).toBe(false);

  srv = await startServer({ port: 0, webDist: null, stateFile: path.join(dirs.home, 'state.json') });
  srv.workspaces.add(cwd);
  const base = `http://127.0.0.1:${srv.port}`;
  expect(box.requested.length).toBe(1);
  expect(box.requested[0]!.name).toBe('cosyee-engine-v2');
  expect(box.ensureCalls).toBe(0);
  expect(fs.existsSync(box.disk)).toBe(false);

  const feat = await jsonFetch(base + '/api/features');
  expect(feat.status).toBe(200);
  expect(feat.body.features.engineV2).toMatchObject({ active: true, locked: true });

  const view = await jsonFetch(base + routes.view);
  expect(view.status).toBe(200);
  expect(view.body.vm.state).toBe('missing');

  const accounts = await createAccounts(srv, dirs);
  try {
    const ws = connectWs(srv);
    await ws.open();
    try {
      for (const [engine, account, cfg] of [
        ['codex', accounts.codexId, codexCfg],
        ['pi', accounts.piId, piCfg],
      ] as const) {
        const draft = await postJson(base + '/api/sessions', { cwd, engine, account, config: cfg });
        expect(draft.status).toBe(200);
        const sid = draft.body.sessionId as string;
        const from = ws.frames.length;
        ws.send({ t: 'send', sessionId: sid, cwd, text: `unbound-${engine}`, config: cfg, isNew: true });
        await waitFor(() => {
          const text = JSON.stringify(ws.frames.slice(from));
          return text.includes('请先为账号绑定网络出口') || text.includes('EGRESS_BLOCKED');
        }, 15_000, `unbound rejection ${engine}`);
      }
      expect(box.ensureCalls).toBe(0);
      expect(fs.existsSync(box.disk)).toBe(false);
      const still = await jsonFetch(base + routes.view);
      expect(still.body.vm.state).toBe('missing');
    } finally { ws.close(); }
  } finally { await accounts.closeModels(); }
}, 120_000);

it.runIf(enabled)('安装后 Codex/Pi 在虚拟机内首发、续发、取消、重启续发，停止无残留且复用虚拟机', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vmchain-e2e-'));
  roots.push(root);
  const dirs = setupEnv(root);
  const cwd = dirs.project;
  box.name = target!.name;
  box.disk = target!.disk;
  const stateFile = path.join(dirs.home, 'state.json');
  expect(registeredBasePath(box.name)).toBe('');
  expect(fs.existsSync(box.disk)).toBe(false);

  let socksProc: any;
  let accounts: Awaited<ReturnType<typeof createAccounts>> | undefined;
  try {
    srv = await startServer({ port: 0, webDist: null, stateFile });
    srv.workspaces.add(cwd);
    let base = `http://127.0.0.1:${srv.port}`;
    expect(box.ensureCalls).toBe(0);
    expect(fs.existsSync(box.disk)).toBe(false);
    accounts = await createAccounts(srv, dirs);
    const { codexId, piId, codexDir, piDir } = accounts;

    copyCachedAssets(box.disk);

    const install = await postJson(base + routes.vm, { action: 'install' });
    expect(install.status).toBe(200);
    expect(install.body.state).toBe('running');
    expect(box.ensureCalls).toBeGreaterThanOrEqual(1);
    const vm = box.currentVm;
    const probe = await vm.exec(['/bin/bash', '-ec', 'node -v; mihomo -v; cat /opt/engine/version; stat -c "%n %Y" /opt/engine/version /usr/local/bin/mihomo']);
    expect(probe.code).toBe(0);
    expect(probe.stdout).toContain('v24.24.0');
    expect(probe.stdout).toContain('v1.19.35 ');
    expect(probe.stdout).toContain('1-node24.24.0');

    const codexSpec = { kind: 'npm', package: '@openai/codex', bin: 'codex', version: codexVersion };
    const piSpec = { kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: piVersion };
    const cliRoot = (spec: any) => '/opt/engine/cli-' + createHash('sha256').update(JSON.stringify(spec)).digest('hex');
    for (const [spec, content] of [[codexSpec, CODEX_CLI], [piSpec, PI_CLI]] as const) {
      const dir = cliRoot(spec);
      const script = `${dir}/bin/${spec.bin}`;
      const b64 = Buffer.from(content, 'utf8').toString('base64') + '\n';
      const put = await vm.exec(['/bin/bash', '-ec', `mkdir -p '${dir}/bin' && base64 -d > '${script}' && chmod 755 '${script}'`], { input: b64 });
      expect(put.code).toBe(0);
    }
    const socksPut = await vm.exec(['/bin/bash', '-ec', `base64 -d > /opt/engine/vmchain-socks.py <<'EOF'\n${Buffer.from(SOCKS_PY, 'utf8').toString('base64')}\nEOF\nchmod 755 /opt/engine/vmchain-socks.py`]);
    expect(socksPut.code).toBe(0);
    socksProc = vm.spawn(['/usr/bin/python3', '-I', '-u', '/opt/engine/vmchain-socks.py', '127.0.0.1', '1081']);
    socksProc.child.stdout?.resume();
    socksProc.child.stderr?.resume();

    const member = (type: string, accountId: string) => ({ kind: 'account', type, accountId });
    const changes = [
      { op: 'node.add', id: 'node1', uri: 'socks5://127.0.0.1:1081' },
      { op: 'namespace.create', id: 'ns1', name: 'lab', nodeId: 'node1' },
      { op: 'bind', member: member('codex', codexId), namespaceId: 'ns1' },
      { op: 'bind', member: member('pi', piId), namespaceId: 'ns1' },
    ];
    const preview = await postJson(base + routes.preview, { version: 0, changes });
    expect(preview.status).toBe(200);
    const applied = await postJson(base + routes.apply, { version: 0, changes, token: preview.body.token });
    expect(applied.status).toBe(200);

    let tested = false;
    for (let attempt = 1; attempt <= 3 && !tested; attempt++) {
      const t = await postJson(base + routes.test, { nodeId: 'node1' });
      if (t.status === 200 && t.body?.exit?.ip) tested = true;
      else await new Promise(r => setTimeout(r, 500));
    }
    expect(tested).toBe(true);

    let codexSid = '';
    let piSid = '';
    const ws = connectWs(srv);
    await ws.open();
    try {
      // ── Codex ──
      const codexDraft = await postJson(base + '/api/sessions', { cwd, engine: 'codex', account: codexId, config: codexCfg });
      expect(codexDraft.status).toBe(200);
      codexSid = codexDraft.body.sessionId as string;
      ws.send({ t: 'send', sessionId: codexSid, cwd, text: 'codex first', config: codexCfg, isNew: true });
      await waitAnswer(srv, ws, codexSid, 'codex-pong:codex first', 180_000);
      await sendAndWait(srv, ws, codexSid, cwd, 'codex second', codexCfg, 'codex-pong:codex second');
      const codexCancelledFrom = ws.frames.length;
      ws.send({ t: 'send', sessionId: codexSid, cwd, text: 'codex HOLD cancel', config: codexCfg, isNew: false });
      await waitFor(() => JSON.stringify(ws.frames.slice(codexCancelledFrom)).includes('holding'), 30_000, 'codex holding');
      ws.send({ t: 'interrupt', sessionId: codexSid });
      await waitRunnerIdle(srv, codexSid, 30_000);
      await sendAndWait(srv, ws, codexSid, cwd, 'codex after cancel', codexCfg, 'codex-pong:codex after cancel');

      // ── Pi ──
      const piDraft = await postJson(base + '/api/sessions', { cwd, engine: 'pi', account: piId, config: piCfg });
      expect(piDraft.status).toBe(200);
      piSid = piDraft.body.sessionId as string;
      ws.send({ t: 'send', sessionId: piSid, cwd, text: 'pi first', config: piCfg, isNew: true });
      await waitAnswer(srv, ws, piSid, 'pi-pong:pi first', 180_000);
      await sendAndWait(srv, ws, piSid, cwd, 'pi second', piCfg, 'pi-pong:pi second');
      const piCancelledFrom = ws.frames.length;
      ws.send({ t: 'send', sessionId: piSid, cwd, text: 'pi HOLD cancel', config: piCfg, isNew: false });
      await waitFor(() => JSON.stringify(ws.frames.slice(piCancelledFrom)).includes('holding'), 30_000, 'pi holding');
      ws.send({ t: 'interrupt', sessionId: piSid });
      await waitRunnerIdle(srv, piSid, 30_000);
      await sendAndWait(srv, ws, piSid, cwd, 'pi after cancel', piCfg, 'pi-pong:pi after cancel');

      const codexRuns = fs.readFileSync(path.join(codexDir, 'guest-runs.jsonl'), 'utf8');
      const piRuns = fs.readFileSync(path.join(piDir, 'guest-runs.jsonl'), 'utf8');
      expect(codexRuns).toContain('/cli/bin/codex');
      expect(piRuns).toContain('/cli/bin/pi');
      expect(piRuns).toContain('/home/engine/.pi/agent/sessions');
    } finally { ws.close(); }

    const assetStats = [assets.rootfs, assets.node, assets.mihomo].map(spec => {
      const st = fs.statSync(path.join(box.disk, spec.sha256, 'asset'));
      return { label: spec.label, size: st.size, mtimeMs: st.mtimeMs };
    });
    const beforeRestart = await vm.exec(['/bin/bash', '-ec', 'stat -c "%n %Y %s" /opt/engine/version /usr/local/bin/mihomo']);
    const ensureCallsBefore = box.ensureCalls;
    const execsBefore = box.execs.length;
    const progressBefore = box.progress.length;

    await srv.stop();
    srv = undefined;
    const stoppedStatus = await box.currentVm.status();
    expect(stoppedStatus.state).toBe('stopped');
    expect(runningDistros()).not.toContain(box.name);

    srv = await startServer({ port: 0, webDist: null, stateFile });
    srv.workspaces.add(cwd);
    base = `http://127.0.0.1:${srv.port}`;
    expect(box.ensureCalls).toBe(ensureCallsBefore);
    const viewAfterRestart = await jsonFetch(base + routes.view);
    expect(['stopped', 'missing']).toContain(viewAfterRestart.body.vm.state);
    const restartStart = await postJson(base + routes.vm, { action: 'start' });
    expect(restartStart.status).toBe(200);
    expect(restartStart.body.state).toBe('running');
    expect(box.ensureCalls).toBe(ensureCallsBefore + 1);
    const vm2 = box.currentVm;
    socksProc = vm2.spawn(['/usr/bin/python3', '-I', '-u', '/opt/engine/vmchain-socks.py', '127.0.0.1', '1081']);
    socksProc.child.stdout?.resume();
    socksProc.child.stderr?.resume();

    const ws2 = connectWs(srv);
    await ws2.open();
    try {
      await sendAndWait(srv, ws2, codexSid, cwd, 'codex after restart', codexCfg, 'codex-pong:codex after restart');
      await sendAndWait(srv, ws2, piSid, cwd, 'pi after restart', piCfg, 'pi-pong:pi after restart');
    } finally { ws2.close(); }

    expect(box.ensureCalls).toBeGreaterThanOrEqual(ensureCallsBefore + 1);
    const newProgress = box.progress.slice(progressBefore).filter(p => p.phase !== 'stop');
    expect(newProgress.some(p => String(p.reason ?? '').includes('下载'))).toBe(false);
    expect(newProgress.every(p => typeof p.progress !== 'number' || p.progress >= 0.5)).toBe(true);
    const ensureStarts = newProgress.filter(p => p.phase === 'ensure-start').map(p => p.at as number);
    const ensureEnds = newProgress.filter(p => p.phase === 'ensure-end').map(p => p.at as number);
    const ensureMs = ensureEnds.map((t, i) => t - (ensureStarts[i] ?? t));
    for (const ms of ensureMs) expect(ms).toBeLessThan(60_000);
    const newExecs = box.execs.slice(execsBefore).map(e => e.cmd.join(' '));
    expect(newExecs.some(c => /apt-get|tar -xJf|--import/.test(c))).toBe(false);
    for (const spec of [assets.rootfs, assets.node, assets.mihomo]) {
      const st = fs.statSync(path.join(box.disk, spec.sha256, 'asset'));
      expect(st.mtimeMs).toBe(assetStats.find(s => s.label === spec.label)!.mtimeMs);
    }
    const afterRestart = await vm2.exec(['/bin/bash', '-ec', 'stat -c "%n %Y %s" /opt/engine/version /usr/local/bin/mihomo']);
    expect(afterRestart.stdout).toBe(beforeRestart.stdout);
  } finally {
    try { accounts?.closeModels(); } catch { /* ignore */ }
    try { await srv?.stop(); } catch { /* ignore */ }
    srv = undefined;
    try {
      if (box.name && registeredBasePath(box.name)) {
        const ps = execFileSync(wslExe, ['-d', box.name, '-u', 'root', '--exec', '/bin/bash', '-c',
          `ps -eo pid,args | grep -E 'host\\.mjs|sandbox\\.py|/cli/bin/(codex|pi)|cosyee-pi|vmchain-socks' | grep -v grep || true`],
        { encoding: 'utf8', windowsHide: true });
        expect(ps.trim()).toBe('');
        execFileSync(wslExe, ['--terminate', box.name], { windowsHide: true });
        expect(runningDistros()).not.toContain(box.name);
      }
    } catch { /* ignore */ }
    try { await socksProc?.stop?.({ graceMs: 500 }); } catch { /* distro may be terminated already */ }
    if (target) cleanupTestVm(target);
  }
}, 1800_000);
