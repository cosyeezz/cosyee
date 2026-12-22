// 「整理后交给新会话」：交接设置清洗、Manager 交接流程（校验 / 切号 / 待交接记录 / 指令注入）、
// 新会话按交接设置绑号设模型、到点动作（retry-action 校验 / 到点交接分支）、HTTP 路由。
import { appendSessionMsgFooter } from '@cosyee/shared';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffPref, SessionConfig } from '@cosyee/shared';
import { Manager, retryPromptText, type SessionAccounts } from './claude/manager.js';
import type { DecisionStore } from './claude/decisionStore.js';
import { buildHandoffInstruction, HANDOFF_DECISIONS_NOTE, HANDOFF_NOTES_COPIED_NOTE, HANDOFF_INSTRUCTION } from './claude/handoff.js';
import { Runner } from './claude/runner.js';
import { captureInputs } from './claude/startInputs.js';
import { QueueStore } from './claude/queueStore.js';
import { createHandler, type HttpDeps } from './http.js';
import { CollabDb } from './collab/db.js';
import { Mailbox } from './collab/mailbox.js';
import { SessionMessenger } from './collab/sessionMsg.js';
import { Trash } from './trash.js';
import { Pins } from './pins.js';
import { DotState } from './state.js';
import { StopStore } from './stops.js';
import { SessionEngines } from './engine/sessionEngines.js';
import { CodexEngine } from './engine/codex/index.js';
import { AgyEngine } from './engine/agy/index.js';
import { PiEngine } from './engine/pi/index.js';
import type { BackendResult, BackendRunOptions } from './delegate/backend.js';
import { StateStore, sanitizeHandoffPrefs } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

type Json = Record<string, any>;

const SID = '11111111-1111-4111-8111-111111111111';
const NEW_SID = '55555555-5555-4555-8555-555555555555';
const MSG = 'aaaa1111-1111-4111-8111-111111111111';
const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };
const initFrame = { type: 'system', subtype: 'init', tools: ['Bash', 'Read'] };
const resultOk = { type: 'result', subtype: 'success' };
const startTools = (r: Runner, ...ids: string[]) => r.handleMessage({
  type: 'assistant', message: { content: ids.map(id => ({ type: 'tool_use', id, name: 'Bash', input: {} })) },
});
const finishTool = (r: Runner, id: string) => r.handleMessage({
  type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
});

const stores = new TestStores();
let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-handoff-'));
  // 这两个目录默认在 COSYEE_HOME 之外，空状态库的首次加载也会检查它们。
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(dir, 'accounts'));
  vi.stubEnv('COSYEE_SUBAGENT_ACCOUNTS_DIR', path.join(dir, 'subagents'));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await stores.close();
  // 服务关闭后可能还有异步落盘在收尾，删目录遇 ENOTEMPTY 重试
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeAccounts() {
  const valid = new Set(['default', 'acc-b', 'acc-c']);
  const bindings = new Map<string, string>();
  const api: SessionAccounts & Required<Pick<SessionAccounts, 'boundAccount'>> & { valid: Set<string>; bindings: Map<string, string> } = {
    valid,
    bindings,
    resolve: (sid) => {
      const b = bindings.get(sid);
      if (b && valid.has(b)) return { id: b, dir: b === 'default' ? null : path.join(dir, b) };
      return { id: 'default', dir: null };
    },
    prepare: () => {},
    bind: (sid, account) => {
      bindings.set(sid, account);
    },
    unbind: (sid) => {
      bindings.delete(sid);
    },
    boundAccount: (sid) => {
      const b = bindings.get(sid);
      return b && valid.has(b) ? b : null;
    },
    validateTarget: (id) => {
      if (!valid.has(id)) return { ok: false, code: 404, error: '账号不存在' };
      return { ok: true, dir: id === 'default' ? null : path.join(dir, id) };
    },
  };
  return api;
}

function userText(frame: Json): string {
  const c = frame?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b: any) => b?.text ?? '').join('');
  return '';
}

function makeHarness(opts: {
  now?: () => number;
  deferRecover?: boolean;
  prefs?: Record<string, HandoffPref>;
  sessionDefaults?: SessionConfig | null;
  suggestAccount?: (excludeAccount: string) => { account: string; remainPct: number } | null;
} = {}) {
  const store = stores.track(new StateStore(path.join(dir, 'state.json')));
  const dots = new DotState(store);
  const queues = new QueueStore(dir);
  const stops = new StopStore(store, opts.now ? { now: opts.now } : undefined);
  const accounts = makeAccounts();
  const cfgMap = new Map<string, SessionConfig>();
  const configs = {
    get: (id: string) => cfgMap.get(id) ?? null,
    set: (id: string, c: SessionConfig) => {
      cfgMap.set(id, { ...c });
    },
  };
  const sessions = { findCwd: async (id: string) => (id === SID ? dir : null), locate: async () => null, scan: async () => null } as any;
  const writesBySession = new Map<string, Json[]>();
  const runnersBySession = new Map<string, Runner>();
  vi.spyOn(Runner.prototype, 'start').mockImplementation(function (this: any) {
    if (this.proc) return;
    const writes: Json[] = [];
    writesBySession.set(this.sessionId, writes);
    runnersBySession.set(this.sessionId, this);
    this.proc = {
      pid: undefined,
      stdin: {
        writable: true,
        destroyed: false,
        write: (s: string) => writes.push(JSON.parse(s)),
        end: () => {
          queueMicrotask(() => {
            if (!this.closed) this.onClose(0);
          });
        },
      },
    };
    this.closed = false;
    this.intentional = false;
    this.startBaseDeny = [];
    this._startSnapshot = { profileId: '', inputs: captureInputs(this.startInputSources()) };
    if (this.probeMode) this._status = 'idle';
    else this.setStatus('starting');
  });
  const started: Array<{ from: string; pref: HandoffPref }> = [];
  const handoffOrigins: Record<string, string> = {};
  const sendOrigins: Record<string, string> = {};
  const prefs = opts.prefs ?? {};
  const manager = new Manager({
    dots,
    deferRecover: opts.deferRecover,
    sessions,
    configs,
    queues,
    accounts,
    stops,
    plans: { upsert: () => {}, get: () => undefined, setOrigin: () => {}, setHandoffOrigin: (n, f) => { handoffOrigins[n] = f; }, setSendOrigin: (n, f) => { sendOrigins[n] = f; }, forget: () => {} },
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.suggestAccount ? { suggestAccount: opts.suggestAccount } : {}),
    sessionDefaults: () => (opts.sessionDefaults === undefined ? { model: 'sonnet', effort: 'medium' } : opts.sessionDefaults),
    accountModels: { remembered: () => null, defaults: () => ({ model: 'opus', effort: 'high' }) },
    handoffPrefOf: (a) => prefs[a] ?? null,
    onHandoffStarted: (from, pref) => started.push({ from, pref }),
    timings: { idleMs: 60_000, limboQuietMs: 5000, limboBusyMs: 30_000, interruptKillMs: 500, requestTimeoutMs: 1000 },
  });
  const client = { send: (_m: any) => {} };
  manager.addClient(client);
  const startSession = (sid: string, text = 'hello') => {
    manager.handle(client, { t: 'send', sessionId: sid, cwd: dir, text, config: CFG, id: '00000000-0000-4000-8000-000000000001', isNew: true });
    const r = runnersBySession.get(sid)!;
    r.handleMessage(initFrame);
    return r;
  };
  const waitingStop = (extra: Partial<Parameters<StopStore['set']>[1]> = {}) => ({
    kind: 'rate_limit' as const,
    reason: '已达额度上限',
    attempts: 0,
    state: 'waiting' as const,
    retryAt: Date.now() + 3_600_000,
    cwd: dir,
    account: 'default',
    at: Date.now(),
    ...extra,
  });
  return { store, stops, accounts, configs, manager, queues, writesBySession, runnersBySession, started, handoffOrigins, sendOrigins, startSession, waitingStop };
}

const PREF: HandoffPref = {
  organize: { account: 'acc-b', model: 'opus', effort: 'high' },
  target: { account: 'acc-c', model: 'haiku', effort: 'low' },
};

const SAME_ACCOUNT: HandoffPref = { ...PREF, organize: { ...CFG, account: 'default' } };

/** 真实 Manager / DelegateJobs，只替换委派后端，分别控制每个任务的每次答复。 */
function wrapHarness() {
  const h = makeHarness({ now: () => Date.now() });
  const jobs = h.manager['jobsFor'](SID);
  const sent: Json[] = [];
  const client = { send: (msg: Json) => sent.push(msg) };
  const subscribe = () => h.manager.handle(client, { t: 'subscribe', sessionId: SID });
  const states = () => sent.filter(m => m.t === 'handoff').map(m => m.info);
  const child = async (name: string, waitForRun = true) => {
    const runs: { o: BackendRunOptions; finish: (text: string) => void }[] = [];
    const backend = {
      id: 'fake', label: 'fake', available: () => true, models: async () => ({ models: [], current: null, at: 0 }),
      run: (o: BackendRunOptions) => new Promise<BackendResult>(resolve => {
        const sessionId = 'backend-' + name;
        o.onSession?.(sessionId, 'default');
        runs.push({ o, finish: response => resolve({ sessionId, response, stopReason: 'end_turn', toolCalls: 0 }) });
        o.signal.addEventListener('abort', () => resolve({ sessionId, response: '', stopReason: 'cancelled', toolCalls: 0 }), { once: true });
      }),
    };
    const ctx = { cwd: dir, backend, agents: { configDir: dir, cwd: dir, disabled: [] } };
    await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '执行', description: name, run_in_background: true },
      ctx, name, new AbortController().signal);
    if (waitForRun) await vi.waitFor(() => expect(runs).toHaveLength(1));
    const complete = async (response: string) => {
      if (!runs.length) await vi.waitFor(() => expect(runs).toHaveLength(1));
      expect(runs).toHaveLength(1);
      expect(runs[0]!.o.signal.aborted).toBe(false);
      runs[0]!.finish(response);
      await jobs['jobs'].find(j => j.toolUseId === name)!.loopP;
    };
    return { runs, complete };
  };
  return { ...h, jobs, child, client, subscribe, states };
}

describe('handoffPrefs 清洗', () => {
  const ok = (a: string) => a === 'default' || a === 'acc-b' || a === 'acc-c';

  it('账号不存在 / 模型或结构不合法的条目丢弃，合法的保留（思考程度不合法时去掉）', () => {
    const out = sanitizeHandoffPrefs(
      {
        default: PREF,
        'acc-b': { organize: { account: 'acc-b', model: 'opus', effort: 'bogus' }, target: { account: 'default', model: 'sonnet' } },
        gone: PREF,
        'acc-c': { organize: { account: 'gone', model: 'opus' }, target: { account: 'acc-c', model: 'sonnet' } },
        bad: { organize: { account: 'default', model: 'a b c' }, target: { account: 'default', model: 'sonnet' } },
        'acc-x': 5,
      },
      ok,
    );
    expect(Object.keys(out).sort()).toEqual(['acc-b', 'default']);
    expect(out.default).toEqual(PREF);
    expect(out['acc-b']).toEqual({ organize: { account: 'acc-b', model: 'opus' }, target: { account: 'default', model: 'sonnet' } });
  });

  it('旧的 Claude 偏好按原账号读取，其他引擎允许原生模型名', () => {
    const choice = { account: 'default', model: 'provider/model' };
    const pi = { organize: choice, target: choice };
    expect(sanitizeHandoffPrefs({ default: PREF, 'pi:default': pi }, ok)).toEqual({ default: PREF, 'pi:default': pi });
  });

  it('Claude 原账号记忆按 agy 目标账号和原生模型清洗', () => {
    const pref = { ...PREF, target: { engine: 'agy', account: 'native', model: 'native/model' } };
    const raw = { default: pref };
    expect(sanitizeHandoffPrefs(raw, (id, engine) => engine === 'agy' ? id === 'native' : ok(id))).toEqual(raw);
    expect(sanitizeHandoffPrefs(raw, (_, engine) => engine === 'claude')).toEqual({});
  });

  it('非对象输入得到空表', () => {
    expect(sanitizeHandoffPrefs(null, ok)).toEqual({});
    expect(sanitizeHandoffPrefs([], ok)).toEqual({});
  });

  it('StateStore 读盘时按 accounts.list 清洗：账号不存在的条目丢弃；setHandoffPref 落盘', async () => {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        accounts: { list: [{ id: 'accb', label: 'B', dir: path.join(dir, 'accb'), createdAt: 1 }], active: null, sessions: {} },
        handoffPrefs: {
          default: { organize: { account: 'accb', model: 'opus' }, target: { account: 'default', model: 'sonnet' } },
          'accb': { organize: { account: 'accb', model: 'opus' }, target: { account: 'ghost', model: 'sonnet' } },
        },
        stops: {
          [SID]: { kind: 'rate_limit', reason: 'x', attempts: 0, state: 'waiting', at: 1, retryAt: 5, onReset: 'handoff' },
        },
      }),
    );
    const s = stores.track(new StateStore(file));
    expect(Object.keys(s.state.handoffPrefs)).toEqual(['default']);
    // onReset 随 stop 记录落盘并恢复
    expect(s.state.stops[SID]?.onReset).toBe('handoff');
    s.setHandoffPref('accb', { organize: { account: 'accb', model: 'opus' }, target: { account: 'default', model: 'sonnet' } });
    await s.idle();
    const again = stores.track(new StateStore(file));
    expect(Object.keys(again.state.handoffPrefs).sort()).toEqual(['accb', 'default']);
  });
});

describe('Manager.handoffSession', () => {
  it('跨引擎交接按目标引擎查账号，保留待交接和记忆里的引擎', async () => {
    const h = makeHarness();
    const target = { ...PREF.target, engine: 'agy' as const };
    const pref = { ...PREF, target };
    expect(await h.manager.handoffSession(SID, pref)).toMatchObject({ ok: false, code: 404 });
    expect(await h.manager.handoffSession(SID, { ...PREF, organize: target })).toMatchObject({ ok: false, code: 400 });
    Object.assign(h.manager, { engineAccount: (engine: string) => engine === 'agy' ? { id: target.account, dir } : null });
    expect(await h.manager.handoffSession(SID, pref)).toEqual({ ok: true });
    expect(h.manager.takePendingHandoff(SID)).toEqual(target);
    expect(h.started[0]?.pref).toEqual(pref);
  });

  it('会话不存在 404', async () => {
    const h = makeHarness();
    (h.manager as any).sessions = { findCwd: async () => null, locate: async () => null, scan: async () => null };
    expect(await h.manager.handoffSession(SID, PREF)).toMatchObject({ ok: false, code: 404 });
  });

  it('无委派的主轮生成中也接受交接，安全停止后自动开始整理', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID, '干活');
    const interrupt = vi.spyOn(r, 'interrupt');
    h.subscribe();
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
    expect(h.states().at(-1)).toEqual({ state: 'wrapping', remaining: 0, total: 0 });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    // 整理已经开始，重复点击复用结果，不再提示可取消或重发整理指令。
    expect(await h.manager.startHandoff(SID, PREF)).toEqual({ ok: true });
    expect(h.manager.cancelHandoff(SID)).toBe(false);
    expect(h.started).toHaveLength(1);
    expect(h.manager.takePendingHandoff(SID)).toEqual(SAME_ACCOUNT.target);
    expect(r.draining).toBe(false);
  });

  it('账号不可用 / 模型在账号不可用返回 400 或账号 code，且不改任何状态（含 waiting 记录）', async () => {
    const h = makeHarness();
    h.startSession(SID).handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop());
    const badModel: HandoffPref = { ...PREF, target: { account: 'acc-c', model: 'glm-4.6' } };
    const r1 = await h.manager.handoffSession(SID, badModel);
    expect(r1).toMatchObject({ ok: false, code: 400 });
    expect((r1 as { error: string }).error).toContain('该账号不支持模型');
    const r2 = await h.manager.handoffSession(SID, { ...PREF, organize: { account: 'nope', model: 'opus' } });
    expect(r2).toMatchObject({ ok: false, code: 404 });
    expect(h.stops.get(SID)?.state).toBe('waiting');
    expect(h.accounts.boundAccount(SID)).toBe('default');
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
    expect(h.started).toEqual([]);
  });

  it('成功：waiting 记录先取消、原会话切到整理账号与模型、注入交接指令、记待交接与设置记忆', async () => {
    const h = makeHarness();
    const r = h.startSession(SID, '第一条');
    r.handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop());
    const res = await h.manager.handoffSession(SID, PREF);
    expect(res).toEqual({ ok: true });
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(h.configs.get(SID)).toMatchObject({ model: 'opus', effort: 'high' });
    // 原请求不会被自动重试：记录已清除，且没有「自动重试」文案的消息
    expect(h.stops.get(SID)).toBeNull();
    await new Promise((res2) => setTimeout(res2, 20));
    const next = h.runnersBySession.get(SID)!;
    next.handleMessage(initFrame);
    await new Promise((res2) => setTimeout(res2, 20));
    const texts = h.writesBySession.get(SID)!.filter((w) => w.type === 'user').map(userText);
    expect(texts.some((t) => t.startsWith(HANDOFF_INSTRUCTION) && t.includes('当前纪要：无'))).toBe(true);
    expect(texts.some((t) => t.includes('自动重试'))).toBe(false);
    // 设置记忆用交接前的账号作 key
    expect(h.started).toEqual([{ from: 'default', pref: PREF }]);
    // 待交接记录可消费一次
    expect(h.manager.takePendingHandoff(SID)).toEqual(PREF.target);
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
  });

  it('同账号只改模型，不换绑定', async () => {
    const h = makeHarness();
    h.startSession(SID).handleMessage(resultOk);
    const same: HandoffPref = { organize: { account: 'default', model: 'opus', effort: 'high' }, target: { account: 'default', model: 'sonnet' } };
    expect(await h.manager.handoffSession(SID, same)).toEqual({ ok: true });
    expect(h.accounts.boundAccount(SID)).toBe('default');
    expect(h.configs.get(SID)).toMatchObject({ model: 'opus', effort: 'high' });
  });

  it('整理超过 30 分钟仍保留目标，且只能消费一次', async () => {
    const h = wrapHarness();
    h.startSession(SID).handleMessage(resultOk);
    h.subscribe();
    vi.useFakeTimers();
    expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(h.states().at(-1)).toEqual({ state: 'preparing' });
    expect(h.manager.takePendingHandoff(SID)).toEqual(PREF.target);
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
    vi.useRealTimers();
  });
});

describe('交接安全点与委派等待', () => {
  it.each(['running', 'idle'])('Codex 主轮 %s 且 waiting=null 依然按真实委派表等待', async status => {
    const h = wrapHarness();
    const engines = new SessionEngines(path.join(dir, 'engines.json'));
    engines.set(SID, { engine: 'codex', accountId: 'default', nativeId: SID });
    Object.assign(h.manager, { engines, engineAccount: () => ({ id: 'default', dir }) });
    const config: SessionConfig = { engine: 'codex', model: 'native/model', effort: 'high' };
    const pref: HandoffPref = { organize: { ...config, account: 'default' }, target: { ...PREF.target, engine: 'claude' } };
    const submit = vi.fn(async (_text: string) => {});
    const r = h.manager['buildRunner'](SID, dir, false, config, false, init => {
      const codex = new CodexEngine(init, { codexPath: 'unused', accountDir: dir, nativeId: SID, onNativeId: () => {} });
      // 保留 CodexEngine / EngineCore 的开轮、排队、结束回调，隔离 app-server 和启动输入。
      Object.assign(codex, { ensure: async () => {}, submit, buildInputSources: () => [] });
      return codex;
    }, { id: 'default', dir }) as CodexEngine;
    h.manager['runners'].set(SID, r);
    const interrupt = vi.spyOn(r, 'interrupt');
    r.send('开始', config);
    r.ready();
    if (status === 'idle') r.turnEnd();
    else {
      r.toolUseStart('正在执行', 'exec_command');
      r.toolUseStart('并行', 'exec_command');
    }
    const a = await h.child('Codex 委派');
    h.subscribe();
    expect(r.status).toBe(status);
    expect(r.waitingDetail()).toBeNull();
    expect(await h.manager.startHandoff(SID, pref)).toEqual({ ok: true, wrapping: 1 });
    expect(submit).toHaveBeenCalledTimes(1);
    await a.complete('Codex 委派结果');
    if (status === 'running') {
      expect(r.draining).toBe(true);
      r.toolUseEnd('正在执行');
      await Promise.resolve();
      expect(interrupt).not.toHaveBeenCalled();
      r.toolUseEnd('并行');
      await Promise.resolve();
      expect(interrupt).toHaveBeenCalledOnce();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(h.states().at(-1)).toMatchObject({ state: 'wrapping', remaining: 0 });
      r.turnEnd();
    }
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]![0]).toContain('Codex 委派结果');
    expect(r.config).toMatchObject(config);
    expect(h.manager.takePendingHandoff(SID)).toEqual(pref.target);
    expect(h.started).toEqual([{ from: 'codex:default', pref }]);
    h.manager.forgetSession(SID, { notify: false });
    await h.store.idle();
  });

  it.each(['agy', 'pi'] as const)('%s 在 500ms 轮询前复核真实委派，旧计数不会挡住准入或收尾', async engine => {
    const h = wrapHarness();
    const engines = new SessionEngines(path.join(dir, 'engines.json'));
    engines.set(SID, { engine, accountId: 'default', nativeId: SID });
    Object.assign(h.manager, { engines, engineAccount: () => ({ id: 'default', dir }) });
    const config: SessionConfig = { engine, model: 'native/model', effort: 'high' };
    const pref: HandoffPref = { organize: { ...config, account: 'default' }, target: { ...PREF.target, engine: 'claude' } };
    const submit = vi.fn(async (_text: string) => {});
    const r = h.manager['buildRunner'](SID, dir, false, config, false, init => {
      const runner = engine === 'agy'
        ? new AgyEngine(init, { agyPath: 'unused', accountDir: dir, nativeId: SID, onNativeId: () => {} })
        : new PiEngine(init, { piPath: 'unused', accountDir: dir, sessionFile: path.join(dir, 'pi.jsonl'), onNativeId: () => {} });
      Object.assign(runner, { ensureStarted: async () => {}, ensure: async () => {}, submit, startInputSources: () => [] });
      return runner;
    }, { id: 'default', dir }) as AgyEngine | PiEngine;
    h.manager['runners'].set(SID, r);
    r.send('开始', config);
    r.ready();
    r.turnEnd();
    const a = await h.child('剩余委派');
    // 轮询快照仍有两项，且有其它后台工作。交接只等待真实委派。
    r.setBackground(2, engine === 'agy' ? 3 : 1);
    const result = h.manager.handoffSession(SID, pref);
    expect(h.jobs.wrapping).toBe(true);
    await a.complete('委派全部结束');
    expect(await result).toEqual({ ok: true });
    expect(submit.mock.calls.at(-1)?.[0]).toContain('委派全部结束');
    expect(h.jobs.list().filter(j => j.state === 'running')).toHaveLength(0);
    h.manager.forgetSession(SID, { notify: false });
    await h.store.idle();
  });

  it('压缩中接受交接，非委派后台任务和已排队消息不拒绝也不抢先开轮', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const child = await h.child('等待自然结束');
    expect(await h.manager.startHandoff(SID, { ...SAME_ACCOUNT, target: { account: 'missing', model: 'opus' } }))
      .toMatchObject({ ok: false, code: 404 });
    h.manager['compression'].show(SID, 'native', 'compact');
    h.manager['persistentOf'].set(SID, 1);
    h.queues.upsert(SID, { id: MSG, state: 'pending', mode: 'later', createdAt: Date.now(), text: '仍在排队' });
    const send = vi.spyOn(r, 'send');
    const stop = vi.spyOn(r, 'interrupt');
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 1 });
    expect(h.jobs.wrapping).toBe(true);
    await child.complete('自然结束');
    expect(send).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    h.manager['compression'].finish(SID);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0]![0]).toContain(HANDOFF_INSTRUCTION);
    expect(h.queues.read(SID).find(m => m.id === MSG)?.text).toBe('仍在排队');
    const handoff = h.manager.takePendingHandoff(SID)!;
    await h.manager.deliverSessionMessage({ toId: NEW_SID, text: '交接说明', msgId: MSG, mode: 'next', createCwd: dir, handoff, handoffFrom: SID });
    r.handleMessage(resultOk);
    expect(send.mock.calls.slice(1).map(c => c[0])).toEqual(['仍在排队']);
    await h.store.idle();
  });

  it('待回应卡片不会阻止交接，撤销卡片时不强停并行工具', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    startTools(r, '写入');
    r.handleMessage({
      type: 'control_request', request_id: 'ask',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'question',
        input: { questions: [{ question: '继续吗？', header: '确认', options: [{ label: '是', description: '继续' }], multiSelect: false }] } },
    });
    expect(r.phase).toBe('waiting-user');
    const stop = vi.spyOn(r, 'interrupt');
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
    expect(r.promptItems()).toHaveLength(0);
    expect(stop).not.toHaveBeenCalled();
    finishTool(r, '写入');
    await Promise.resolve();
    expect(stop).toHaveBeenCalledOnce();
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    await h.store.idle();
  });

  it('并行工具仍在执行时，拒绝新工具但不要求 CLI 停掉正在执行的工具', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    startTools(r, 'existing');
    await h.manager.startHandoff(SID, SAME_ACCOUNT);
    r['onGateHook']('next', { tool_use_id: 'new', tool_name: 'Bash' });
    const reply = h.writesBySession.get(SID)!.at(-1)!.response.response;
    expect(reply.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(reply.continue).toBeUndefined();
    expect(h.started).toHaveLength(0);
    finishTool(r, 'existing');
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
  });

  it('已排队的手动压缩不会抢在交接前执行，整理结束后按原流程执行一次', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const check = vi.spyOn(h.manager as any, 'startCompactCheck');
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, config: CFG, id: MSG, text: '/compact 保留当前进度' });
    expect(h.manager['pendingManualCompacts'].has(SID)).toBe(true);
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    expect(check).not.toHaveBeenCalled();
    expect(h.manager['pendingManualCompacts'].has(SID)).toBe(false);
    const handoff = h.manager.takePendingHandoff(SID)!;
    await h.manager.deliverSessionMessage({ toId: NEW_SID, text: '说明', msgId: MSG, mode: 'next', createCwd: dir, handoff, handoffFrom: SID });
    r.handleMessage(resultOk);
    expect(check).toHaveBeenCalledOnce();
    expect(check.mock.calls[0]![3]).toMatchObject({ origin: 'manual', userFocus: '保留当前进度' });
    expect(h.queues.read(SID).some(m => m.id === MSG)).toBe(false);
  });

  it('服务暂存期间选择压缩卡的新会话执行仍登记交接，解除暂存后只执行一次', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    r.handleMessage(resultOk);
    const first = { id: MSG, text: '新会话执行这项任务', mode: 'later' as const, at: Date.now(), cwd: dir, config: CFG };
    h.queues.upsert(SID, { ...first, createdAt: first.at, state: 'held', heldReason: 'compact' });
    h.manager['openCompactPrompt'](SID, dir, CFG, first, h.manager['advisorFor'](SID));
    const send = vi.spyOn(r, 'send');
    h.manager.setHoldForRestart(true);
    h.manager['resolveCompactPrompt'](SID, 'handoff');
    expect(h.jobs.wrapping).toBe(true);
    expect(send).not.toHaveBeenCalled();
    h.manager.setHoldForRestart(false);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0]![0]).toContain(first.text);
    expect(h.queues.read(SID).some(m => m.id === MSG)).toBe(false);
  });

  it('已有换号先完成，交接随后按选定的整理账号执行，不自动续跑原任务', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    startTools(r, 'test');
    const switching = h.manager.switchSessionAccount(SID, 'acc-b');
    await vi.waitFor(() => expect(r.draining).toBe(true));
    expect(await h.manager.startHandoff(SID, PREF)).toEqual({ ok: true, wrapping: 0 });
    expect(h.jobs.wrapping).toBe(true);
    finishTool(r, 'test');
    r.handleMessage(resultOk);
    expect(await switching).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    expect(h.accounts.boundAccount(SID)).toBe(PREF.organize.account);
    expect(h.manager.takePendingHandoff(SID)).toEqual(PREF.target);
    expect(h.queues.read(SID).filter(m => m.state === 'held')).toEqual([]);
    await h.store.idle();
  });

  it('原绑定失效不催促、不发送，也不切到可用的整理账号', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const child = await h.child('仍在执行');
    const send = vi.spyOn(r, 'send');
    h.accounts.sessionAccountState = () => ({ id: 'default', missing: true });
    expect(await h.manager.startHandoff(SID, PREF)).toMatchObject({ ok: false, code: 409 });
    expect(h.jobs.wrapping).toBe(false);
    expect(h.accounts.boundAccount(SID)).toBe('default');
    expect(child.runs[0]!.o.signal.aborted).toBe(false);
    expect(send).not.toHaveBeenCalled();
    h.manager.forgetSession(SID, { notify: false });
    await h.store.idle();
  });

  it('取消收尾只释放探测占用；账号代次变化后拒绝再发，原占用随进程退出释放', async () => {
    const h = wrapHarness();
    let generation = 1;
    const releases: ReturnType<typeof vi.fn>[] = [];
    Object.assign(h.manager, { useAccount: () => {
      const release = vi.fn();
      releases.push(release);
      return { generation, release };
    } });
    const r = h.startSession(SID);
    await h.child('未完成');
    const send = vi.spyOn(r, 'send');
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 1 });
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    expect(h.jobs.wrapping).toBe(false);
    generation++;
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toMatchObject({ ok: false, code: 409 });
    expect(send).not.toHaveBeenCalled();
    expect(releases[0]).not.toHaveBeenCalled();
    expect(releases.length).toBeGreaterThan(1);
    for (const release of releases.slice(1)) expect(release).toHaveBeenCalledOnce();
    r.shutdown();
    await vi.waitFor(() => expect(releases[0]).toHaveBeenCalledOnce());
    h.manager.forgetSession(SID, { notify: false });
    await h.store.idle();
  });

  it('同帧取消再发起不打断委派，另一会话照常发送，完成时重新校验目标账号', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    h.subscribe();
    const a = await h.child('并发');
    const old = h.manager.handoffSession(SID, SAME_ACCOUNT);
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    const current = h.manager.handoffSession(SID, SAME_ACCOUNT);
    expect(await old).toMatchObject({ ok: false, error: '交接已取消' });
    expect(h.jobs.wrapping).toBe(true);
    expect(h.manager.validateAccountSwitch(SID, 'acc-b')).toMatchObject({ ok: false, code: 409 });
    const other = h.startSession(NEW_SID, '不受影响');
    expect(other.status).toBe('running');
    expect(h.manager['jobsFor'](NEW_SID).wrapping).toBe(false);
    const inject = vi.spyOn(r, 'inject');
    h.accounts.valid.delete('acc-c');
    r.handleMessage(resultOk);
    await a.complete('临界点返回');
    expect(await current).toMatchObject({ ok: false, error: '账号不存在' });
    expect(h.started).toEqual([]);
    expect(h.jobs.wrapping).toBe(false);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(h.states().filter(s => s?.state === 'failed')).toEqual([{ state: 'failed', error: '账号不存在' }]);
    await h.store.idle();
  });

  it('本机信箱写失败允许重试，拒绝提前或重复创建，永久投递失败释放锁并补投结果', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    h.subscribe();
    const a = await h.child('投递');
    const inject = vi.spyOn(r, 'inject');
    let writes = 0;
    h.manager.setSessionSender(async (id, args) => {
      if (args.machine || args.session_id) return { ok: true, msgId: MSG, sessionId: NEW_SID };
      expect(h.manager.takePendingHandoff(id)).toEqual(PREF.target);
      if (++writes === 1) return { ok: false, error: '信箱写入失败' };
      return { ok: true, msgId: MSG, sessionId: NEW_SID, created: true };
    });
    const send = (extra = {}) => h.manager['sessionSender']!(SID, { message: '交接说明', ...extra });
    const ongoing = h.manager.handoffSession(SID, SAME_ACCOUNT);
    expect(await send()).toMatchObject({ ok: false });
    expect(await send({ machine: 'peer' })).toMatchObject({ ok: true });
    expect(await send({ session_id: NEW_SID })).toMatchObject({ ok: true });
    r.handleMessage(resultOk);
    await a.complete('等待确认');
    expect(await ongoing).toEqual({ ok: true });
    expect(await send()).toEqual({ ok: false, error: '信箱写入失败' });
    const sent = await Promise.all([send(), send()]);
    expect(sent.map(res => res.ok)).toEqual([true, false]);
    expect(await send()).toMatchObject({ ok: false });
    expect(writes).toBe(2);
    expect(h.jobs.pendingNotifications()).toHaveLength(1);
    const delivery = { toId: NEW_SID, msgId: MSG, mode: 'next' as const, text: '交接说明',
      createCwd: path.join(dir, 'missing'), handoff: PREF.target, handoffFrom: SID };
    await h.manager.deliverSessionMessage({ ...delivery, msgId: NEW_SID });
    expect(h.jobs.wrapping).toBe(true);
    expect(await h.manager.deliverSessionMessage(delivery)).toBe('bad_cwd');
    expect(h.states().at(-1)).toMatchObject({ state: 'failed', error: expect.stringContaining('工作目录') });
    expect(h.jobs.wrapping).toBe(false);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(h.runnersBySession.has(NEW_SID)).toBe(false);
    await h.store.idle();
  });

  it.each(['账号失效', '引擎不可用'])('本机交接投递遇到%s时解锁原会话，临时故障仍允许重投', async issue => {
    const h = wrapHarness();
    Object.assign(h.manager['sessions'], { locateSync: () => null });
    const pref = issue === '账号失效' ? SAME_ACCOUNT : {
      ...SAME_ACCOUNT, target: { account: 'default', engine: 'pi' as const, model: 'provider/model' },
    };
    if (issue === '引擎不可用') {
      // 模型表有效，但本机没有可用于创建 Pi 会话的引擎绑定存储。
      Object.assign(h.manager, { engineAccount: () => ({ id: 'default', dir }),
        piModels: async () => [{ id: pref.target.model, name: 'Model' }] });
    }
    const r = h.startSession(SID);
    r.handleMessage(resultOk);
    h.subscribe();
    const db = new CollabDb(':memory:');
    const peers = { selfName: () => 'local', resolve: () => undefined, refresh: async () => [] };
    const mailbox = new Mailbox({ db, peers, fetch: async () => { throw new Error('非本机消息'); } });
    const messenger = new SessionMessenger({ db, mailbox, peers, manager: h.manager, titleOf: () => '', collabWorkspace: () => dir });
    h.manager.setSessionSender((id, args) => messenger.send(id, args));
    mailbox.start();
    try {
      expect(await h.manager.startHandoff(SID, pref)).toEqual({ ok: true });
      expect(h.manager.rejectHandoffDelivery(SID, MSG, NEW_SID, new Error('暂时失败'))).toBe(false);
      expect(h.jobs.wrapping).toBe(true);
      if (issue === '账号失效') h.accounts.valid.delete(PREF.target.account);
      const delivery = vi.spyOn(h.manager, 'deliverSessionMessage');
      const sent = await h.manager['sessionSender']!(SID, { message: '交接说明' });
      if (!sent.ok) throw new Error(sent.error);
      await mailbox.drainDispatch();
      await expect(delivery.mock.results[0]?.value).rejects.toThrow(/账号/);
      const row = db.getMailIn(sent.msgId)!;
      expect(row.processed_at).not.toBeNull();
      expect(row.error).toBeTruthy();
      expect(h.states().at(-1)).toMatchObject({ state: 'failed' });
      expect(h.jobs.wrapping).toBe(false);
      expect(h.runnersBySession.has(sent.sessionId)).toBe(false);
    } finally {
      mailbox.stop();
      db.close();
      h.manager.forgetSession(SID, { notify: false });
    }
  });

  it('两个委派逐个完成，重连补发零剩余，实际创建后才确认结果与来源', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const inject = vi.spyOn(r, 'inject');
    const send = vi.spyOn(r, 'send');
    h.subscribe();
    const a = await h.child('任务一');
    const b = await h.child('任务二');
    expect(r.waitingDetail()).toBeNull();
    const results = await Promise.all([h.manager.startHandoff(SID, SAME_ACCOUNT), h.manager.startHandoff(SID, SAME_ACCOUNT)]);
    expect(results[0]).toEqual({ ok: true, wrapping: 2 });
    expect(results[1]).toEqual({ ok: true, wrapping: 2 });
    expect(h.states().at(-1)).toMatchObject({ state: 'wrapping', total: 2, remaining: 2 });
    expect(h.states().at(-1)).not.toHaveProperty('deadlineAt');
    expect(await h.manager.switchSessionAccount(SID, 'acc-b')).toMatchObject({ ok: false, code: 409 });
    await b.complete('验证二通过');
    expect(h.states().at(-1)).toMatchObject({ remaining: 1 });
    await a.complete('一尚需验证');
    expect(h.states().at(-1)).toMatchObject({ remaining: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
    const reconnect: Json[] = [];
    h.manager.handle({ send: msg => reconnect.push(msg) }, { t: 'subscribe', sessionId: SID });
    expect(reconnect.find(m => m.t === 'handoff')?.info).toEqual({ state: 'wrapping', total: 2, remaining: 0 });
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const instruction = send.mock.calls[0]![0];
    expect(instruction).toContain(HANDOFF_INSTRUCTION);
    expect(instruction.match(/验证二通过/g)).toHaveLength(1);
    expect(instruction.match(/一尚需验证/g)).toHaveLength(1);
    expect(instruction).toContain('result_id:');
    expect(h.states().at(-1)).toEqual({ state: 'preparing' });
    expect(h.manager.cancelHandoff(SID)).toBe(false);
    expect(h.jobs.pendingNotifications()).toHaveLength(2);
    const handoff = h.manager.takePendingHandoff(SID)!;
    expect(handoff).toEqual(PREF.target);
    r.handleMessage(resultOk);
    expect(h.states().at(-1).state).toBe('preparing');
    await h.manager.deliverSessionMessage({ toId: NEW_SID, text: '交接说明', msgId: MSG, mode: 'next', createCwd: dir, handoff, handoffFrom: SID });
    expect(h.handoffOrigins[NEW_SID]).toBe(SID);
    expect(h.accounts.boundAccount(NEW_SID)).toBe('acc-c');
    expect(h.configs.get(NEW_SID)).toMatchObject({ model: 'haiku', effort: 'low' });
    expect(h.states().at(-1)).toEqual({ state: 'done', newSessionId: NEW_SID });
    expect(h.jobs.pendingNotifications()).toHaveLength(0);
    expect(h.jobs.wrapping).toBe(false);
    expect(inject).not.toHaveBeenCalled();
    h.subscribe();
    expect(h.states().at(-1)).toBeNull();
    await h.store.idle();
  });

  it('仅等委派的 Claude 轮主动离开等待，随后按原路径换号整理，整理未发送则补投', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const a = await h.child('收尾');
    r.handleMessage(resultOk);
    expect(r.waitingDetail()).toEqual({ delegates: 1, awaited: 0, queued: 0 });
    h.subscribe();
    const result = h.manager.handoffSession(SID, PREF);
    await a.complete('补投的结果');
    expect(await result).toEqual({ ok: true });
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(h.started).toEqual([{ from: 'default', pref: PREF }]);
    const writer = h.runnersBySession.get(SID)!;
    expect(writer).not.toBe(r);
    const inject = vi.spyOn(writer, 'inject');
    writer.handleMessage(initFrame);
    writer.handleMessage(resultOk);
    expect(h.states().at(-1)).toMatchObject({ state: 'failed', error: expect.stringContaining('未发送') });
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(h.jobs.pendingNotifications()).toHaveLength(0);
    expect(h.jobs.wrapping).toBe(false);
    expect(writer.status).toBe('idle');
    expect(await h.manager.startHandoff(SID, PREF)).toMatchObject({ ok: true });
    await h.store.idle();
  });

  it('压缩卡收尾期间撤回的消息不写入说明，后来消息等整理轮退出再放行', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    r.handleMessage(resultOk);
    const a = await h.child('正在收尾');
    const send = vi.spyOn(r, 'send');
    const first = { id: MSG, text: '要撤回的原文', mode: 'later' as const, at: Date.now(), cwd: dir, config: CFG };
    h.queues.upsert(SID, { ...first, createdAt: first.at, state: 'held', heldReason: 'compact' });
    h.manager['openCompactPrompt'](SID, dir, CFG, first, h.manager['advisorFor'](SID));
    const enqueue = (id: string, text: string) => h.manager.handle(h.client, {
      t: 'send', sessionId: SID, cwd: dir, isNew: false, config: CFG, id, text,
    });
    enqueue(NEW_SID, '保留的卡片原文');
    const flow = h.manager['executeCompactHandoff'](SID, h.manager['dismissCompactPrompt'](SID)!);
    h.manager.handle(h.client, { t: 'queue.cancel', sessionId: SID, id: MSG });
    enqueue('11111111-1111-4111-8111-111111111119', '后来消息');
    await a.complete('已验证');
    await flow;
    expect(send).toHaveBeenCalledTimes(1);
    const instruction = send.mock.calls[0]![0];
    expect(instruction).toContain('保留的卡片原文');
    expect(instruction).not.toContain(first.text);
    expect(instruction).not.toContain('后来消息');
    const handoff = h.manager.takePendingHandoff(SID)!;
    await h.manager.deliverSessionMessage({ toId: NEW_SID, text: '交接说明', msgId: MSG, mode: 'next', createCwd: dir, handoff, handoffFrom: SID });
    expect(send).toHaveBeenCalledTimes(1);
    r.handleMessage(resultOk);
    expect(send.mock.calls.slice(1).map(c => c[0])).toEqual(['后来消息']);
    expect(h.jobs.wrapping).toBe(false);
    await h.store.idle();
  });

  it('压缩卡交接取消时原文和后来消息各退回一次，跳过已撤回和非本次暂存的消息', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    r.handleMessage(resultOk);
    const a = await h.child('等待中');
    const send = vi.spyOn(r, 'send');
    const first = { id: MSG, text: '压缩卡原文', mode: 'later' as const, at: Date.now(), cwd: dir, config: CFG };
    h.queues.upsert(SID, { ...first, createdAt: first.at, state: 'held', heldReason: 'compact' });
    h.manager['openCompactPrompt'](SID, dir, CFG, first, h.manager['advisorFor'](SID));
    const card = h.manager['dismissCompactPrompt'](SID)!;
    const flow = h.manager['executeCompactHandoff'](SID, card);
    expect(h.jobs.wrapping).toBe(true);
    const later = '11111111-1111-4111-8111-111111111119';
    for (const id of [NEW_SID, later]) {
      h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: id, config: CFG, id });
    }
    h.manager.handle(h.client, { t: 'queue.cancel', sessionId: SID, id: NEW_SID });
    h.queues.upsert(SID, { id: SID, text: '其它暂存', mode: 'later', createdAt: Date.now(), state: 'held', heldReason: 'compact' });
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    await flow;
    expect(send.mock.calls.map(c => c[0])).toEqual([first.text, later]);
    expect(h.queues.read(SID).find(m => m.id === SID)?.text).toBe('其它暂存');
    expect(h.queues.read(SID).some(m => m.id === NEW_SID)).toBe(false);
    await a.complete('完成');
    await h.store.idle();
  });

  it('交接队列快照只标记本次暂存，订阅、广播和立即发送回包一致，仍可撤回', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const a = await h.child('待收尾');
    const compact = { id: MSG, text: '压缩原文', mode: 'later' as const, at: Date.now(), cwd: dir, config: CFG };
    h.queues.upsert(SID, { ...compact, state: 'held', createdAt: compact.at, heldReason: 'compact' });
    const flow = h.manager.handoffSession(SID, SAME_ACCOUNT, { compactHeld: [compact] });
    expect(h.jobs.wrapping).toBe(true);
    // 原文也在本次 heldIds 中。另两条不属于交接，其中一条与交接暂存使用同一磁盘标记。
    h.queues.upsert(SID, { id: 'restart', text: '重启暂存', mode: 'later', createdAt: 1, state: 'held', heldReason: 'restart' });
    h.queues.upsert(SID, { id: 'pending', text: '普通排队', mode: 'next', createdAt: 2, state: 'pending' });
    const messages: Json[] = [];
    const client = { send: (msg: Json) => messages.push(msg) };
    const subscribe = () => h.manager.handle(client, { t: 'subscribe', sessionId: SID });
    const snapshot = () => messages.filter(m => m.t === 'queue').at(-1)?.items.map((q: Json) => [q.id, q.held]);
    subscribe();
    messages.length = 0;
    h.manager.handle(client, { t: 'send', sessionId: SID, cwd: dir, config: CFG, isNew: false, text: '交接暂存', id: NEW_SID });
    const expected = [[MSG, 'compact'], ['restart', 'restart'], ['pending', undefined], [NEW_SID, 'handoff']];
    expect(snapshot()).toEqual(expected);
    expect(new QueueStore(dir).read(SID).find(q => q.id === NEW_SID)).toMatchObject({ state: 'held', heldReason: 'restart' });
    messages.length = 0;
    subscribe();
    expect(snapshot()).toEqual(expected);
    const sendNow = vi.spyOn(r, 'sendNow');
    messages.length = 0;
    h.manager.handle(client, { t: 'queue.sendNow', sessionId: SID, id: NEW_SID });
    expect(snapshot()).toEqual(expected);
    expect(sendNow).not.toHaveBeenCalled();
    h.manager.handle(client, { t: 'queue.cancel', sessionId: SID, id: NEW_SID });
    expect(snapshot()).toEqual(expected.slice(0, -1));
    expect(messages.at(-1)).toMatchObject({ t: 'queue.cancelled', id: NEW_SID, ok: true, text: '交接暂存' });
    expect(h.queues.read(SID).some(q => q.id === NEW_SID)).toBe(false);
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    await flow;
    await a.complete('完成');
    await h.store.idle();
  });

  it('取消时补投已到的结果，保留后来消息，不影响仍在执行的子代理', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const a = await h.child('已完成');
    const b = await h.child('长工具');
    const tool = b.runs[0]!.o;
    tool.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'long', kind: 'execute', status: 'in_progress' });
    h.subscribe();
    const inject = vi.spyOn(r, 'inject');
    const send = vi.spyOn(r, 'send');
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 2 });
    await a.complete('任务返回');
    expect(inject).not.toHaveBeenCalled();
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, config: CFG, isNew: false, text: '保留的用户消息', id: MSG });
    expect(h.queues.read(SID)).toContainEqual(expect.objectContaining({ id: MSG, state: 'held' }));
    expect(send).not.toHaveBeenCalled();
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    expect(h.manager.cancelHandoff(SID)).toBe(false);
    expect(h.states().at(-1)).toEqual({ state: 'cancelled' });
    expect(send.mock.calls.map(c => c[0])).toEqual(['保留的用户消息']);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(h.jobs.wrapping).toBe(false);
    tool.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'long', status: 'completed' });
    await b.complete('原轮正常完成');
    expect(tool.signal.aborted).toBe(false);
    expect(inject).toHaveBeenCalledTimes(2);
    expect(h.started).toEqual([]);
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
    await h.store.idle();
  });

  it.each(['主轮', '子代理'])('等%s超过两分钟不退出，最后到达的安全点只触发一次整理', async wait => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    startTools(r, 'one', 'two');
    const a = await h.child('长任务');
    h.subscribe();
    const interrupt = vi.spyOn(r, 'interrupt');
    const send = vi.spyOn(r, 'send');
    const kill = vi.spyOn(r, 'kill');
    vi.useFakeTimers();
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 1 });
    finishTool(r, 'one');
    await vi.advanceTimersByTimeAsync(1);
    expect(interrupt).not.toHaveBeenCalled();
    if (wait === '主轮') await a.complete('委派验证成功');
    else {
      finishTool(r, 'two');
      await vi.advanceTimersByTimeAsync(1);
      expect(interrupt).toHaveBeenCalledOnce();
      r.handleMessage(resultOk);
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.states().at(-1)).toEqual({ state: 'wrapping', total: 1, remaining: wait === '主轮' ? 0 : 1 });
    expect(h.jobs.wrapping).toBe(true);
    expect(send).not.toHaveBeenCalled();
    if (wait === '主轮') {
      expect(interrupt).not.toHaveBeenCalled();
      finishTool(r, 'two');
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(interrupt).toHaveBeenCalledOnce();
      expect(kill).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      r.handleMessage(resultOk);
    } else {
      expect(a.runs[0]!.o.signal.aborted).toBe(false);
      await a.complete('委派验证成功');
    }
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toContain('委派验证成功');
    expect(h.states().at(-1)).toEqual({ state: 'preparing' });
    expect(h.manager.takePendingHandoff(SID)).toEqual(SAME_ACCOUNT.target);
    expect(h.started).toHaveLength(1);
    await h.store.idle();
  });

  it('22 个委派含排队任务，21 个结束仍等待，最后一个结束后汇总且只整理一次', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    r.handleMessage(resultOk);
    const children = await Promise.all(Array.from({ length: 22 }, (_, i) => h.child('验证-' + i, false)));
    h.subscribe();
    const send = vi.spyOn(r, 'send');
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 22 });
    for (const [i, child] of children.entries()) {
      expect(send).not.toHaveBeenCalled();
      expect(h.states().at(-1)).toEqual({ state: 'wrapping', total: 22, remaining: 22 - i });
      await child.complete('验证结果-' + i + '。');
    }
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const text = send.mock.calls[0]![0];
    for (let i = 0; i < children.length; i++) expect(text.split('验证结果-' + i + '。')).toHaveLength(2);
    expect(h.states().filter(s => s?.state === 'preparing')).toHaveLength(1);
    expect(h.jobs.pendingNotifications()).toHaveLength(22);
    await h.store.idle();
  });

  it('异步加载模型表前即冻结委派，取消后旧回包不会启动整理', async () => {
    const h = wrapHarness();
    h.startSession(SID).handleMessage(resultOk);
    const a = await h.child('进行中');
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    Object.assign(h.manager, { codexModels: async () => {
      await wait;
      return [{ id: 'native/model', name: 'test' }];
    }, engineAccount: () => ({ id: 'default', dir }) });
    const flow = h.manager.startHandoff(SID, { ...SAME_ACCOUNT, target: { engine: 'codex', account: 'default', model: 'native/model' } });
    expect(h.jobs.sendByToolUse('进行中', '禁止追加')).toBe(false);
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    finish();
    expect(await flow).toMatchObject({ ok: false, error: '交接已取消' });
    expect(h.jobs.wrapping).toBe(false);
    await a.complete('继续工作');
    expect(h.started).toHaveLength(0);
    await h.store.idle();
  });
});

describe('deliverSessionMessage：新会话按交接设置绑号设模型', () => {
  it.each(['agy', 'codex', 'pi', 'claude'] as const)('新会话绑定目标引擎 %s 与账号', async engine => {
    const h = makeHarness({ sessionDefaults: { model: 'opus', effort: 'max' } });
    const engines = new SessionEngines(path.join(dir, 'engines.json'));
    if (engine === 'claude') engines.set(SID, { engine: 'agy', accountId: 'native' });
    Object.assign(h.manager, { engines, engineAccount: (e: string, id: string) => e === engine && id === 'native' ? { id, dir } : null });
    const send = vi.spyOn(h.manager as any, 'sendInternal').mockImplementation(() => {});
    const handoff: HandoffPref['target'] = engine === 'claude' ? { ...PREF.target, engine }
      : { engine, account: 'native', model: 'native/model', effort: engine === 'agy' ? 'max' : engine === 'pi' ? 'high' : undefined };
    await h.manager.deliverSessionMessage({ toId: NEW_SID, text: '交接', msgId: MSG, mode: 'next', createCwd: dir, handoff, handoffFrom: SID });
    expect(h.manager.engineIdOf(NEW_SID)).toBe(engine);
    if (engine === 'claude') expect(h.accounts.boundAccount(NEW_SID)).toBe('acc-c');
    else {
      expect(engines.get(NEW_SID).accountId).toBe('native');
      expect(send.mock.calls[0]?.[3]).toEqual({
        engine,
        model: 'native/model',
        effort: engine === 'codex' ? 'default' : engine === 'pi' ? 'high' : 'medium',
      });
    }
  });

  it('校验通过：首条消息发出前绑定账号并设好 model / effort', async () => {
    const h = makeHarness();
    const out = await h.manager.deliverSessionMessage({
      toId: NEW_SID,
      text: '交接说明',
      msgId: MSG,
      mode: 'next',
      source: 'peer',
      createCwd: dir,
      handoff: { account: 'acc-c', model: 'opus', effort: 'low' },
    });
    expect(out).toBe('ok');
    expect(h.accounts.boundAccount(NEW_SID)).toBe('acc-c');
    expect(h.configs.get(NEW_SID)).toMatchObject({ model: 'opus', effort: 'low' });
    const r = h.runnersBySession.get(NEW_SID)!;
    expect(r.accountId).toBe('acc-c');
  });

  it('目标账号在投递前失效：不绑定默认账号，也不发送', async () => {
    const h = makeHarness();
    h.accounts.valid.delete(PREF.target.account);
    const send = vi.spyOn(h.manager as any, 'sendInternal');
    await expect(h.manager.deliverSessionMessage({
      toId: NEW_SID, text: '交接说明', msgId: MSG, mode: 'next', createCwd: dir,
      handoff: PREF.target, handoffFrom: SID,
    })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(h.accounts.boundAccount(NEW_SID)).toBeNull();
  });

  it('校验不过：退回服务端默认配置，不绑号，并 warn', async () => {
    const h = makeHarness({ sessionDefaults: { model: 'haiku', effort: 'medium' } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await h.manager.deliverSessionMessage({
      toId: NEW_SID,
      text: '交接说明',
      msgId: MSG,
      mode: 'next',
      source: 'peer',
      createCwd: dir,
      handoff: { account: 'acc-c', model: 'glm-4.6' },
    });
    expect(out).toBe('ok');
    expect(h.accounts.boundAccount(NEW_SID)).toBe('default');
    expect(h.configs.get(NEW_SID)).toMatchObject({ model: 'haiku', effort: 'medium' });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('交接设置不可用'))).toBe(true);
  });

  it('handoffFrom：只在新建且带 handoff 时记来源', async () => {
    const h = makeHarness();
    const NEW2 = '77777777-7777-4777-8777-777777777777';
    const first = vi.fn();
    Object.assign(h.manager, { autoTitle: { first } });
    const text = appendSessionMsgFooter('任务正文', { title: '', machine: 'local', sessionId: SID }, { handoff: true });
    await h.manager.deliverSessionMessage({ toId: NEW_SID, text, msgId: MSG, mode: 'next', source: 'peer', createCwd: dir, handoff: { account: 'acc-c', model: 'opus' }, handoffFrom: SID, sendFrom: SID });
    expect(h.handoffOrigins).toEqual({ [NEW_SID]: SID });
    expect(h.sendOrigins).toEqual({});
    // 普通新建（无 handoff）不写
    await h.manager.deliverSessionMessage({ toId: NEW2, text: 'y', msgId: '66666666-6666-4666-8666-666666666666', mode: 'next', source: 'peer', createCwd: dir, handoffFrom: SID });
    expect(h.handoffOrigins[NEW2]).toBeUndefined();
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith(NEW_SID, dir, '任务正文');
  });

  it('没有 handoff 时按原逻辑用默认配置', async () => {
    const h = makeHarness();
    await h.manager.deliverSessionMessage({ toId: NEW_SID, text: 'x', msgId: MSG, mode: 'next', source: 'peer', createCwd: dir });
    expect(h.accounts.boundAccount(NEW_SID)).toBe('default');
    expect(h.configs.get(NEW_SID)).toMatchObject({ model: 'sonnet', effort: 'medium' });
  });

  it('交接指令列出纪要供整理，暂存消息保留在末尾', () => {
    const instruction = buildHandoffInstruction([{ text: '使用 npm', at: 1 }], ['第一条', '第二条']);
    expect(instruction).toContain('不会自动带给新会话');
    expect(instruction).toContain('当前纪要：\n- 使用 npm');
    expect(instruction).not.toContain('record_decision(all=');
    expect(instruction.endsWith('新会话首先处理用户这条消息：\n第一条\n\n第二条')).toBe(true);
    expect(buildHandoffInstruction([])).toContain('当前纪要：无');

    const copied = buildHandoffInstruction([{ text: '必须用 npm', at: 1 }], ['第一条'], undefined, { notesCopied: true });
    expect(copied).toContain('纪要会完整复制给新会话，说明里不要重抄');
    expect(copied).not.toContain('必须用 npm');
    expect(copied).not.toContain('当前纪要');
    expect(copied.endsWith('新会话首先处理用户这条消息：第一条')).toBe(true);
  });

  it('冷会话从原生绑定找项目目录；没有任何记录时用数据目录', () => {
    const { manager } = makeHarness();
    Object.assign(manager, { dual: { local: { store: { get: (id: string) => id === SID ? { cwd: dir } : undefined } } } });
    const store = manager['decisionStore']!;
    expect(store.notes.prepare(SID).dir).toBe(path.join(dir, '.cosyee', 'notes', SID));
    expect(store.notes.prepare(NEW_SID).dir).toBe(path.join(dir, 'notes', NEW_SID));
  });

  it('项目纪要跟随分支，冷读不依赖进程；恢复不删，永久删除清目录和旧文件', async () => {
    const h = makeHarness();
    const manager = h.manager;
    const store = manager['decisionStore']!;
    manager['cwdOf'].set(SID, dir);
    store.append(SID, '原文 #3');
    const source = path.join(dir, '.cosyee', 'notes', SID);
    fs.writeFileSync(path.join(source, '3.md'), '详情');
    Object.assign(manager['sessions'], { fork: async () => ({ sessionId: NEW_SID }) });
    await manager.fork(SID, dir);
    const branch = path.join(dir, '.cosyee', 'notes', NEW_SID);
    expect(fs.readFileSync(path.join(branch, '3.md'), 'utf8')).toBe('详情');
    store.append(NEW_SID, '后续');
    expect(store.list(SID)).toHaveLength(1);
    manager['cwdOf'].clear();
    expect(manager.noteDetail(NEW_SID, '3')).toBe('详情');
    const trash = new Trash(h.store, manager['dots'], new Pins(h.store), Date.now, h.stops, ids => manager.preparePurge(ids));
    trash.softDelete(NEW_SID, dir, '分支');
    trash.restore(NEW_SID);
    expect(store.list(NEW_SID)).toHaveLength(2);
    const legacy = store.notes.legacyPath(NEW_SID, 'md');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, '旧');
    fs.unlinkSync(path.join(dir, 'notes-index', `${NEW_SID}.json`));
    trash.softDelete(NEW_SID, dir, '分支');
    await trash.purge(NEW_SID, async () => null, id => manager.forgetSession(id));
    expect(fs.existsSync(branch)).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.existsSync(source)).toBe(true);
  });

  it('整理轮不重抄纪要，跨机发送取到发送前补记的内容', async () => {
    const h = makeHarness();
    const r = h.startSession(SID);
    r.handleMessage(resultOk);
    const store = h.manager['decisionStore']!;
    store.append(SID, '已有决定');
    h.manager.setSessionSender(async id => {
      const bundle = h.manager.takeRemoteHandoff(id)!;
      expect(bundle.files).toEqual(store.notes.exportBundle(SID));
      expect(bundle.fallback).toContain('补记');
      return { ok: true, msgId: MSG, sessionId: NEW_SID, remoteHandoff: true };
    });
    expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toEqual({ ok: true });
    await vi.waitFor(() => expect(h.writesBySession.get(SID)!.filter(w => w.type === 'user').map(userText).at(-1)).toContain('纪要会完整复制'));
    expect(h.writesBySession.get(SID)!.filter(w => w.type === 'user').map(userText).at(-1)).not.toContain('已有决定');
    store.append(SID, '补记');
    await h.manager['sessionSender']!(SID, { machine: 'peer', message: '说明' });
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
  });

  it('连续交接 A→B→C 时保留全部纪要和详情，各自独立', async () => {
    const h = makeHarness();
    const decisions = (h.manager as any).decisionStore as DecisionStore;
    const third = '88888888-8888-4888-8888-888888888888';
    const handoff = { account: 'acc-c', model: 'opus' };
    decisions.append(SID, 'A 的决定');
    fs.writeFileSync(path.join(path.dirname(decisions.filePath(SID)), '3.md'), '详情');
    await h.manager.deliverSessionMessage({
      toId: NEW_SID, text: '交接给 B', msgId: MSG, mode: 'next', source: 'peer', createCwd: dir, handoff, handoffFrom: SID,
    });
    expect(decisions.list(NEW_SID).map(d => d.text)).toEqual(['A 的决定']);
    decisions.append(NEW_SID, 'B 的决定');
    await h.manager.deliverSessionMessage({
      toId: third, text: '交接给 C', msgId: '99999999-9999-4999-8999-999999999999', mode: 'next',
      source: 'peer', createCwd: dir, handoff, handoffFrom: NEW_SID,
    });
    expect(decisions.list(SID).map(d => d.text)).toEqual(['A 的决定']);
    expect(decisions.list(NEW_SID).map(d => d.text)).toEqual(['A 的决定', 'B 的决定']);
    expect(decisions.list(third).map(d => d.text)).toEqual(['A 的决定', 'B 的决定']);
    expect(h.manager.noteDetail(third, '3')).toBe('详情');
  });

  it('本机交接目标已有纪要时不覆盖，首轮退回旧提示并补原文', async () => {
    const h = makeHarness();
    const store = h.manager['decisionStore']!;
    store.append(SID, '原会话约束');
    store.append(NEW_SID, '已有内容');
    await h.manager.deliverSessionMessage({ toId: NEW_SID, text: '说明', msgId: MSG, mode: 'next',
      createCwd: dir, handoff: { account: 'acc-c', model: 'opus' }, handoffFrom: SID });
    expect(store.list(NEW_SID).map(d => d.text)).toEqual(['已有内容']);
    const notes = h.manager['promptStore']!.read(NEW_SID).notes;
    expect(notes).toContain(HANDOFF_DECISIONS_NOTE);
    expect(notes.join('\n')).toContain('原会话约束');
  });

  it('跨机交接导入完整目录，非法包退回旧提示且不写文件', async () => {
    const h = makeHarness();
    const store = h.manager['decisionStore']!;
    store.append(SID, '原文 #3');
    fs.writeFileSync(path.join(path.dirname(store.filePath(SID)), '3.md'), '详情');
    const notesBundle = store.notes.exportBundle(SID);
    const delivery = { toId: NEW_SID, text: '交接', msgId: MSG, mode: 'next' as const, createCwd: dir, notesBundle };
    await h.manager.deliverSessionMessage(delivery);
    expect(store.notes.exportBundle(NEW_SID)).toEqual(notesBundle);
    expect(h.manager['promptStore']!.read(NEW_SID).notes).toContain(HANDOFF_NOTES_COPIED_NOTE);
    const bad = '88888888-8888-4888-8888-888888888888';
    await h.manager.deliverSessionMessage({ ...delivery, toId: bad, msgId: bad, notesBundle: [...notesBundle, { path: '../x', data: '' }] });
    expect(store.notes.exportBundle(bad)).toEqual([]);
    expect(h.manager['promptStore']!.read(bad).notes).toContain(HANDOFF_DECISIONS_NOTE);
  });

  it('交接新建会话只注入固定提示，原会话纪要不动；普通新建不注入提示', async () => {
    const h = makeHarness();
    const decisions = (h.manager as any).decisionStore as DecisionStore;
    decisions.append(SID, '必须用 npm，不用 pnpm。\n统一叫纪要。');
    const file = decisions.filePath(SID);
    const before = fs.readFileSync(file);

    const received: Array<{ t: string; sessionId?: string; items?: unknown[] }> = [];
    const client = { send: (m: any) => received.push(m) };
    h.manager.addClient(client);
    h.manager.handle(client, { t: 'subscribe', sessionId: NEW_SID });

    await h.manager.deliverSessionMessage({
      toId: NEW_SID,
      text: '交接说明',
      msgId: MSG,
      mode: 'next',
      source: 'peer',
      createCwd: dir,
      handoff: { account: 'acc-c', model: 'opus' },
      handoffFrom: SID,
    });

    // 原会话纪要保持不变
    expect(decisions.list(SID).map((d) => d.text)).toEqual(['必须用 npm，不用 pnpm。', '统一叫纪要。']);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(decisions.list(NEW_SID).map(d => d.text)).toEqual(['必须用 npm，不用 pnpm。', '统一叫纪要。']);
    expect(received.some((m) => m.t === 'decisions' && m.sessionId === NEW_SID && m.items?.length)).toBe(true);

    const newRunner = h.runnersBySession.get(NEW_SID)!;
    newRunner.handleMessage(initFrame);
    await new Promise((res) => setTimeout(res, 20));
    const userWrites = h.writesBySession.get(NEW_SID)!.filter((w) => w.type === 'user').map(userText);
    expect(userWrites).toEqual(['交接说明']);
    const promptStore = (h.manager as any).promptStore as { read(sid: string): { notes: string[] } };
    const notes = promptStore.read(NEW_SID).notes;
    expect(notes).toContain(HANDOFF_NOTES_COPIED_NOTE);
    expect(notes).not.toContain(HANDOFF_DECISIONS_NOTE);
    expect(notes.join('\n')).not.toContain('必须用 npm，不用 pnpm。');
    expect(notes.join('\n')).not.toContain('统一叫纪要。');

    // 普通 session_send 新建会话不复制纪要
    const NEW2 = '88888888-8888-4888-8888-888888888888';
    await h.manager.deliverSessionMessage({
      toId: NEW2,
      text: '普通消息',
      msgId: '99999999-9999-4999-8999-999999999999',
      mode: 'next',
      source: 'peer',
      createCwd: dir,
      sendFrom: SID,
    });
    expect(decisions.list(NEW2)).toEqual([]);
    expect(promptStore.read(NEW2).notes).toEqual([]);
  });
});

describe('到点后的动作：retry-action 校验与到点交接', () => {
  it('setStopOnReset：只在 rate_limit 且 waiting 时允许，其余 400', () => {
    const h = makeHarness();
    expect(h.manager.setStopOnReset(SID, 'handoff')).toMatchObject({ ok: false, code: 400 });
    h.stops.set(SID, h.waitingStop({ kind: 'transient' }));
    expect(h.manager.setStopOnReset(SID, 'handoff')).toMatchObject({ ok: false, code: 400 });
    h.stops.set(SID, h.waitingStop({ state: 'stopped', retryAt: undefined }));
    expect(h.manager.setStopOnReset(SID, 'handoff')).toMatchObject({ ok: false, code: 400 });
    h.stops.set(SID, h.waitingStop({ state: 'gave_up', retryAt: undefined }));
    expect(h.manager.setStopOnReset(SID, 'retry')).toMatchObject({ ok: false, code: 400 });
  });

  it('设置后落盘并随 stop 广播，切回 retry 去掉 onReset', () => {
    const h = makeHarness();
    h.stops.set(SID, h.waitingStop());
    const seen: Array<unknown> = [];
    h.stops.onChange((_id, info) => seen.push(info?.onReset));
    expect(h.manager.setStopOnReset(SID, 'handoff')).toEqual({ ok: true });
    expect(h.stops.get(SID)?.onReset).toBe('handoff');
    expect(h.store.state.stops[SID]?.onReset).toBe('handoff');
    expect(h.manager.setStopOnReset(SID, 'retry')).toEqual({ ok: true });
    expect(h.stops.get(SID)?.onReset).toBeUndefined();
    expect(seen).toEqual(['handoff', undefined]);
  });

  it('retryCancel 与立即重试不保留 onReset', () => {
    const h = makeHarness();
    h.startSession(SID).handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop({ onReset: 'handoff' }));
    (h.manager as any).retryCancel(SID);
    expect(h.stops.get(SID)).toMatchObject({ state: 'stopped' });
    expect(h.stops.get(SID)?.onReset).toBeUndefined();
  });

  it('到点自动交接不要求空闲，登记后立即返回，最后一个委派结束时自动整理', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const a = await h.child('验证');
    h.stops.set(SID, h.waitingStop({ retryAt: Date.now() - 1, onReset: 'handoff' }));
    h.subscribe();
    const send = vi.spyOn(r, 'send');
    await h.manager.pollRetries();
    expect(h.jobs.wrapping).toBe(true);
    expect(h.states().at(-1)).toMatchObject({ state: 'wrapping', remaining: 1 });
    r.handleMessage(resultOk);
    await a.complete('到点交接结果');
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0]![0]).toContain('到点交接结果');
    expect(h.started).toEqual([]);
    await h.store.idle();
  });

  it('取消等待中的到点交接，下一轮轮询不会再次冻结委派', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    r.handleMessage(resultOk);
    const a = await h.child('等待中的委派');
    h.stops.set(SID, h.waitingStop({ retryAt: Date.now() - 1, onReset: 'handoff' }));
    await h.manager.pollRetries();
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    await h.manager.pollRetries();
    expect(h.jobs.wrapping).toBe(false);
    expect(h.stops.get(SID)?.onReset).toBeUndefined();
    await a.complete('继续原任务');
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
  });

  it('到点且 onReset=handoff：不重试原请求，改按「整理记忆 + 新会话记忆」交接', async () => {
    let now = 1_000_000;
    const h = makeHarness({
      now: () => now,
      prefs: { default: { organize: { account: 'acc-b', model: 'opus', effort: 'high' }, target: { account: 'acc-c', model: 'haiku' } } },
    });
    h.startSession(SID, '第一条').handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'handoff' }));
    await h.manager.pollRetries();
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(h.configs.get(SID)).toMatchObject({ model: 'opus', effort: 'high' });
    // 新会话用 = 记忆里的 target（有效时）
    expect(h.manager.takePendingHandoff(SID)).toEqual({ account: 'acc-c', model: 'haiku' });
    expect(h.stops.get(SID)).toBeNull();
    // 到点自动交接不覆盖用户保存的交接记忆
    expect(h.started).toEqual([]);
    await new Promise((res) => setTimeout(res, 20));
    const next = h.runnersBySession.get(SID)!;
    next.handleMessage(initFrame);
    await new Promise((res) => setTimeout(res, 20));
    const texts = h.writesBySession.get(SID)!.filter((w) => w.type === 'user').map(userText);
    expect(texts.some((t) => t.startsWith(HANDOFF_INSTRUCTION))).toBe(true);
    expect(texts.some((t) => t.includes('自动重试'))).toBe(false);
  });

  it('到点自动交接沿用跨引擎目标', async () => {
    const target = { engine: 'agy' as const, account: 'native', model: 'native/model' };
    const h = makeHarness({ prefs: { default: { ...PREF, target } } });
    Object.assign(h.manager, { engineAccount: (engine: string) => engine === 'agy' ? { id: target.account, dir } : null });
    h.startSession(SID).handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop({ retryAt: Date.now() - 1, onReset: 'handoff' }));
    await h.manager.pollRetries();
    expect(h.manager.takePendingHandoff(SID)).toEqual(target);
    expect(h.started).toEqual([]);
  });

  it('记忆 target 无效（账号已不存在）：新会话回落原账号 + 该账号默认模型，整理记忆仍生效', async () => {
    const now = 1_000_000;
    const h = makeHarness({
      now: () => now,
      prefs: { default: { organize: { account: 'acc-b', model: 'opus', effort: 'high' }, target: { account: 'gone', model: 'haiku' } } },
    });
    h.startSession(SID, '第一条').handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'handoff' }));
    await h.manager.pollRetries();
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(h.manager.takePendingHandoff(SID)).toEqual({ account: 'default', model: 'opus', effort: 'high' });
  });

  it('没有交接记忆：整理用 = 原账号 + 会话当前模型和思考程度', async () => {
    const now = 1_000_000;
    const h = makeHarness({ now: () => now });
    h.startSession(SID, '第一条').handleMessage(resultOk);
    h.configs.set(SID, { model: 'opus', effort: 'max' });
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'handoff' }));
    await h.manager.pollRetries();
    expect(h.accounts.boundAccount(SID)).toBe('default');
    expect(h.configs.get(SID)).toMatchObject({ model: 'opus', effort: 'max' });
    expect(h.manager.takePendingHandoff(SID)).toMatchObject({ account: 'default' });
  });

  it('onReset 缺省仍走自动重试', async () => {
    const now = 1_000_000;
    const h = makeHarness({ now: () => now });
    h.startSession(SID, '第一条').handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1 }));
    await h.manager.pollRetries();
    expect(h.stops.get(SID)?.state).toBe('retrying');
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
  });

  it('交接执行失败：stop 转为 stopped，原因写明交接失败', async () => {
    const now = 1_000_000;
    const h = makeHarness({ now: () => now });
    h.startSession(SID, '第一条').handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'handoff', account: 'acc-c' }));
    h.accounts.valid.delete('acc-c');
    await h.manager.pollRetries();
    const stop = h.stops.get(SID)!;
    expect(stop.state).toBe('stopped');
    expect(stop.reason).toContain('交接失败');
    expect(stop.onReset).toBeUndefined();
    expect(h.manager.takePendingHandoff(SID)).toBeNull();
  });

  it('setStopOnReset(switch) 落盘并可切回 retry 去掉', () => {
    const h = makeHarness();
    h.stops.set(SID, h.waitingStop());
    expect(h.manager.setStopOnReset(SID, 'switch')).toEqual({ ok: true });
    expect(h.stops.get(SID)?.onReset).toBe('switch');
    expect(h.store.state.stops[SID]?.onReset).toBe('switch');
    expect(h.manager.setStopOnReset(SID, 'retry')).toEqual({ ok: true });
    expect(h.stops.get(SID)?.onReset).toBeUndefined();
    expect(h.store.state.stops[SID]?.onReset).toBeUndefined();
  });

  it('到点且 onReset=switch：切到建议账号并触发重跑', async () => {
    const now = 1_000_000;
    const h = makeHarness({
      now: () => now,
      suggestAccount: () => ({ account: 'acc-c', remainPct: 80 }),
    });
    h.startSession(SID, '第一条').handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'switch' }));
    await h.manager.pollRetries();
    expect(h.accounts.boundAccount(SID)).toBe('acc-c');
    expect(h.stops.get(SID)?.state).toBe('retrying');
  });

  it('到点且 onReset=switch 但没有其它可用账号：stop 转为 stopped 并写明切换账号失败', async () => {
    const now = 1_000_000;
    const h = makeHarness({
      now: () => now,
      suggestAccount: () => null,
    });
    h.startSession(SID, '第一条').handleMessage(resultOk);
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'switch' }));
    await h.manager.pollRetries();
    const stop = h.stops.get(SID)!;
    expect(stop.state).toBe('stopped');
    expect(stop.reason).toContain('切换账号失败');
    expect(stop.onReset).toBeUndefined();
  });
});

describe('额度压缩与原账号续跑', () => {
  const compact = { account: 'acc-b', model: 'haiku' };
  const original = { model: 'opus', effort: 'high', permissionMode: 'plan', ultracode: true } as const;
  const boundary = { type: 'system', subtype: 'compact_boundary' };

  function setup(bound: string | null = null, deferRecover = false) {
    const h = makeHarness({ deferRecover });
    if (bound) h.accounts.bind(SID, bound);
    h.configs.set(SID, original);
    const stop = h.waitingStop({ retryAt: 100, resetsAt: 1, account: bound ?? 'default', onReset: 'compact', onResetCompact: compact });
    h.stops.set(SID, stop);
    const client = { send: vi.fn() };
    const start = () => h.manager.handle(client, { t: 'retry.compact', sessionId: SID, compact });
    const running = async () => {
      await vi.waitFor(() => expect(h.stops.get(SID)?.quotaCompact?.phase).toBe('compacting'));
      const r = h.runnersBySession.get(SID)!;
      r.handleMessage(initFrame);
      return r;
    };
    return { ...h, start, client, stop, running };
  }

  it.each([null, 'acc-c'])('直接压缩并按原配置重试，恢复绑定 %s，隔离并发请求和用户消息', async bound => {
    const h = setup(bound);
    const send = vi.spyOn(Runner.prototype, 'send');
    const resume = vi.spyOn(h.manager, 'resumeSession');
    const restored = vi.fn();
    h.stops.onChange((_, info) => { if (info?.state === 'waiting') restored(info); });
    h.start();
    expect(h.stops.get(SID)?.quotaCompact?.phase).toBe('switching-out');
    h.manager.handle(h.client, { t: 'send', sessionId: SID, text: '第一条', cwd: dir, config: CFG, id: MSG, isNew: false });
    const r = await h.running();
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(r.accountId).toBe('acc-b');
    expect(r.config.model).toBe('haiku');
    expect(h.stops.get(SID)?.quotaCompact).toMatchObject({
      originalConfig: original, originalAccount: bound ?? 'default', originalBinding: { kind: 'claude', boundAccount: bound },
    });
    h.manager.handle(h.client, { t: 'send', sessionId: SID, text: '第二条', cwd: dir, config: CFG, id: NEW_SID, isNew: false });
    expect(h.queues.read(SID).map(q => q.text)).toEqual(['第一条', '第二条']);
    expect(h.configs.get(SID)?.model).toBe('haiku');
    h.start();
    h.manager.handle(h.client, { t: 'retry.now', sessionId: SID });
    h.manager.handle(h.client, { t: 'retry.cancel', sessionId: SID });
    await h.manager.pollRetries();
    expect(h.client.send.mock.calls.filter(([m]) => m.t === 'error')).toHaveLength(2);
    expect(await h.manager.switchSessionAccount(SID, 'acc-c')).toMatchObject({ ok: false, code: 409 });
    expect(h.manager.setStopOnReset(SID, 'retry')).toMatchObject({ ok: false });
    expect(send.mock.calls.map(([text]) => text)).toEqual(['/compact']);
    r.handleMessage(boundary);
    r.handleMessage(resultOk);
    expect(h.stops.get(SID)?.state).toBe('compacting'); // onTurnOk 不能清记录
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('retrying'));
    expect(restored).toHaveBeenCalledWith(h.stop);
    expect(h.accounts.boundAccount(SID)).toBe(bound);
    expect(h.configs.get(SID)).toEqual(original);
    expect(h.runnersBySession.get(SID)?.accountId).toBe(bound ?? 'default');
    expect(send.mock.calls.map(([text]) => text)).toEqual(['/compact', retryPromptText('rate_limit'), '第一条', '第二条']);
    expect(send.mock.calls.slice(1).every(([, config]) => config.model === 'opus' && config.effort === 'high')).toBe(true);
    expect(resume).not.toHaveBeenCalled();
    await h.manager.shutdown();
    await h.store.idle();
  });

  it('服务启动恢复不接管本进程刚收到的压缩请求，空错误也按失败处理', async () => {
    const h = setup(null, true);
    h.start();
    h.manager.startRecovery();
    const r = await h.running();
    h.manager['onRunnerStopped'](SID, { kind: 'transient', reason: '' });
    r.handleMessage(boundary);
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('waiting'));
    expect(h.stops.get(SID)?.error).toContain('压缩失败');
    expect(h.accounts.boundAccount(SID)).toBeNull();
    expect(h.manager.hasLiveRunner(SID)).toBe(false);
    await h.manager.shutdown();
    await h.store.idle();
  });

  it.each(['再次限额', '发送异常'])('续跑同步返回%s 时保留新错误，不释放暂存消息', async mode => {
    const h = setup();
    h.start();
    const r = await h.running();
    h.manager.handle(h.client, { t: 'send', sessionId: SID, text: '追加', cwd: dir, config: CFG, id: MSG, isNew: false });
    const send = vi.spyOn(Runner.prototype, 'send').mockImplementation(() => {
      if (mode === '发送异常') throw new Error(mode);
      h.manager['onRunnerStopped'](SID, { kind: 'rate_limit', reason: mode });
    });
    r.handleMessage(boundary);
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('waiting'));
    if (mode === '再次限额') {
      expect(h.stops.get(SID)).toMatchObject({ reason: mode, attempts: 1 });
      expect(h.stops.get(SID)?.onReset).toBeUndefined();
    } else expect(h.stops.get(SID)).toMatchObject({ error: mode, onResetCompact: compact });
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.queues.read(SID)).toMatchObject([{ text: '追加', state: 'held' }]);
    await h.manager.shutdown(0); // 模拟同步失败的 send 不会启动子进程
    await h.store.idle();
  });

  it('到点压缩后原账号再次额度用尽，产生全新的停止记录', async () => {
    const h = setup();
    await h.manager.pollRetries();
    const r = await h.running();
    r.handleMessage(boundary);
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('retrying'));
    const retry = h.runnersBySession.get(SID)!;
    retry.handleMessage(initFrame);
    retry.handleMessage({ type: 'result', is_error: true, result: 'usage limit' });
    expect(h.stops.get(SID)).toMatchObject({ kind: 'rate_limit', state: 'waiting', reason: 'usage limit', attempts: 1 });
    expect(h.stops.get(SID)?.onReset).toBeUndefined();
    expect(h.stops.get(SID)?.retryAt).toBeGreaterThan(Date.now());
    await h.manager.shutdown();
    await h.store.idle();
  });

  it('压缩中切回失败时移除临时绑定，保留显式原账号和暂存消息', async () => {
    const h = setup('acc-c');
    h.start();
    const r = await h.running();
    const check = h.accounts.validateTarget!;
    h.accounts.validateTarget = id => id === 'acc-c' ? { ok: false, code: 400, error: '未登录' } : check(id);
    h.manager.handle(h.client, { t: 'send', sessionId: SID, text: '追加', cwd: dir, config: CFG, id: MSG, isNew: false });
    r.handleMessage(boundary);
    r.handleMessage(resultOk);
    await vi.waitFor(() => expect(h.stops.get(SID)?.error).toContain('切回原账号失败'));
    expect(h.accounts.boundAccount(SID)).toBe('acc-c');
    expect(h.configs.get(SID)).toEqual(original);
    expect(h.manager.hasLiveRunner(SID)).toBe(false);
    await h.manager.deliverPeerQueue(SID);
    expect(h.queues.read(SID)).toMatchObject([{ text: '追加', state: 'held' }]);
    await h.manager.shutdown();
    await h.store.idle();
  });

  it.each(['无边界', '回合报错', '中断', '取消', '切回失败'])('%s 时恢复 waiting 和原绑定，不续跑也不反复触发', async mode => {
    const h = setup();
    const send = vi.spyOn(Runner.prototype, 'send');
    const restored = new Promise<Parameters<StopStore['set']>[1]>(resolve => {
      let compacting = false;
      const unsubscribe = h.stops.onChange((id, info) => {
        if (id !== SID || !info) return;
        if (info.state === 'compacting' && info.quotaCompact?.phase === 'compacting') compacting = true;
        if (compacting && info.state === 'waiting' && info.quotaCompact === undefined) {
          unsubscribe();
          resolve(info);
        }
      });
    });
    h.start();
    const r = await h.running();
    if (mode === '切回失败') h.accounts.valid.delete('default');
    if (mode === '取消') h.manager.handle(h.client, { t: 'interrupt', sessionId: SID });
    else {
      r.handleMessage(mode === '无边界' ? { ...boundary, parent_tool_use_id: 'child' } : boundary);
      r.handleMessage(mode === '回合报错' ? { type: 'result', is_error: true, result: 'compact failed' }
        : mode === '中断' ? { ...resultOk, terminal_reason: 'interrupted' } : resultOk);
    }
    const signal = await restored;
    const result = h.stops.get(SID);
    expect(result).toEqual(signal);
    expect(result?.state).toBe('waiting');
    if (mode === '取消') expect(result?.error).toBe('压缩已取消');
    expect(result).toMatchObject({ retryAt: 100, resetsAt: 1, error: expect.any(String), onReset: 'compact', onResetCompact: compact });
    expect(result?.quotaCompact).toBeUndefined();
    if (mode === '切回失败') expect(result?.error).toContain('切回原账号失败');
    if (mode === '回合报错') expect(result?.error).toContain('compact failed');
    expect(h.accounts.boundAccount(SID)).toBeNull();
    expect(h.configs.get(SID)).toEqual(original);
    await h.manager.pollRetries();
    expect(h.stops.get(SID)?.state).toBe('waiting');
    expect(send).toHaveBeenCalledTimes(1);
    await h.manager.shutdown();
    await h.store.idle();
  });

  it('重启从磁盘快照切回原账号，清除 inflight，不续跑', async () => {
    const file = path.join(dir, 'state.json');
    const store = stores.track(new StateStore(file));
    const snapshot = {
      phase: 'compacting', target: compact, originalAccount: 'acc-c',
      originalBinding: { kind: 'claude', boundAccount: 'acc-c' }, originalConfig: original,
    } as const;
    new StopStore(store).set(SID, {
      kind: 'rate_limit', reason: 'limit', attempts: 1, state: 'compacting', quotaCompact: snapshot,
      at: 100, retryAt: 300, cwd: dir, onReset: 'compact', onResetCompact: compact,
    });
    new DotState(store).markInflight(SID, dir, 'generating');
    await store.idle();
    const h = makeHarness();
    h.accounts.bind(SID, 'acc-b');
    h.configs.set(SID, { ...CFG, model: 'haiku' });
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('waiting'));
    expect(h.stops.get(SID)).toMatchObject({ error: expect.stringContaining('服务重启'), retryAt: 300, onResetCompact: compact });
    expect(h.stops.get(SID)?.quotaCompact).toBeUndefined();
    expect(h.accounts.boundAccount(SID)).toBe('acc-c');
    expect(h.configs.get(SID)).toEqual(original);
    expect(h.store.state.inflight[SID]).toBeUndefined();
    expect(h.runnersBySession.size).toBe(0);
    await h.manager.shutdown();
    await h.store.idle();
  });

  it('WS 与到点动作校验目标，切换动作与取消清除目标和错误', async () => {
    const h = setup();
    for (const bad of [undefined, {}, { ...compact, account: 'default' }, { ...compact, account: 'gone' }, { ...compact, model: 'bad' }]) {
      expect(h.manager.setStopOnReset(SID, 'compact', bad as typeof compact)).toMatchObject({ ok: false });
      h.manager.handle(h.client, { t: 'retry.compact', sessionId: SID, compact: bad as typeof compact });
    }
    await vi.waitFor(() => expect(h.client.send.mock.calls.filter(([m]) => m.t === 'error')).toHaveLength(5));
    expect(h.manager.setStopOnReset(SID, 'retry')).toEqual({ ok: true });
    expect(h.stops.get(SID)).not.toHaveProperty('onReset');
    expect(h.stops.get(SID)).not.toHaveProperty('onResetCompact');
    expect(h.stops.get(SID)).not.toHaveProperty('error');
    h.manager.setStopOnReset(SID, 'compact', compact);
    h.manager.handle(h.client, { t: 'retry.cancel', sessionId: SID });
    expect(h.stops.get(SID)).not.toHaveProperty('onResetCompact');
    h.stops.set(SID, { ...h.stop, onResetCompact: undefined });
    await h.manager.pollRetries();
    expect(h.stops.get(SID)?.error).toContain('缺少');
    h.stops.set(SID, h.stop);
    h.accounts.valid.delete('acc-b');
    await h.manager.pollRetries();
    expect(h.stops.get(SID)).toMatchObject({ state: 'waiting', error: '账号不存在' });
    expect(h.runnersBySession.size).toBe(0);
    await h.manager.shutdown();
    await h.store.idle();
  });
});

describe('HTTP：handoff / handoff-prefs / retry-action', () => {
  async function startHttp(h: ReturnType<typeof makeHarness>, extra: Partial<HttpDeps> = {}) {
    let port = 0;
    const deps = {
      manager: h.manager,
      accounts: h.accounts,
      store: h.store,
      sessions: { findCwd: async (id: string) => (id === SID ? dir : null) },
      listActive: () => [],
      ...extra,
    } as unknown as HttpDeps;
    const handler = createHandler({ ...deps, port: () => port });
    const srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return {
      base,
      post,
      close: () =>
        new Promise<void>((resolve) => {
          srv.closeAllConnections?.();
          srv.close(() => resolve());
        }),
    };
  }

  it('GET handoff-prefs 返回整张表；POST handoff 校验与状态码；retry-action 校验', async () => {
    const h = makeHarness();
    h.store.setHandoffPref('default', PREF);
    h.startSession(SID).handleMessage(resultOk);
    const srv = await startHttp(h);
    try {
      const prefs = await (await fetch(`${srv.base}/api/handoff-prefs`)).json();
      expect(prefs).toEqual({ default: PREF });

      const url = `/api/sessions/${SID}/handoff`;
      // 400：缺参数 / 字段不合法
      expect((await srv.post(url, { ...PREF, target: { ...PREF.target, engine: 'unknown' } })).status).toBe(400);
      expect((await srv.post(url, { ...PREF, organize: { ...PREF.organize, engine: 'agy' } })).status).toBe(400);
      expect((await srv.post(url, {})).status).toBe(400);
      expect((await srv.post(url, { organize: PREF.organize })).status).toBe(400);
      expect((await srv.post(url, { organize: { account: 'default' }, target: PREF.target })).status).toBe(400);
      // 400：模型在目标账号不可用
      const bad = await srv.post(url, { organize: PREF.organize, target: { account: 'acc-c', model: 'glm-4.6' } });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toContain('该账号不支持模型');
      // 404：会话不存在
      const none = await srv.post('/api/sessions/22222222-2222-4222-8222-222222222222/handoff', PREF);
      expect(none.status).toBe(404);
      // 202：成功
      const ok = await srv.post(url, PREF);
      expect(ok.status).toBe(202);
      expect(await ok.json()).toEqual({ ok: true });
      expect(h.accounts.boundAccount(SID)).toBe('acc-b');
      expect(h.started).toEqual([{ from: 'default', pref: PREF }]);

      // retry-action：action 不合法 400；没有 stop 记录 400；rate_limit waiting 200
      expect((await srv.post(`/api/sessions/${SID}/retry-action`, { action: 'x' })).status).toBe(400);
      expect((await srv.post(`/api/sessions/${SID}/retry-action`, { action: 'handoff' })).status).toBe(400);
      h.stops.set(SID, h.waitingStop());
      expect((await srv.post(`/api/sessions/${SID}/retry-action`, { action: 'handoff' })).status).toBe(200);
      expect(h.stops.get(SID)?.onReset).toBe('handoff');
      const compact = { account: 'acc-c', model: 'haiku' };
      const action = `/api/sessions/${SID}/retry-action`;
      for (const bad of [undefined, {}, { account: 'acc-c', model: 1 }, { ...compact, account: 'acc-b' }]) {
        expect((await srv.post(action, { action: 'compact', compact: bad })).status).toBe(400);
      }
      expect((await srv.post(action, { action: 'compact', compact })).status).toBe(200);
      expect(h.stops.get(SID)).toMatchObject({ onReset: 'compact', onResetCompact: compact });
      expect((await srv.post(`/api/sessions/${SID}/retry-action`, { action: 'switch' })).status).toBe(200);
      expect(h.stops.get(SID)?.onReset).toBe('switch');
      expect(h.stops.get(SID)).not.toHaveProperty('onResetCompact');
    } finally {
      await srv.close();
    }
  });

  it('两个引擎的 default 交接设置独立，按账号模型列表校验', async () => {
    const h = makeHarness();
    Object.assign(h.manager, {
      engineAccount: (engine: string) => engine === 'codex' ? { id: 'default', dir } : null,
      codexModels: async () => [{ id: 'native/model', name: 'test' }],
    });
    const srv = await startHttp(h);
    const put = (model: string, engine?: string) => {
      const choice = { account: 'default', model };
      return fetch(srv.base + '/api/handoff-prefs/default', { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine, organize: choice, target: choice }) });
    };
    try {
      const defaults = { engine: 'codex', account: 'default', effort: 'high' };
      expect((await srv.post('/api/defaults', { ...defaults, model: 'native/model' })).status).toBe(200);
      expect((await srv.post('/api/defaults', { ...defaults, model: 'other' })).status).toBe(400);
      expect((await put('sonnet')).status).toBe(200);
      expect((await put('native/model', 'codex')).status).toBe(200);
      expect((await put('other', 'codex')).status).toBe(400);
      expect(h.store.state.handoffPrefs.default.organize.model).toBe('sonnet');
      expect(h.store.state.handoffPrefs['codex:default'].target.model).toBe('native/model');
      const target = { engine: 'codex', account: 'default', model: 'native/model' };
      const pref = { organize: { account: 'default', model: 'sonnet' }, target };
      const saved = await fetch(srv.base + '/api/handoff-prefs/default', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pref),
      });
      expect(saved.status).toBe(200);
      expect(h.store.state.handoffPrefs.default).toEqual(pref);
      expect((await srv.post(`/api/sessions/${SID}/handoff`, pref)).status).toBe(202);
      expect(h.manager.takePendingHandoff(SID)).toEqual(target);
    } finally { await srv.close(); }
  });

  it('HTTP 交接经本机信箱投递到 Pi 新会话，保留自定义档而非模型默认档', async () => {
    const h = makeHarness();
    const engines = new SessionEngines(path.join(dir, 'engines.json'));
    const target = { engine: 'pi', account: 'pi-b', model: 'provider/model', effort: 'custom-1' };
    Object.assign(h.manager['sessions'], { locateSync: () => null });
    Object.assign(h.manager, {
      engines,
      engineAccount: (engine: string, id: string) => engine === 'pi' && id === target.account ? { id, dir } : null,
      piModels: async () => [{ id: target.model, name: 'Model', efforts: ['low', 'custom-1'], defaultEffort: 'low' }],
    });
    const srv = await startHttp(h);
    const db = new CollabDb(':memory:');
    const peers = { selfName: () => 'local', resolve: () => undefined, refresh: async () => [] };
    const mailbox = new Mailbox({ db, peers, fetch: async () => { throw new Error('非本机消息'); } });
    const messenger = new SessionMessenger({
      db, mailbox, peers, manager: h.manager, titleOf: () => '', collabWorkspace: () => dir,
    });
    h.manager.setSessionSender((id, args) => messenger.send(id, args));
    mailbox.start();
    try {
      const response = await srv.post(`/api/sessions/${SID}/handoff`, { organize: SAME_ACCOUNT.organize, target });
      expect(response.status).toBe(202);
      const send = vi.spyOn(h.manager as any, 'sendInternal').mockImplementation(() => {});
      const deliver = vi.spyOn(h.manager, 'deliverSessionMessage');
      const sent = await h.manager['sessionSender']!(SID, { message: '交接说明' });
      if (!sent.ok) throw new Error(sent.error);
      expect(JSON.parse(db.getMailIn(sent.msgId)!.payload).handoff).toEqual(target);
      await mailbox.drainDispatch();
      await expect(deliver.mock.results[0]?.value).resolves.toBe('ok');
      expect(engines.get(sent.sessionId)).toMatchObject({ engine: 'pi', accountId: target.account });
      expect(send.mock.calls[0]?.[0]).toBe(sent.sessionId);
      expect(send.mock.calls[0]?.[3]).toEqual({ engine: 'pi', model: target.model, effort: 'custom-1' });
      expect(h.handoffOrigins[sent.sessionId]).toBe(SID);
    } finally {
      mailbox.stop();
      db.close();
      h.manager.forgetSession(SID, { notify: false });
      await srv.close();
    }
  });

  it('Pi 默认配置、交接设置和新会话交接保留动态 effort，并按模型元数据拒绝不支持档位', async () => {
    const h = makeHarness();
    const piModels = async () => [{
      id: 'provider/model', name: 'Model',
      efforts: ['none', 'low', 'max', 'custom-1'], defaultEffort: 'low',
    }];
    Object.assign(h.manager, {
      engines: new SessionEngines(path.join(dir, 'engines.json')),
      engineAccount: (engine: string, id?: string) => engine === 'pi' ? { id: id ?? 'default', dir } : null,
      piModels,
    });
    const srv = await startHttp(h);
    try {
      expect((await srv.post('/api/defaults', {
        engine: 'pi', account: 'default', model: 'provider/model', effort: 'custom-1',
      })).status).toBe(200);
      expect(h.store.state.engineConfigs?.['pi:default']).toMatchObject({
        engine: 'pi', model: 'provider/model', effort: 'custom-1',
      });
      expect((await srv.post('/api/defaults', {
        engine: 'pi', account: 'default', model: 'provider/model', effort: 'medium',
      })).status).toBe(400);

      const choice = { account: 'default', model: 'provider/model', effort: 'custom-1' };
      const target = { ...choice, engine: 'pi' as const, effort: 'max' };
      const put = (body: unknown) => fetch(srv.base + '/api/handoff-prefs/default', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect((await put({ engine: 'pi', organize: choice, target })).status).toBe(200);
      expect(h.store.state.handoffPrefs['pi:default']?.organize.effort).toBe('custom-1');
      expect(h.store.state.handoffPrefs['pi:default']?.target.effort).toBe('max');
      expect((await put({ engine: 'pi', organize: choice, target: { ...target, effort: 'medium' } })).status).toBe(400);

      (h.manager as unknown as { engines: SessionEngines }).engines.set(NEW_SID, { engine: 'pi', accountId: 'default' });
      const send = vi.spyOn(h.manager as any, 'sendInternal').mockImplementation(() => {});
      const out = await h.manager.deliverSessionMessage({
        toId: NEW_SID, text: '交接', msgId: MSG, mode: 'next', createCwd: dir,
        handoff: { account: 'default', model: 'provider/model', effort: 'max', engine: 'pi' },
      });
      expect(out).toBe('ok');
      expect(send.mock.calls[0]?.[3]).toEqual({ engine: 'pi', model: 'provider/model', effort: 'max' });
      send.mockRestore();
    } finally {
      await srv.close();
    }
  });

  it('Pi 换号 HTTP 按目标账号模型校验动态 effort 并写回配置', async () => {
    const h = makeHarness();
    const engines = new SessionEngines(path.join(dir, 'engines.json'));
    const piModels = async () => [{
      id: 'provider/model', name: 'Model',
      efforts: ['none', 'max', 'custom-1'], defaultEffort: 'custom-1',
    }];
    Object.assign(h.manager, {
      engines,
      engineAccount: (engine: string, id?: string) => engine === 'pi' ? { id: id ?? 'default', dir } : null,
      piModels,
    });
    engines.set(SID, { engine: 'pi', accountId: 'default' });
    h.configs.set(SID, { engine: 'pi', model: 'provider/model', effort: 'none' });
    const srv = await startHttp(h);
    const post = (body: unknown) => fetch(`${srv.base}/api/sessions/${SID}/account`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      expect((await post({ account: 'default', effort: 'medium', wait: true })).status).toBe(400);
      expect(h.configs.get(SID)?.effort).toBe('none');
      expect((await post({ account: 'default', model: 'provider/model', effort: 'custom-1', wait: true })).status).toBe(200);
      expect(h.configs.get(SID)).toMatchObject({ model: 'provider/model', effort: 'custom-1' });
      expect((await post({ account: 'default', effort: 'max', wait: true })).status).toBe(200);
      expect(h.configs.get(SID)?.effort).toBe('max');
    } finally {
      await srv.close();
    }
  });

  it('PUT handoff-prefs/:account：成功保存；账号不存在或选择里账号不存在被拒', async () => {
    const h = makeHarness();
    // 路由校验的账号库与 harness 的 accounts mock 是两份数据。
    const pref = { organize: { ...PREF.organize, account: 'accb' }, target: { ...PREF.target, account: 'accc' } };
    h.store.accountDb.write([
      { op: 'add', family: 'claude', account: { id: pref.organize.account, label: 'B', dir: path.join(dir, 'accb'), createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: pref.target.account, label: 'C', dir: path.join(dir, 'accc'), createdAt: 1 } },
    ]);
    const srv = await startHttp(h);
    const put = (account: string, body: unknown) =>
      fetch(`${srv.base}/api/handoff-prefs/${account}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const ok = await put('default', pref);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true });
      expect(h.store.state.handoffPrefs?.default).toEqual(pref);
      expect(await (await fetch(`${srv.base}/api/handoff-prefs`)).json()).toEqual({ default: pref });
      // 账号不存在
      const noAcct = await put('nope', pref);
      expect(noAcct.status).toBe(400);
      expect(((await noAcct.json()) as { error: string }).error).toContain('账号不存在');
      expect(h.store.state.handoffPrefs?.nope).toBeUndefined();
      // 选择里的账号不存在 / 字段缺失
      expect((await put('default', { ...pref, target: { account: 'nope', model: 'opus' } })).status).toBe(400);
      expect((await put('default', { organize: pref.organize })).status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  it('带委派的 POST 立即返回剩余数，双击复用进度，DELETE 仅取消一次', async () => {
    const h = wrapHarness();
    h.startSession(SID);
    const a = await h.child('双击');
    const srv = await startHttp(h);
    const url = `/api/sessions/${SID}/handoff`;
    try {
      const responses = await Promise.all([srv.post(url, PREF), srv.post(url, PREF)]);
      for (const response of responses) {
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ ok: true, wrapping: 1 });
      }
      expect(a.runs).toHaveLength(1);
      for (const cancelled of [true, false]) {
        const res = await fetch(srv.base + url, { method: 'DELETE' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, cancelled });
      }
      expect(a.runs[0]!.o.signal.aborted).toBe(false);
      await a.complete('取消后才返回的进度');
      expect(h.started).toEqual([]);
    } finally { await srv.close(); await h.store.idle(); }
  });

  it('会话正在执行且无委派时 handoff 返回 202，安全点后整理', async () => {
    const h = makeHarness();
    const r = h.startSession(SID);
    const srv = await startHttp(h);
    try {
      const res = await srv.post(`/api/sessions/${SID}/handoff`, PREF);
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true, wrapping: 0 });
      expect(h.started).toEqual([]);
      r.handleMessage(resultOk);
      await vi.waitFor(() => expect(h.started).toHaveLength(1));
    } finally {
      await srv.close();
    }
  });
});
