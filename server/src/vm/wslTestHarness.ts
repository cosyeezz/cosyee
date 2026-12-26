// 实机 WSL2 测试共用搭建：伪 VM 宿主、合成账号 CLI、HTTP/WebSocket 小工具。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { expect, vi } from 'vitest';
import WebSocket from 'ws';
import { fault } from '../engine/contract.js';
import type { RunningServer } from '../server.js';

export const wslVmBox = {
  name: '', disk: '', currentVm: null as any,
  requested: [] as { name: string; disk: string }[],
  ensureCalls: 0, progress: [] as any[], execs: [] as { cmd: string[]; at: number }[],
  failEnsure: '',
};

export function resetWslVmBox(): void {
  wslVmBox.name = ''; wslVmBox.disk = ''; wslVmBox.currentVm = null; wslVmBox.requested = [];
  wslVmBox.ensureCalls = 0; wslVmBox.progress = []; wslVmBox.execs = []; wslVmBox.failEnsure = '';
}

export function mockedVmHost(real: typeof import('./vm.js')) {
  return (options: any, platform?: NodeJS.Platform) => {
    if (options?.name !== 'cosyee-engine-v2') return real.createVmHost(options, platform);
    wslVmBox.requested.push({ name: options.name, disk: options.disk });
    const vm = real.createVmHost({ ...options, name: wslVmBox.name, disk: wslVmBox.disk }, platform);
    const wrapped: any = {
      ...vm,
      ensure: async (o?: any) => {
        wslVmBox.ensureCalls++;
        wslVmBox.progress.push({ at: Date.now(), phase: 'ensure-start' });
        if (wslVmBox.failEnsure) {
          wslVmBox.progress.push({ at: Date.now(), phase: 'ensure-failed' });
          throw fault('ENGINE_UNAVAILABLE', wslVmBox.failEnsure);
        }
        try {
          return await vm.ensure({
            ...o,
            onProgress: (s: any) => { wslVmBox.progress.push({ at: Date.now(), ...s }); o?.onProgress?.(s); },
          });
        } finally {
          wslVmBox.progress.push({ at: Date.now(), phase: 'ensure-end' });
        }
      },
      exec: async (cmd: string[], o?: any) => { wslVmBox.execs.push({ cmd, at: Date.now() }); return vm.exec(cmd, o); },
      stop: async () => { wslVmBox.progress.push({ at: Date.now(), phase: 'stop' }); return vm.stop(); },
    };
    wslVmBox.currentVm = wrapped;
    return wrapped;
  };
}

// ── 合成 CLI：宿主（登录/探测/模型列表）与客体（app-server / Pi RPC + 扩展握手）共用同一脚本 ──


export const CODEX_CLI = String.raw`#!/usr/bin/env node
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

export const PI_CLI = String.raw`#!/usr/bin/env node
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

export function makeFakeHostClis(root: string) {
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

/** 建好隔离目录，并把运行位置记成虚拟机。 */
export function setupEnv(root: string) {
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
  fs.writeFileSync(path.join(dirs.home, 'state.json'), JSON.stringify({ features: { placement: 'wsl2' } }));
  const programFiles = path.join(root, 'cosyee-empty-program-files');
  fs.mkdirSync(programFiles, { recursive: true });
  const { codexCmd, piCmd } = makeFakeHostClis(root);
  for (const [k, v] of Object.entries({
    COSYEE_HOME: dirs.home, HOME: dirs.user, USERPROFILE: dirs.user, APPDATA: dirs.appdata,
    LOCALAPPDATA: dirs.localappdata, TEMP: dirs.temp, TMP: dirs.temp, CLAUDE_CONFIG_DIR: dirs.claude,
    ProgramFiles: programFiles,
    COSYEE_CODEX: codexCmd, COSYEE_PI: piCmd,
    COSYEE_NO_PRICING_FETCH: '1', COSYEE_NO_UPSTREAM_FETCH: '1',
  })) vi.stubEnv(k, v);
  return dirs;
}

export function readEnv() {
  return {
    home: process.env.COSYEE_HOME!,
    user: process.env.HOME!,
    appdata: process.env.APPDATA!,
    localappdata: process.env.LOCALAPPDATA!,
    temp: process.env.TEMP!,
    claude: process.env.CLAUDE_CONFIG_DIR!,
  };
}

export async function jsonFetch(url: string, init?: RequestInit) {
  const r = await fetch(url, init);
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, text };
}

export async function postJson(url: string, body: unknown) {
  return jsonFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

export function findAccount(body: any, label: string): any {
  const list = Array.isArray(body) ? body : Array.isArray(body?.list) ? body.list : [];
  return list.find((a: any) => a && (a.label === label || a.id === label));
}

export async function waitFor<T>(fn: () => T | Promise<T>, ms: number, label: string): Promise<T> {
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

export function connectWebSocket(url: string) {
  const ws = new WebSocket(url);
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

export function connectWs(srv: RunningServer) {
  return connectWebSocket(`ws://127.0.0.1:${srv.port}/ws`);
}

function managedLogin(base: string, options: Record<string, unknown>) {
  return jsonFetch(base + '/api/manage/logins', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-cosyee-ui-client': 'wsl-test-client-controlled' },
    body: JSON.stringify({ ...options, route: { place: 'host' } }),
  });
}

export async function createCodexAccount(srv: RunningServer, label: string, apiKey = 'sk-fake-codex-key') {
  const base = `http://127.0.0.1:${srv.port}`;
  const cLogin = await managedLogin(base, { kind: 'codex', method: 'apiKey', apiKey, label });
  expect(cLogin.status).toBe(200);
  const codexEntry = await waitFor(async () => {
    const r = await jsonFetch(base + '/api/manage/accounts?kind=codex');
    return findAccount(r.body, label);
  }, 30_000, `codex account ${label}`);
  return codexEntry.id as string;
}

export async function createAccounts(srv: RunningServer, dirs: ReturnType<typeof readEnv>) {
  const base = `http://127.0.0.1:${srv.port}`;
  const modelsSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model', slug: 'fake-model', name: 'Fake Model' }] }));
  });
  await new Promise<void>(resolve => modelsSrv.listen(0, '127.0.0.1', resolve));
  const modelsPort = (modelsSrv.address() as any).port;
  try {
    const codexId = await createCodexAccount(srv, 'fake-codex');

    const pLogin = await managedLogin(base,
      { kind: 'pi', method: 'custom', baseUrl: `http://127.0.0.1:${modelsPort}`, apiKey: 'sk-fake-pi-key', extra: { models: ['fake-model'] }, label: 'fake-pi' });
    expect(pLogin.status).toBe(200);
    const piEntry = await waitFor(async () => {
      const r = await jsonFetch(base + '/api/manage/accounts?kind=pi');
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
