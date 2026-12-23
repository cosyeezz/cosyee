// 真 Manager、真宿主、真引擎库、真 Claude 适配器，只有命令行是假程序。仅供测试。
// 崩溃用“断点处复制数据目录，再用新实例打开副本”模拟，旧实例之后写什么都影响不到副本。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import type { SessionConfig, StopInfo } from '@cosyee/shared';
import { Manager, type SessionConfigStore } from '../../claude/manager.js';
import { QueueStore } from '../../claude/queueStore.js';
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
if (id) {
  trace({ start: id, resume: argv.includes('--resume') });
  // 与真实命令行一致：没有历史不能续接，已有历史不能用同一编号新建。
  if (argv.includes('--resume') !== fs.existsSync(file)) { process.stderr.write('session mismatch'); process.exit(1); }
}
const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
let parentUuid = lines.length ? lines[lines.length - 1].uuid : null, held = false, buffer = '';
const save = m => { fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { ...m, uuid: m.uuid || crypto.randomUUID(), parentUuid, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString() };
  fs.appendFileSync(file, JSON.stringify(row) + '\n'); lines.push(row); parentUuid = row.uuid; };
const say = text => { const m = { type: 'assistant', message: { role: 'assistant', id: 'm' + crypto.randomUUID(), model: 'sonnet',
  content: [{ type: 'text', text }], usage: { input_tokens: 20, output_tokens: 5 } } }; save(m); send(m); };
const done = (extra = {}) => { held = false; send({ type: 'result', subtype: 'success', is_error: false, session_id: id,
  stop_reason: 'end_turn', result: '', usage: { input_tokens: 3, output_tokens: 7 }, ...extra }); };
process.stdin.on('data', d => {
  buffer += d;
  for (let i; (i = buffer.indexOf('\n')) >= 0;) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (m.type === 'user') {
      const text = m.message.content.map(c => c.text || '').join('');
      trace({ user: text, uuid: m.uuid });
      if (held && m.priority === 'next') { send({ ...m, isReplay: true }); say('插话:' + text); done(); continue; }
      save(m);
      send({ type: 'system', subtype: 'init', session_id: id, model: 'sonnet', tools: [] });
      say('回复:' + text);
      if (text.includes('HOLD')) held = true; else done();
    } else if (m.type === 'control_request') {
      const r = m.request;
      const ok = (response = {}) => send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response } });
      if (r.subtype === 'initialize') ok({ models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'high'] }] });
      else if (r.subtype === 'get_settings') ok({ applied: { model: 'sonnet', effort: 'low' } });
      else if (r.subtype === 'interrupt') { ok(); if (held) setImmediate(() => done({ stop_reason: 'aborted' })); }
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

export interface Trace { start?: string; resume?: boolean; user?: string; uuid?: string; rewind?: string }
export interface Host {
  manager: Manager; dual: DualApplication; stops: StopStore; queues: QueueStore; dots: DotState;
  home: string; cwd: string; errors: string[];
  readonly store: DualApplication['local']['store'];
  readonly stop: StopInfo | null;
  history(id?: string): string;
  send(text: string, id?: string, isNew?: boolean): string;
  close(): Promise<void>;
}

export function crashFixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-crash-')));
  const cwd = path.join(root, 'work');
  const trace = path.join(root, 'trace.jsonl');
  fs.mkdirSync(cwd);
  const js = path.join(root, 'cli.cjs');
  fs.writeFileSync(js, source);
  const win = process.platform === 'win32';
  const bin = path.join(root, win ? 'claude.cmd' : 'claude');
  fs.writeFileSync(bin, win ? `@"${process.execPath}" "%~dp0cli.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv('COSYEE_CLAUDE', bin);
  vi.stubEnv('TEST_CLI_TRACE', trace);
  const hosts: Host[] = [];
  let generation = 0;
  let current = '';

  /** 每次都用独立目录。from 省略时是全新环境 */
  function boot(from?: string): Host {
    const home = path.join(root, 'run' + ++generation);
    if (from) fs.cpSync(from, home, { recursive: true, filter: file => !file.endsWith('-shm') });
    const base = path.join(home, 'claude');
    const dir = path.join(home, 'state');
    fs.mkdirSync(path.join(base, 'projects', encodeCwd(cwd)), { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
    vi.stubEnv('COSYEE_HOME', dir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', base);
    current = home;
    const state = new StateStore(path.join(dir, 'state.json'));
    const dots = new DotState(state);
    const stops = new StopStore(state);
    const queues = new QueueStore(dir);
    const sessions = new Sessions(dots);
    const accounts = {
      listAsync: async () => ({ list: [{ id: 'a', label: 'A', loggedIn: true, active: true }] }),
      dirFor: (id: string) => id === 'a' ? base : undefined,
      activeId: () => 'a', subagentClaudeId: () => 'a', sessionAccountState: () => ({ id: 'a', missing: false }),
      resolveApi: () => null, resolve: () => ({ id: 'a', dir: base }), prepare() {}, bind() {},
    };
    const dual = new DualApplication(() => ({ accounts, database: path.join(dir, 'engine.db'),
      codexAccounts: { list: () => ({ list: [] }), accountFor: () => null } }) as unknown as Omit<LocalDualOptions, 'createAppTools'>);
    const manager = new Manager({ dual, dots, stops, queues, sessions, store: state, retryPollMs: 0, deferRecover: true,
      accounts: accounts as never, engines: new SessionEngines(path.join(dir, 'bindings.json')),
      configs: { get: () => CONFIG, set() {} } as unknown as SessionConfigStore });
    manager['cwdOf'].set(SID, cwd);
    const errors: string[] = [];
    manager['subs'].set(SID, new Set([{ send: (m: { t: string; message?: string }) => { if (m.t === 'error') errors.push(m.message!); } }]) as never);
    let closed: Promise<void> | undefined;
    const host: Host = { manager, dual, stops, queues, dots, home, cwd, errors,
      get store() { return dual.local.store; },
      get stop(): StopInfo | null { return stops.get(SID); },
      history: (id = SID) => path.join(base, 'projects', encodeCwd(cwd), id + '.jsonl'),
      send(text: string, id: string = crypto.randomUUID(), isNew = false) {
        manager['sendInternal'](SID, cwd, text, CONFIG, { msgId: id, mode: 'later', isNew });
        return id;
      },
      close: () => closed ??= (async () => { await manager.shutdown(); await dual.dispose(); })(),
    };
    hosts.push(host);
    return host;
  }
  /** 此刻断电：返回可再次打开的副本 */
  function crash(): string {
    const copy = path.join(root, 'crash' + ++generation);
    fs.cpSync(current, copy, { recursive: true, filter: file => !file.endsWith('-shm') });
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
    historyOf: (home: string, id = SID) => path.join(home, 'claude', 'projects', encodeCwd(cwd), id + '.jsonl'),
    databaseOf: (home: string) => path.join(home, 'state', 'engine.db'),
    /** 假命令行收到的用户消息 */
    received: () => read().filter(t => t.user !== undefined).map(t => t.user!),
    starts: () => read().filter(t => t.start),
    rewinds: () => read().filter(t => t.rewind).map(t => t.rewind!),
    clear: () => fs.rmSync(trace, { force: true }),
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
