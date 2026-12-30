import { testSessions } from './session/sessionFixture.js';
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
import { retryPromptText } from './session/coordinator/retry.js';
import { suggestSessionAccount } from './accounts/quotaAdvice.js';
import { Manager, type ManagerOptions, type SessionAccounts } from './claude/manager.js';
import { publishedFixture } from './notes/publishedFixture.js';
import type { DecisionStore } from './claude/decisionStore.js';
import { buildHandoffInstruction, HANDOFF_DECISIONS_NOTE, HANDOFF_NOTES_COPIED_NOTE, HANDOFF_INSTRUCTION } from './session/coordinator/handoffInstruction.js';
import { createHandler, type HttpDeps } from './http.js';
import { CollabDb } from './collab/db.js';
import { Mailbox } from './collab/mailbox.js';
import { SessionMessenger } from './collab/sessionMsg.js';
import { Trash } from './trash.js';
import { Pins } from './pins.js';
import { DotState } from './state.js';
import { StopStore } from './stops.js';
import { SessionStore } from './session/store.js';
import type { BackendResult, BackendRunOptions } from './delegate/backend.js';
import { StateStore, sanitizeHandoffPrefs } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { FakeMain, fakeMainAccounts, fakeMainHost } from './engine/testing/fakeMain.js';

type Json = Record<string, any>;

const SID = '11111111-1111-4111-8111-111111111111';
const NEW_SID = '55555555-5555-4555-8555-555555555555';
const MSG = 'aaaa1111-1111-4111-8111-111111111111';
const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };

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
  expect(path.dirname(dir)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(dir)).toMatch(/^cosyee-handoff-/);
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

function makeHarness(opts: {
  now?: () => number;
  deferRecover?: boolean;
  prefs?: Record<string, HandoffPref>;
  sessionDefaults?: SessionConfig | null;
  suggestAccount?: ManagerOptions['suggestAccount'];
  prepare?: (runner: FakeMain) => void;
} = {}) {
  const store = stores.track(new StateStore(path.join(dir, 'state.json')));
  const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') });
  const dots = new DotState(store);
  const stops = new StopStore(store, opts.now ? { now: opts.now } : undefined);
  const accounts = makeAccounts();
  const origBind = sessionStore.bind.bind(sessionStore);
  vi.spyOn(sessionStore, 'bind').mockImplementation((sid, input) => {
    if (input.accountId) accounts.bindings.set(sid, input.accountId);
    origBind(sid, input);
  });
  const origUnbind = sessionStore.unbind.bind(sessionStore);
  vi.spyOn(sessionStore, 'unbind').mockImplementation((sid, scope) => {
    if (scope !== 'engine') accounts.bindings.delete(sid);
    origUnbind(sid, scope);
  });
  const configs = {
    get: (id: string) => sessionStore.configOf(id),
    set: (id: string, c: SessionConfig) => sessionStore.setConfig(id, c),
  };
  const sessions = Object.assign(testSessions(dots), { findCwd: async (id: string) => (id === SID ? dir : null), locate: async () => null, scan: async () => null });
  const host = fakeMainHost({ accounts: fakeMainAccounts(accounts.valid, dir), prepare: opts.prepare });
  const started: Array<{ from: string; pref: HandoffPref }> = [];
  const handoffOrigins: Record<string, string> = {};
  const sendOrigins: Record<string, string> = {};
  const origSetOrigin = sessionStore.setOrigin.bind(sessionStore);
  vi.spyOn(sessionStore, 'setOrigin').mockImplementation(((kind: any, newId: string, value: any) => {
    if (kind === 'handoff') handoffOrigins[newId] = value;
    if (kind === 'send') sendOrigins[newId] = value;
    origSetOrigin(kind, newId, value);
  }) as any);
  const prefs = opts.prefs ?? {};
  const manager = new Manager({
    dual: host.dual,
    dots,
    deferRecover: opts.deferRecover,
    sessions, transcriptWrites: sessions.transcripts,
    sessionStore,
    accounts,
    stops,
    plans: { upsert: () => {}, get: () => undefined, forget: () => {} },
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.suggestAccount ? { suggestAccount: opts.suggestAccount } : {}),
    sessionDefaults: () => (opts.sessionDefaults === undefined ? { model: 'sonnet', effort: 'medium' } : opts.sessionDefaults),
    accountModels: { remembered: () => null, defaults: () => ({ model: 'opus', effort: 'high' }) },
    handoffPrefOf: (a) => prefs[a] ?? null,
    onHandoffStarted: (from, pref) => started.push({ from, pref }),
    timings: { idleMs: 60_000, requestTimeoutMs: 1000 },
  });
  const client = { send: (_m: any) => {} };
  manager.addClient(client);
  const startSession = (sid: string, text = 'hello', config = CFG) => {
    // 交接从已开轮的宿主开始，后续追加仍由 Manager 受理。
    if (!accounts.boundAccount(sid)) sessionStore.bind(sid, { engine: 'claude', accountId: accounts.resolve(sid).id });
    sessionStore.setConfig(sid, config);
    manager['cwdOf'].set(sid, dir);
    manager['recoveryRunner'](sid, dir, config, true).send(text, config, '00000000-0000-4000-8000-000000000001');
    return host.last(sid);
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
  return { store, sessionStore, stops, accounts, configs, manager, mailbox: host.dual.local.mailbox, host, started, handoffOrigins, sendOrigins, startSession, waitingStop };
}

const PREF: HandoffPref = {
  organize: { account: 'acc-b', model: 'opus', effort: 'high' },
  target: { account: 'acc-c', model: 'haiku', effort: 'low' },
};

const SAME_ACCOUNT: HandoffPref = { ...PREF, organize: { ...CFG, account: 'default' } };

/** 真实 Manager / DelegateJobs，只替换委派后端，分别控制每个任务的每次答复。 */
function finishNote(h: ReturnType<typeof makeHarness>, text = '交接说明') {
  const active = h.manager.handoffs.active.get(SID)!;
  const runner = h.host.last(SID);
  const { store } = h.host.dual.local;
  if (!store.get(SID)) store.save({ sessionId: SID, account: { machine: 'local', type: runner.engine, accountId: runner.accountId },
    cwd: runner.cwd, model: runner.config.model, kind: 'chat', createdAt: Date.now(), lastActiveAt: Date.now(), revision: 0 });
  runner.openInput(store, active.writerMessageId!);
  const turnId = h.host.dual.local.handoffs.lastTurn(SID)!;
  runner.finish({ turnId, text });
  return active.record!;
}

function wrapHarness() {
  const h = makeHarness({ now: () => Date.now() });
  const jobs = h.manager['jobsFor'](SID);
  const sent: Json[] = [];
  const client = { send: (msg: Json) => sent.push(msg) };
  const subscribe = () => h.manager.handle(client, { t: 'subscribe', sessionId: SID });
  const states = () => sent.filter(m => m.t === 'handoff').map(m => m.info);
  const child = async (name: string, waitForRun = true) => {
    const runs: { o: BackendRunOptions; finish: (text: string) => void }[] = [];
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const backend = {
      id: 'fake', label: 'fake', available: () => true, models: async () => ({ models: [], current: null, at: 0 }),
      run: (o: BackendRunOptions) => new Promise<BackendResult>(resolve => {
        const sessionId = 'backend-' + name;
        o.onSession?.(sessionId, 'default');
        runs.push({ o, finish: response => resolve({ sessionId, response, stopReason: 'end_turn', toolCalls: 0 }) });
        started();
        o.signal.addEventListener('abort', () => resolve({ sessionId, response: '', stopReason: 'cancelled', toolCalls: 0 }), { once: true });
      }),
    };
    const ctx = { cwd: dir, backend, agents: { configDir: dir, cwd: dir, disabled: [] } };
    await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '执行', description: name, run_in_background: true },
      ctx, name, new AbortController().signal);
    if (waitForRun) {
      await running;
      expect(runs).toHaveLength(1);
    }
    const complete = async (response: string) => {
      await running;
      expect(runs).toHaveLength(1);
      expect(runs[0]!.o.signal.aborted).toBe(false);
      runs[0]!.finish(response);
      await jobs['table'].all.find(j => j.toolUseId === name)!.loopP;
    };
    return { runs, complete };
  };
  return { ...h, jobs, child, client, subscribe, states };
}

it.each(['来源', '目标'])('受管负责人作为%s时实时交接在占位前拒绝，不写记录、配置或信箱', async side => {
  const h = makeHarness();
  h.startSession(SID).finish();
  const { store, handoffs, mailbox } = h.host.dual.local;
  if (side === '目标') {
    const saved = handoffs.prepare(handoffs.begin(SID, 'retry'), '原说明', { ...PREF.target, engine: 'claude' }, 'turn');
    store.markManagedSession(saved!.targetS!);
  } else store.markManagedSession(SID);
  const before = handoffs.unfinished();
  const begin = vi.spyOn(handoffs, 'begin');
  const write = vi.spyOn(h.sessionStore, 'setConfig');
  const accept = vi.spyOn(mailbox, 'accept');
  const admit = vi.spyOn(h.manager.coordinator, 'admit');
  const command = h.manager.coordinator.run({ type: 'handoff', sessionId: SID, choice: PREF }, { by: 'user' }, { background: true });
  expect(h.manager.handoffs.active.has(SID)).toBe(false);
  await expect(command).resolves.toMatchObject({ ok: false, code: 409 });
  await expect(h.manager.handoffs.handoffSession(SID, PREF)).resolves.toMatchObject({ ok: false, code: 409 });
  expect(admit).not.toHaveBeenCalled();
  expect(begin).not.toHaveBeenCalled();
  expect(handoffs.unfinished()).toEqual(before);
  expect(write).not.toHaveBeenCalled();
  expect(accept).not.toHaveBeenCalled();
});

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
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(target);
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
    h.subscribe();
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
    expect(h.states().at(-1)).toEqual({ state: 'wrapping', remaining: 0, total: 0 });
    expect(r).toMatchObject({ draining: true, drainReason: 'handoff', status: 'running' });
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toBeNull();
    r.finish();
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    // 整理已经开始，重复点击复用结果，不再提示可取消或重发整理指令。
    expect(await h.manager.startHandoff(SID, PREF)).toEqual({ ok: true });
    expect(h.manager.cancelHandoff(SID)).toBe(false);
    expect(h.started).toHaveLength(1);
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(SAME_ACCOUNT.target);
    expect(r.draining).toBe(false);
  });

  it('账号不可用 / 模型在账号不可用返回 400 或账号 code，且不改任何状态（含 waiting 记录）', async () => {
    const h = makeHarness();
    h.startSession(SID).finish();
    h.stops.set(SID, h.waitingStop());
    const badModel: HandoffPref = { ...PREF, target: { account: 'acc-c', model: 'glm-4.6' } };
    const r1 = await h.manager.handoffSession(SID, badModel);
    expect(r1).toMatchObject({ ok: false, code: 400 });
    expect((r1 as { error: string }).error).toContain('该账号不支持模型');
    const r2 = await h.manager.handoffSession(SID, { ...PREF, organize: { account: 'nope', model: 'opus' } });
    expect(r2).toMatchObject({ ok: false, code: 404 });
    expect(h.stops.get(SID)?.state).toBe('waiting');
    expect(h.accounts.boundAccount(SID)).toBe('default');
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toBeNull();
    expect(h.started).toEqual([]);
  });

  it('成功：waiting 记录先取消、原会话切到整理账号与模型、注入交接指令、记待交接与设置记忆', async () => {
    const h = makeHarness();
    const r = h.startSession(SID, '第一条');
    r.finish();
    h.stops.set(SID, h.waitingStop());
    const changes: string[] = [];
    h.stops.onChange((id, stop) => { if (id === SID && stop) changes.push(stop.state); });
    const res = await h.manager.handoffSession(SID, PREF);
    expect(res).toEqual({ ok: true });
    expect(changes).toContain('stopped');
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(h.configs.get(SID)).toMatchObject({ model: 'opus', effort: 'high' });
    // 原请求不会被自动重试：记录已清除，且没有「自动重试」文案的消息
    expect(h.stops.get(SID)).toBeNull();
    const next = h.host.last(SID);
    expect(next.accountId).toBe('acc-b');
    const texts = next.sends.map(s => s.text);
    expect(texts.some((t) => t.startsWith(HANDOFF_INSTRUCTION) && t.includes('当前纪要：无'))).toBe(true);
    expect(texts.some((t) => t.includes('自动重试'))).toBe(false);
    // 设置记忆用交接前的账号作 key
    expect(h.started).toEqual([{ from: 'default', pref: PREF }]);
    // 待交接记录可消费一次
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(PREF.target);
  });

  it('停止重试时整理账号失效，换号失败结束交接并放行来源', async () => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    h.subscribe();
    h.stops.set(SID, h.waitingStop());
    h.stops.onChange((id, stop) => {
      if (id === SID && stop?.state === 'stopped') h.accounts.valid.delete('acc-b');
    });
    const result = await h.manager.handoffSession(SID, PREF);
    expect(result.ok).toBe(false);
    expect(h.manager.handoffs.active.has(SID)).toBe(false);
    expect(h.jobs.wrapping).toBe(false);
    expect(h.states().at(-1)?.state).toBe('failed');
    expect(h.mailbox.holdReasons(SID)).not.toContain('handoff');
    expect(h.started).toEqual([]);
  });

  it('同账号只改模型，不换绑定', async () => {
    const h = makeHarness();
    h.startSession(SID).finish();
    const same: HandoffPref = { organize: { account: 'default', model: 'opus', effort: 'high' }, target: { account: 'default', model: 'sonnet' } };
    expect(await h.manager.handoffSession(SID, same)).toEqual({ ok: true });
    expect(h.accounts.boundAccount(SID)).toBe('default');
    expect(h.configs.get(SID)).toMatchObject({ model: 'opus', effort: 'high' });
  });

  it('整理超过 30 分钟仍保留目标', async () => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    h.subscribe();
    vi.useFakeTimers();
    expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(h.states().at(-1)).toEqual({ state: 'preparing' });
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(PREF.target);
    vi.useRealTimers();
  });
});

function reserveInput(h: ReturnType<typeof makeHarness>) {
  const { store } = h.host.dual.local;
  const item = { messageId: MSG, content: [{ type: 'text' as const, text: '旧原件' }], mode: 'queue' as const, at: 1 };
  store.enqueue(SID, item);
  expect(store.receipts.reserve(SID, 'attempt', [item])).toBeTruthy();
}

describe('交接安全点与委派等待', () => {
  it.each(['进程替换', '活进程待补报'])('交接遇到%s先等待，转人工未决后不发整理', async kind => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    if (kind === '进程替换') h.manager['replacingRunner'].set(SID, wait);
    else reserveInput(h);
    try {
      expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
      expect(h.started).toHaveLength(0);
      if (kind === '进程替换') reserveInput(h);
      h.stops.set(SID, h.waitingStop({ state: 'stopped', undelivered: MSG }));
      h.manager['replacingRunner'].delete(SID);
      release();
      await vi.waitFor(() => expect(h.manager.handoffs.active.has(SID)).toBe(false));
      expect(h.started).toHaveLength(0);
      expect(h.mailbox.messageState(SID, MSG)).toBe('unknown');
    } finally { h.manager['replacingRunner'].delete(SID); release(); await h.store.idle(); }
  });

  it('空闲会话仅靠进程替换完成唤醒交接，不等额外轮末事件', async () => {
    const h = makeHarness();
    h.startSession(SID).finish();
    await h.mailbox.whenIdle(SID);
    let release!: () => void;
    const replacing = h.manager['replacingRunner'];
    replacing.set(SID, new Promise<void>(resolve => { release = resolve; }));
    try {
      expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
      // 等此前的状态通知结清，替换完成后不再制造其他唤醒。
      await h.store.idle();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(h.started).toEqual([]);
      replacing.delete(SID);
      release();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(h.manager.handoffs.progress(SID)?.state).toBe('preparing');
      await vi.waitFor(() => expect(h.started).toHaveLength(1));
    } finally {
      replacing.delete(SID);
      release();
      h.manager.cancelHandoff(SID);
    }
  });

  it('待接管的交接尚无活跃对象，重复请求只并入不另起整理', async () => {
    const h = makeHarness();
    h.startSession(SID).finish();
    const { coordinator, handoffs } = h.manager;
    const store = h.host.dual.local.handoffs;
    const saved = store.begin(SID, 'pending');
    coordinator.pendingFlows.set(SID, new Set(['handoff']));
    coordinator.syncFlowHolds(SID);
    expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toEqual({ ok: true });
    expect(handoffs.active.has(SID)).toBe(false);
    expect(store.unfinished()).toEqual([saved]);
    expect(h.started).toEqual([]);
  });

  it('取消等待保留取消终态，解除交接后唤醒来源恢复', async () => {
    const h = wrapHarness();
    h.startSession(SID);
    await h.manager.startHandoff(SID, SAME_ACCOUNT);
    const store = h.host.dual.local.handoffs;
    const saved = store.unfinished()[0]!;
    expect(saved.state).toBe('writing');
    const release = vi.spyOn(h.manager.coordinator.recovery, 'releaseRecovery');
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    expect(store.begin(SID, saved.requestId)).toMatchObject({ id: saved.id, state: 'cancelled' });
    expect(release).toHaveBeenCalledWith(SID);
    expect(h.mailbox.holdReasons(SID)).not.toContain('handoff');
  });

  it('整理换号只投影交接，不再叠加外部换号', async () => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    const seen: string[][] = [];
    const emit = h.manager.emitAccountSwitch.bind(h.manager);
    vi.spyOn(h.manager, 'emitAccountSwitch').mockImplementation(event => {
      if (event.state === 'waiting') seen.push(h.manager.coordinator.occupants(SID).map(String));
      emit(event);
    });
    expect(await h.manager.handoffSession(SID, PREF)).toEqual({ ok: true });
    expect(seen).toEqual([['handoff']]);
    expect(h.started).toHaveLength(1);
    await h.store.idle();
  });

  it('同目标重复请求沿用首次受理，不重新验证第二次传入的模型', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const switching = h.manager.switchSessionAccount(SID, 'acc-b');
    await vi.waitFor(() => expect(r.draining).toBe(true));
    const result = h.manager.validateAccountSwitch(SID, 'acc-b', { model: 'missing/model' });
    r.finish();
    expect(await switching).toMatchObject({ ok: true });
    expect(result).toEqual({ ok: true });
    await h.store.idle();
  });
  it.each((['codex', 'agy', 'pi'] as const).flatMap(engine => (['running', 'idle'] as const).map(status => [engine, status] as const)))(
    '%s 主轮 %s 时按真实委派表等待，后台计数不会挡住准入或收尾', async (engine, status) => {
    const h = wrapHarness();
    h.sessionStore.bind(SID, { engine, accountId: 'default', nativeId: SID });
    Object.assign(h.manager, { engineAccount: () => ({ id: 'default', dir }) });
    const config: SessionConfig = { engine, model: 'native/model', effort: 'high' };
    const pref: HandoffPref = { organize: { ...config, account: 'default' }, target: { ...PREF.target, engine: 'claude' } };
    const r = h.startSession(SID, '开始', config);
    expect(r.engine).toBe(engine);
    if (status === 'idle') r.finish();
    const a = await h.child('剩余委派');
    // 快照里还有别的后台工作，交接只等真实委派。
    r.setWaiting({ delegates: 2, awaited: 0, queued: 0 });
    h.subscribe();
    expect(await h.manager.startHandoff(SID, pref)).toEqual({ ok: true, wrapping: 1 });
    expect(h.jobs.wrapping).toBe(true);
    expect(r.sends).toHaveLength(1);
    await a.complete('委派全部结束');
    if (status === 'running') {
      expect(r.draining).toBe(true);
      expect(r.sends).toHaveLength(1);
      expect(h.states().at(-1)).toMatchObject({ state: 'wrapping', remaining: 0 });
      r.finish();
    }
    await vi.waitFor(() => expect(r.sends).toHaveLength(2));
    expect(r.sends[1]!.text).toContain('委派全部结束');
    expect(r.config).toMatchObject(config);
    expect(h.jobs.list().filter(j => j.state === 'running')).toHaveLength(0);
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(pref.target);
    expect(h.started).toEqual([{ from: engine + ':default', pref }]);
    h.manager.forgetSession(SID, { notify: false });
    await h.store.idle();
  });

  it('手动压缩未结束就为交接预留队首，不提前发送整理指令', async () => {
    const h = makeHarness();
    const runner = h.startSession(SID);
    runner.progress.origin = 'manual';
    runner.compress('compact');
    const hold = vi.spyOn(runner, 'holdForHandoff');
    try {
      expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
      expect(hold.mock.calls).toEqual([[]]);
      expect(h.started).toEqual([]);
      expect(h.mailbox.holdReasons(SID)).toContain('handoff');
    } finally {
      h.manager.cancelHandoff(SID);
      runner.compress('done');
      runner.finish();
    }
  });

  it('压缩中接受交接，非委派后台任务和已排队消息不拒绝也不抢先开轮', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const child = await h.child('等待自然结束');
    expect(await h.manager.startHandoff(SID, { ...SAME_ACCOUNT, target: { account: 'missing', model: 'opus' } }))
      .toMatchObject({ ok: false, code: 404 });
    r.compress('compact');
    h.manager['persistentOf'].set(SID, 1);
    await h.manager['sendInternal'](SID, dir, '仍在排队', CFG, { msgId: MSG, mode: 'later' });
    const send = vi.spyOn(r, 'send');
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 1 });
    expect(h.jobs.wrapping).toBe(true);
    await child.complete('自然结束');
    expect(send).not.toHaveBeenCalled();
    expect(r.draining).toBe(false);
    r.compress('done');
    await vi.waitFor(() => expect(r.draining).toBe(true));
    r.finish();
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0]![0]).toContain(HANDOFF_INSTRUCTION);
    expect(h.mailbox.entries(SID)).toMatchObject([{ id: MSG, text: '仍在排队', heldReasons: ['handoff'] }]);
    finishNote(h);
    await vi.waitFor(() => expect(h.manager.handoffs.active.has(SID)).toBe(false));
    await h.mailbox.whenIdle(SID);
    expect(send.mock.calls.slice(1).map(c => c[0])).toEqual(['仍在排队']);
    await h.store.idle();
  });

  it('待回应卡片不会阻止交接，撤销卡片时不强停并行工具', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    r.toPhase('waiting-user', 'question');
    r.setPrompts([{ id: 'ask', kind: 'question', at: 1, toolUseId: 'question', questions: [{ question: '继续吗？', header: '确认',
      options: [{ label: '是', description: '继续' }], multiSelect: false }] }]);
    expect(h.manager.hasPendingPrompt(SID)).toBe(true);
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
    expect(r.promptItems()).toHaveLength(0);
    expect(h.manager.hasPendingPrompt(SID)).toBe(false);
    expect(r).toMatchObject({ status: 'running', draining: true });
    expect(r.calls).not.toContain('interrupt');
    expect(h.started).toHaveLength(0);
    r.finish();
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    await h.store.idle();
  });

  it('已排队的手动压缩不会抢在交接前执行，整理结束后执行一次', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const begin = vi.spyOn(r, 'begin');
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, id: MSG, text: '/compact 保留当前进度' });
    expect(r.pendingManualCompact).toMatchObject({ id: MSG, text: '/compact 保留当前进度' });
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 0 });
    r.finish();
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    expect(begin.mock.calls.map(c => c[1])).toEqual([expect.stringContaining(HANDOFF_INSTRUCTION)]);
    finishNote(h);
    await vi.waitFor(() => expect(h.manager.handoffs.active.has(SID)).toBe(false));
    await vi.waitFor(() => expect(begin.mock.calls.slice(1).map(c => c[1])).toEqual(['/compact 保留当前进度']));
    expect(r.pendingManualCompact).toBeUndefined();
    expect(h.mailbox.entries(SID).some(m => m.id === MSG)).toBe(false);
  });

  it('已有换号先完成，交接随后按选定的整理账号执行，不自动续跑原任务', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const switching = h.manager.switchSessionAccount(SID, 'acc-b');
    await vi.waitFor(() => expect(r.draining).toBe(true));
    const run = vi.spyOn(h.manager.coordinator, 'run');
    expect(await h.manager.startHandoff(SID, PREF)).toEqual({ ok: true, wrapping: 0 });
    expect(h.jobs.wrapping).toBe(true);
    // 排空结束时换号仍占用会话，不能靠那次通知或后续轮询推进交接。
    const wake = vi.spyOn(h.manager['switches']['p'], 'wakeHandoff');
    const done = vi.spyOn(h.manager, 'emitAccountSwitch');
    r.finish();
    expect(await switching).toMatchObject({ ok: true });
    expect(wake).toHaveBeenCalledWith(SID);
    expect(wake.mock.invocationCallOrder[0]).toBeLessThan(done.mock.invocationCallOrder[0]!);
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    expect(run.mock.calls.filter(([cmd]) => cmd.type === 'switch-account')).toEqual([]);
    expect(h.accounts.boundAccount(SID)).toBe(PREF.organize.account);
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(PREF.target);
    expect(h.mailbox.entries(SID).filter(m => m.state === 'held')).toEqual([]);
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
    const inject = vi.spyOn(h.mailbox, 'accept');
    h.accounts.valid.delete('acc-c');
    r.finish();
    await a.complete('临界点返回');
    expect(await current).toMatchObject({ ok: false, error: '账号不存在' });
    expect(h.started).toEqual([]);
    expect(h.jobs.wrapping).toBe(false);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(h.states().filter(s => s?.state === 'failed')).toEqual([{ state: 'failed', error: '账号不存在' }]);
    await h.store.idle();
  });

  it('整理编号不能绑定到其他来源的交接记录', () => {
    const h = wrapHarness();
    const record = h.host.dual.local.handoffs.begin(NEW_SID, 'other');
    const active = { record, cwd: dir, jobs: h.jobs, info: { state: 'preparing' as const } };
    expect(() => h.manager.handoffs.beginWriting(SID, active, MSG)).toThrow('交接已取消');
    expect(active.record).toBe(record);
  });

  it('换号前的旧进程迟到结束不能中断当前整理轮', async () => {
    const h = makeHarness();
    const old = h.startSession(SID);
    old.finish();
    await h.manager.handoffSession(SID, PREF);
    const flow = h.manager.handoffs;
    const active = flow.active.get(SID)!;
    expect(active.writer).not.toBe(old);
    flow.handoffTurnEnded(SID, old);
    expect(flow.active.has(SID)).toBe(true);
    expect(active.writerEnded).not.toBe(true);
    expect(h.host.dual.local.handoffs.unfinished()).toMatchObject([{ state: 'writing' }]);
  });

  it('目标目录不可用且信箱未受理，保留说明并提示投递失败而非确认失败', async () => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    await h.manager.handoffSession(SID, SAME_ACCOUNT);
    const active = h.manager.handoffs.active.get(SID)!;
    active.cwd = path.join(dir, 'missing-workspace');
    const saved = finishNote(h);
    await vi.waitFor(() => expect(h.manager.handoffs.active.has(SID)).toBe(false));
    expect(h.handoffOrigins[saved.targetS!]).toBeUndefined();
    expect(h.host.dual.local.handoffs.unfinished()).toMatchObject([{ state: 'prepared', description: '交接说明', error: expect.any(String) }]);
    expect(active.info).toEqual({ state: 'failed', error: '交接说明投递失败，请重试。' });
  });

  it('交接说明写库及失败标记均失败，重复轮末只失败一次并放行', async () => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    h.subscribe();
    await h.manager.handoffSession(SID, SAME_ACCOUNT);
    const deliver = vi.spyOn(h.manager.entries, 'session');
    const db = h.host.dual.local.handoffs['db'];
    db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON handoffs BEGIN SELECT RAISE(ABORT,'disk'); END");
    try {
      finishNote(h);
      h.manager.handoffs.handoffTurnEnded(SID, h.host.last(SID));
      expect(h.states().filter(s => s?.state === 'failed')).toEqual([{ state: 'failed', error: expect.stringContaining('保存') }]);
      expect(h.manager.coordinator.occupants(SID)).not.toContain('handoff');
      expect(h.host.dual.local.mailbox.holdReasons(SID)).not.toContain('handoff');
      expect(deliver).not.toHaveBeenCalled();
    } finally { db.exec('DROP TRIGGER refuse'); }
  });

  it('整理双写失败后立即重试接管残留记录，进行中再发起不抢占', async () => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    h.subscribe();
    const store = h.host.dual.local.handoffs;
    const db = store['db'];
    await h.manager.handoffSession(SID, SAME_ACCOUNT);
    const old = store.unfinished()[0]!;
    db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON handoffs BEGIN SELECT RAISE(ABORT,'disk'); END");
    try {
      finishNote(h);
      expect(store.unfinished()).toEqual([old]);
      expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toMatchObject({ ok: false, error: expect.stringContaining('交接') });
      expect(h.states().at(-1)?.error).not.toMatch(/disk|UNIQUE|handoffs/);
    } finally { db.exec('DROP TRIGGER refuse'); }
    expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toMatchObject({ ok: true });
    const current = store.unfinished()[0]!;
    expect(current.id).not.toBe(old.id);
    expect(current.state).toBe('writing');
    expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toMatchObject({ ok: true });
    expect(store.unfinished()).toEqual([current]);
    expect(h.started).toHaveLength(2);
    finishNote(h);
    await vi.waitFor(() => expect(h.states().at(-1)?.state).toBe('done'));
  });

  it.each(['重试', '重启'])('目标已受理后抛错，%s只补确认并释放来源', async mode => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    h.subscribe();
    const deliver = h.manager.entries.session.bind(h.manager);
    const delivery = vi.spyOn(h.manager.entries, 'session').mockImplementationOnce(async input => {
      await deliver(input);
      throw new Error('受理后异常');
    });
    await h.manager.handoffSession(SID, SAME_ACCOUNT);
    const saved = finishNote(h);
    await vi.waitFor(() => expect(h.manager.handoffs.active.has(SID)).toBe(false));
    expect(h.host.dual.local.mailbox.messageState(saved.targetS!, saved.messageId!)).not.toBe('absent');
    if (mode === '重启') h.manager.handoffs.recoverSaved();
    else expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.states().at(-1)).toMatchObject({ state: 'done', newSessionId: saved.targetS }));
    expect(h.manager.coordinator.occupants(SID)).not.toContain('handoff');
    expect(h.host.dual.local.handoffs.unfinished()).toEqual([]);
    expect(delivery).toHaveBeenCalledOnce();
    expect(h.started).toHaveLength(1);
  });

  it.each(['重试', '恢复', '未受理'])('旧版退回 prepared 且带失败标记：%s 按目标信箱裁定', async mode => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    h.subscribe();
    const store = h.host.dual.local.handoffs;
    const send = h.manager.entries.session.bind(h.manager.entries);
    const delivery = vi.spyOn(h.manager.entries, 'session').mockImplementationOnce(async input => {
      if (mode !== '未受理') await send(input);
      throw new Error('投递异常');
    });
    await h.manager.handoffSession(SID, SAME_ACCOUNT);
    const saved = finishNote(h);
    await vi.waitFor(() => expect(h.manager.handoffs.active.has(SID)).toBe(false));
    if (mode !== '未受理') store.advance(saved, 'failed'); // 旧版在受理后仍退回 prepared
    expect(store.unfinished()[0]).toMatchObject({ state: 'prepared', error: expect.any(String) });
    if (mode !== '重试') h.manager.handoffs.recoverSaved();
    if (mode === '未受理') {
      expect(delivery).toHaveBeenCalledOnce();
      expect(store.unfinished()[0]?.state).toBe('prepared');
    }
    if (mode !== '恢复') expect(await h.manager.handoffSession(SID, SAME_ACCOUNT)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(h.states().at(-1)).toMatchObject({ state: 'done', newSessionId: saved.targetS }));
    expect(store.begin(SID, saved.requestId).state).toBe('done');
    expect(delivery).toHaveBeenCalledTimes(mode === '未受理' ? 2 : 1);
    expect(h.started).toHaveLength(1);
  });

  it('整理轮拒绝新建，已有会话照发；目标失败后改选复用说明与两个编号', async () => {
    const h = makeHarness();
    h.startSession(SID).finish();
    const decisions = h.manager['decisionStore']!;
    decisions.append(SID, '已有决定');
    const sender = vi.fn(async () => ({ ok: true as const, sessionId: NEW_SID, msgId: MSG }));
    h.manager.setSessionSender(sender);
    await h.manager.handoffSession(SID, { ...SAME_ACCOUNT, target: PREF.organize });
    expect(await h.manager.sendSessionMessage(SID, { message: '说明' })).toEqual({ ok: false, error: '交接说明由程序发送，请直接作为最后一条回复输出' });
    expect(await h.manager.sendSessionMessage(SID, { message: '说明', machine: 'peer' })).toMatchObject({ ok: false });
    expect(h.host.runners.find(r => r.sessionId === SID)!.sends.at(-1)!.text).toContain('纪要会完整复制');
    expect(h.host.runners.find(r => r.sessionId === SID)!.sends.at(-1)!.text).not.toContain('已有决定');
    decisions.append(SID, '补记');
    expect(await h.manager.sendSessionMessage(SID, { message: '普通', session_id: NEW_SID })).toMatchObject({ ok: true });
    expect(sender).toHaveBeenCalledOnce();
    const delivery = vi.spyOn(h.manager.entries, 'session').mockRejectedValueOnce(new Error('账号失效'));
    const saved = finishNote(h);
    await vi.waitFor(() => expect(h.manager.handoffs.active.has(SID)).toBe(false));
    expect(h.host.dual.local.handoffs.unfinished()[0]).toMatchObject({ state: 'prepared', description: '交接说明', error: expect.any(String) });
    expect(await h.manager.handoffSession(SID, PREF)).toMatchObject({ ok: true });
    expect(h.started).toHaveLength(1);
    expect(delivery.mock.calls.map(([p]) => p.handoff?.account)).toEqual(['acc-b', 'acc-c']);
    expect(delivery.mock.calls.map(([p]) => [p.toId, p.msgId])).toEqual(Array(2).fill([saved.targetS, saved.messageId]));
    expect(h.handoffOrigins[saved.targetS!]).toBe(SID);
    expect(decisions.list(saved.targetS!).map(item => item.text)).toEqual(['已有决定', '补记']);
    expect(h.accounts.boundAccount(saved.targetS!)).toBe(PREF.target.account);
    expect(h.host.dual.local.handoffs.unfinished()).toEqual([]);
  });

  it.each(['结果落盘失败', '目标被清理', '完成写库失败'])('确认窗口%s：不提前发完成，只失败一次，剩余记录只补确认', async mode => {
    const h = wrapHarness();
    h.startSession(SID).finish();
    h.subscribe();
    await h.manager.handoffSession(SID, SAME_ACCOUNT);
    const delivery = vi.spyOn(h.manager.entries, 'session');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const flush = vi.spyOn(h.jobs, 'flushPersist').mockImplementationOnce(async () => {
      await gate;
      if (mode === '结果落盘失败') throw new Error('disk');
    });
    const saved = finishNote(h);
    await vi.waitFor(() => expect(flush).toHaveBeenCalled());
    const store = h.host.dual.local.handoffs;
    const active = h.manager.handoffs.active.get(SID)!;
    h.manager.handoffs.endHandoff(SID, active, { state: 'done', newSessionId: saved.targetS! });
    const before = h.states().at(-1)?.state;
    if (mode === '目标被清理') store.purge(saved.targetS!);
    if (mode === '完成写库失败') store['db'].exec("CREATE TRIGGER refuse BEFORE UPDATE ON handoffs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'disk'); END");
    release();
    await h.manager.handoffs.active.get(SID)?.finishing;
    expect(before).toBe('preparing');
    expect(h.states().filter(s => ['failed', 'done'].includes(s?.state)).map(s => s.state)).toEqual(['failed']);
    expect(h.manager.coordinator.occupants(SID)).not.toContain('handoff');
    if (mode === '完成写库失败') store['db'].exec('DROP TRIGGER refuse');
    if (mode !== '目标被清理') {
      expect(store.unfinished()[0]?.state).toBe('delivered');
      h.manager.handoffs.recoverSaved();
      await vi.waitFor(() => expect(h.states().at(-1)).toMatchObject({ state: 'done', newSessionId: saved.targetS }));
    }
    expect(store.unfinished()).toEqual([]);
    expect(delivery).toHaveBeenCalledOnce();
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
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toBeNull();
    const reconnect: Json[] = [];
    h.manager.handle({ send: msg => reconnect.push(msg) }, { t: 'subscribe', sessionId: SID });
    expect(reconnect.find(m => m.t === 'handoff')?.info).toEqual({ state: 'wrapping', total: 2, remaining: 0 });
    r.finish();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const instruction = send.mock.calls[0]![0];
    expect(instruction).toContain(HANDOFF_INSTRUCTION);
    expect(instruction.match(/验证二通过/g)).toHaveLength(1);
    expect(instruction.match(/一尚需验证/g)).toHaveLength(1);
    expect(instruction).toContain('result_id:');
    expect(h.states().at(-1)).toEqual({ state: 'preparing' });
    expect(h.manager.cancelHandoff(SID)).toBe(false);
    expect(h.jobs.pendingNotifications()).toHaveLength(2);
    const handoff = h.manager.handoffs.active.get(SID)?.pending!;
    expect(handoff).toEqual(PREF.target);
    const child = finishNote(h).targetS!;
    await vi.waitFor(() => expect(h.states().at(-1)).toEqual({ state: 'done', newSessionId: child }));
    expect(h.handoffOrigins[child]).toBe(SID);
    expect(vi.mocked(h.sessionStore.setOrigin).mock.calls.filter(([kind, id]) => kind === 'handoff' && id === child)).toHaveLength(1);
    expect(h.accounts.boundAccount(child)).toBe('acc-c');
    expect(h.configs.get(child)).toMatchObject({ model: 'haiku', effort: 'low' });
    expect(h.jobs.pendingNotifications()).toHaveLength(0);
    expect(h.jobs.wrapping).toBe(false);
    expect(inject).not.toHaveBeenCalled();
    h.subscribe();
    expect(h.states().at(-1)).toBeNull();
    await h.store.idle();
  });

  it('主轮已结束、只剩委派时直接等委派，随后按原路径换号整理，整理未发送则补投', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const a = await h.child('收尾');
    r.finish();
    expect(r.status).toBe('idle');
    h.subscribe();
    const result = h.manager.handoffSession(SID, PREF);
    await a.complete('补投的结果');
    expect(await result).toEqual({ ok: true });
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(h.started).toEqual([{ from: 'default', pref: PREF }]);
    const writer = h.host.last(SID);
    expect(writer).not.toBe(r);
    const inject = vi.spyOn(h.mailbox, 'accept');
    writer.finish();
    expect(h.states().at(-1)).toMatchObject({ state: 'failed', error: expect.stringContaining('说明为空') });
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toBeNull();
    await vi.waitFor(() => expect(h.jobs.pendingNotifications()).toHaveLength(0));
    expect(inject).toHaveBeenCalledTimes(1);
    expect(h.jobs.wrapping).toBe(false);
    await h.mailbox.whenIdle(SID);
    expect(writer.sends.at(-1)?.text).toContain('result_id: res_');
    writer.finish();
    expect(writer.status).toBe('idle');
    expect(await h.manager.startHandoff(SID, PREF)).toMatchObject({ ok: true });
    await h.store.idle();
  });

  it('交接期间快照优先显示交接并保留其他暂扣，订阅、广播和立即发送回包一致，仍可撤回', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const a = await h.child('待收尾');
    const { store } = h.host.dual.local;
    store.enqueue(SID, { messageId: MSG, at: Date.now(), mode: 'queue', content: [{ type: 'text', text: '压缩原文' }], state: 'held', heldReason: 'compact' });
    const flow = h.manager.handoffSession(SID, SAME_ACCOUNT);
    expect(h.jobs.wrapping).toBe(true);
    // 用户继续发送时解除旧文件的 restart，compact 仍须保留，交接优先显示。
    store.enqueue(SID, { messageId: 'restart', content: [{ type: 'text', text: '重启暂存' }], mode: 'queue', at: 1, state: 'held', heldReason: 'restart' });
    store.enqueue(SID, { messageId: 'pending', content: [{ type: 'text', text: '普通排队' }], mode: 'steer', at: 2, state: 'pending' });
    const messages: Json[] = [];
    const client = { send: (msg: Json) => messages.push(msg) };
    const subscribe = () => h.manager.handle(client, { t: 'subscribe', sessionId: SID });
    const snapshot = () => messages.filter(m => m.t === 'queue').at(-1)?.items.map((q: Json) => [q.id, q.held]);
    subscribe();
    messages.length = 0;
    h.manager.handle(client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: '交接暂存', id: NEW_SID });
    const expected = [MSG, 'restart', 'pending', NEW_SID].map(id => [id, 'handoff']);
    expect(h.mailbox.entries(SID).map(q => q.heldReasons)).toEqual([
      ['compact', 'handoff'], ['handoff'], ['handoff'], ['compact', 'handoff'],
    ]);
    expect(snapshot()).toEqual(expected);
    expect(store.pending(SID, true).find(q => q.messageId === NEW_SID)).toMatchObject({
      state: 'held', heldReason: 'restart', meta: { holdReasons: ['compact', 'handoff'] },
    });
    messages.length = 0;
    subscribe();
    expect(snapshot()).toEqual(expected);
    const sendNow = vi.spyOn(r, 'sendNow');
    messages.length = 0;
    await h.manager['queueSendNow'](client, SID, NEW_SID);
    expect(snapshot()).toEqual(expected);
    expect(sendNow).not.toHaveBeenCalled();
    h.manager.handle(client, { t: 'queue.cancel', sessionId: SID, id: NEW_SID });
    await vi.waitFor(() => expect(messages.at(-1)?.t).toBe('queue.cancelled'));
    expect(snapshot()).toEqual(expected.slice(0, -1));
    expect(messages.at(-1)).toMatchObject({ t: 'queue.cancelled', id: NEW_SID, ok: true, text: '交接暂存' });
    expect(h.mailbox.entries(SID).some(q => q.id === NEW_SID)).toBe(false);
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
    const inject = vi.spyOn(h.mailbox, 'accept');
    const send = vi.spyOn(r, 'send');
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 2 });
    await a.complete('任务返回');
    expect(inject).not.toHaveBeenCalled();
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: '保留的用户消息', id: MSG });
    expect(h.mailbox.entries(SID)).toContainEqual(expect.objectContaining({ id: MSG, state: 'held' }));
    expect(send).not.toHaveBeenCalled();
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    expect(h.manager.cancelHandoff(SID)).toBe(false);
    expect(h.states().at(-1)).toEqual({ state: 'cancelled' });
    expect(h.mailbox.entries(SID)).toMatchObject([{ id: MSG, heldReasons: [] }]);
    r.finish();
    await h.mailbox.whenIdle(SID);
    expect(send.mock.calls.map(c => c[0])).toEqual(['保留的用户消息']);
    expect(h.mailbox.entries(SID)).toMatchObject([{ text: expect.stringContaining('result_id: res_') }]);
    r.finish();
    await h.mailbox.whenIdle(SID);
    expect(h.mailbox.entries(SID)).toEqual([]);
    expect(send.mock.calls[1]?.[0]).toContain('result_id: res_');
    expect(inject.mock.calls.filter(([item]) => item.source === 'system')).toHaveLength(1);
    expect(h.jobs.wrapping).toBe(false);
    tool.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'long', status: 'completed' });
    await b.complete('原轮正常完成');
    expect(tool.signal.aborted).toBe(false);
    await vi.waitFor(() => expect(inject.mock.calls.filter(([item]) => item.source === 'system')).toHaveLength(2));
    expect(h.started).toEqual([]);
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toBeNull();
    await h.store.idle();
  });

  it.each(['主轮', '子代理'])('等%s超过两分钟不退出，最后到达的安全点只触发一次整理', async wait => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    const a = await h.child('长任务');
    h.subscribe();
    const send = vi.spyOn(r, 'send');
    const kill = vi.spyOn(r, 'kill');
    vi.useFakeTimers();
    expect(await h.manager.startHandoff(SID, SAME_ACCOUNT)).toEqual({ ok: true, wrapping: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(r.draining).toBe(true);
    if (wait === '主轮') await a.complete('委派验证成功');
    else r.finish();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.states().at(-1)).toEqual({ state: 'wrapping', total: 1, remaining: wait === '主轮' ? 0 : 1 });
    expect(h.jobs.wrapping).toBe(true);
    expect(send).not.toHaveBeenCalled();
    if (wait === '主轮') {
      expect(r.calls).not.toContain('interrupt');
      expect(kill).not.toHaveBeenCalled();
      r.finish();
    } else {
      expect(a.runs[0]!.o.signal.aborted).toBe(false);
      await a.complete('委派验证成功');
    }
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toContain('委派验证成功');
    expect(h.states().at(-1)).toEqual({ state: 'preparing' });
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(SAME_ACCOUNT.target);
    expect(h.started).toHaveLength(1);
    await h.store.idle();
  });

  it('22 个委派含排队任务，21 个结束仍等待，最后一个结束后汇总且只整理一次', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    r.finish();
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
    h.startSession(SID).finish();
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

describe('entries.session：新会话按交接设置绑号设模型', () => {
  it.each(['agy', 'codex', 'pi', 'claude'] as const)('新会话绑定目标引擎 %s 与账号', async engine => {
    const h = makeHarness({ sessionDefaults: { model: 'opus', effort: 'max' } });
    if (engine === 'claude') h.sessionStore.bind(SID, { engine: 'agy', accountId: 'native' });
    Object.assign(h.manager, { engineAccount: (e: string, id: string) => e === engine && id === 'native' ? { id, dir } : null });
    const send = vi.spyOn(h.manager as any, 'sendInternal').mockImplementation(() => {});
    const handoff: HandoffPref['target'] = engine === 'claude' ? { ...PREF.target, engine }
      : { engine, account: 'native', model: 'native/model', effort: engine === 'agy' ? 'max' : engine === 'pi' ? 'high' : undefined };
    await h.manager.entries.session({ toId: NEW_SID, text: '交接', msgId: MSG, mode: 'next', createCwd: dir, handoff, handoffFrom: SID });
    expect(h.manager.engineIdOf(NEW_SID)).toBe(engine);
    if (engine === 'claude') expect(h.accounts.boundAccount(NEW_SID)).toBe('acc-c');
    else {
      expect(h.sessionStore.binding(NEW_SID).accountId).toBe('native');
      expect(send.mock.calls[0]?.[3]).toEqual({
        engine,
        model: 'native/model',
        effort: engine === 'codex' ? 'default' : engine === 'pi' ? 'high' : 'medium',
      });
    }
  });

  it('校验通过：首条消息发出前绑定账号并设好 model / effort', async () => {
    const h = makeHarness();
    const out = await h.manager.entries.session({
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
    await h.manager.coordinator.recovery.startRecovery();
    await h.mailbox.whenIdle(NEW_SID);
    const r = h.host.last(NEW_SID);
    expect(r.accountId).toBe('acc-c');
  });

  it('目标账号在投递前失效：不绑定默认账号，也不发送', async () => {
    const h = makeHarness();
    h.accounts.valid.delete(PREF.target.account);
    const send = vi.spyOn(h.manager as any, 'sendInternal');
    await expect(h.manager.entries.session({
      toId: NEW_SID, text: '交接说明', msgId: MSG, mode: 'next', createCwd: dir,
      handoff: PREF.target, handoffFrom: SID,
    })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(h.accounts.boundAccount(NEW_SID)).toBeNull();
  });

  it('校验不过：退回服务端默认配置，不绑号，并 warn', async () => {
    const h = makeHarness({ sessionDefaults: { model: 'haiku', effort: 'medium' } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await h.manager.entries.session({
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
    await h.manager.entries.session({ toId: NEW_SID, text, msgId: MSG, mode: 'next', source: 'peer', createCwd: dir, handoff: { account: 'acc-c', model: 'opus' }, handoffFrom: SID, sendFrom: SID });
    expect(h.handoffOrigins).toEqual({ [NEW_SID]: SID });
    expect(h.sendOrigins).toEqual({});
    // 普通新建（无 handoff）不写
    await h.manager.entries.session({ toId: NEW2, text: 'y', msgId: '66666666-6666-4666-8666-666666666666', mode: 'next', source: 'peer', createCwd: dir, handoffFrom: SID });
    expect(h.handoffOrigins[NEW2]).toBeUndefined();
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith(NEW_SID, dir, '任务正文');
  });

  it('没有 handoff 时按原逻辑用默认配置', async () => {
    const h = makeHarness();
    await h.manager.entries.session({ toId: NEW_SID, text: 'x', msgId: MSG, mode: 'next', source: 'peer', createCwd: dir });
    expect(h.accounts.boundAccount(NEW_SID)).toBe('default');
    expect(h.configs.get(NEW_SID)).toMatchObject({ model: 'sonnet', effort: 'medium' });
  });

  it('交接指令列出纪要供整理，已复制的纪要不重抄，委派结果附在后面', () => {
    const instruction = buildHandoffInstruction([{ text: '使用 npm', at: 1 }], '委派结果：已验证');
    expect(instruction).toContain('不会自动带给新会话');
    expect(instruction).toContain('当前纪要：\n- 使用 npm');
    expect(instruction).not.toContain('record_decision(all=');
    expect(instruction).toContain('委派结果：已验证');
    expect(buildHandoffInstruction([])).toContain('当前纪要：无');

    const copied = buildHandoffInstruction([{ text: '必须用 npm', at: 1 }], undefined, { notesCopied: true });
    expect(copied).toContain('纪要会完整复制给新会话，说明里不要重抄');
    expect(copied).not.toContain('必须用 npm');
    expect(copied).not.toContain('当前纪要');
  });

  it('冷会话从原生绑定找项目目录；没有任何记录时用数据目录', () => {
    const { manager, host } = makeHarness();
    Object.assign(manager, { dual: { local: host.dual.local, record: (id: string) => id === SID ? { cwd: dir } : undefined } });
    const store = manager['decisionStore']!;
    expect(store.notes.prepare(SID).dir).toBe(path.join(dir, '.cosyee', 'notes', SID));
    expect(store.notes.prepare(NEW_SID).dir).toBe(path.join(dir, 'notes', NEW_SID));
  });

  it('项目纪要跟随分支，冷读不依赖进程；恢复不删，永久删除清目录和旧文件', async () => {
    const h = makeHarness();
    const manager = h.manager;
    const store = manager['decisionStore']!;
    manager['cwdOf'].set(SID, dir);
    await publishedFixture(dir, SID, '原文', '详情', { cwdOf: () => dir });
    const source = path.join(dir, '.cosyee', 'notes', SID);
    Object.assign(manager['transcriptWrites'], { fork: async () => ({ sessionId: NEW_SID }) });
    await manager.fork(SID, dir);
    const branch = path.join(dir, '.cosyee', 'notes', NEW_SID);
    expect(fs.readFileSync(path.join(branch, '1.md'), 'utf8')).toBe('详情');
    store.append(NEW_SID, '后续');
    expect(store.list(SID).map(d => d.text)).toEqual(['原文 #1', '已整理至此']);
    manager['cwdOf'].clear();
    expect(manager.noteDetail(NEW_SID, '1')).toBe('详情');
    const trash = new Trash(h.store, manager['dots'], new Pins(h.store), Date.now, h.stops, ids => manager.preparePurge(ids));
    trash.softDelete(NEW_SID, dir, '分支');
    trash.restore(NEW_SID);
    expect(store.list(NEW_SID).map(d => d.text)).toEqual(['原文 #1', '已整理至此', '后续']);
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

  it('连续交接 A→B→C 时保留全部纪要和详情，各自独立', async () => {
    const h = makeHarness();
    const decisions = (h.manager as any).decisionStore as DecisionStore;
    const third = '88888888-8888-4888-8888-888888888888';
    const handoff = { account: 'acc-c', model: 'opus' };
    await publishedFixture(dir, SID, 'A 的决定', '详情');
    await h.manager.entries.session({
      toId: NEW_SID, text: '交接给 B', msgId: MSG, mode: 'next', source: 'peer', createCwd: dir, handoff, handoffFrom: SID,
    });
    const published = ['A 的决定 #1', '已整理至此'];
    expect(decisions.list(NEW_SID).map(d => d.text)).toEqual(published);
    decisions.append(NEW_SID, 'B 的决定');
    await h.manager.entries.session({
      toId: third, text: '交接给 C', msgId: '99999999-9999-4999-8999-999999999999', mode: 'next',
      source: 'peer', createCwd: dir, handoff, handoffFrom: NEW_SID,
    });
    expect(decisions.list(SID).map(d => d.text)).toEqual(published);
    expect(decisions.list(NEW_SID).map(d => d.text)).toEqual([...published, 'B 的决定']);
    expect(decisions.list(third).map(d => d.text)).toEqual([...published, 'B 的决定']);
    expect(h.manager.noteDetail(third, '1')).toBe('详情');
  });

  it('本机交接目标已有纪要时不覆盖，首轮退回旧提示并补原文', async () => {
    const h = makeHarness();
    const store = h.manager['decisionStore']!;
    store.append(SID, '原会话约束');
    store.append(NEW_SID, '已有内容');
    await h.manager.entries.session({ toId: NEW_SID, text: '说明', msgId: MSG, mode: 'next',
      createCwd: dir, handoff: { account: 'acc-c', model: 'opus' }, handoffFrom: SID });
    expect(store.list(NEW_SID).map(d => d.text)).toEqual(['已有内容']);
    const notes = h.manager['promptStore']!.read(NEW_SID).notes;
    expect(notes).toContain(HANDOFF_DECISIONS_NOTE);
    expect(notes.join('\n')).toContain('原会话约束');
  });

  it('跨机交接只导入独立正文，外来详情或非法包退回旧提示且不写文件', async () => {
    const h = makeHarness();
    const store = h.manager['decisionStore']!;
    store.append(SID, '独立正文');
    const notesBundle = store.notes.exportBundle(SID);
    const delivery = { toId: NEW_SID, text: '交接', msgId: MSG, mode: 'next' as const, createCwd: dir, notesBundle };
    await h.manager.entries.session(delivery);
    expect(store.notes.exportBundle(NEW_SID)).toEqual(notesBundle);
    expect(h.manager['promptStore']!.read(NEW_SID).notes).toContain(HANDOFF_NOTES_COPIED_NOTE);
    const source = '66666666-6666-4666-8666-666666666666';
    const foreign = '99999999-9999-4999-8999-999999999999';
    await publishedFixture(dir, source, '原文', '详情');
    await h.manager.entries.session({ ...delivery, toId: foreign, msgId: foreign, notesBundle: store.notes.exportBundle(source) });
    expect(store.notes.exportBundle(foreign)).toEqual([]);
    expect(h.manager['promptStore']!.read(foreign).notes).toContain(HANDOFF_DECISIONS_NOTE);
    const bad = '88888888-8888-4888-8888-888888888888';
    await h.manager.entries.session({ ...delivery, toId: bad, msgId: bad, notesBundle: [...notesBundle, { path: '../x', data: '' }] });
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

    await h.manager.entries.session({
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

    await h.manager.coordinator.recovery.startRecovery();
    await h.mailbox.whenIdle(NEW_SID);
    expect(h.host.last(NEW_SID).sends.map(s => s.text)).toEqual(['交接说明']);
    const promptStore = (h.manager as any).promptStore as { read(sid: string): { notes: string[] } };
    const notes = promptStore.read(NEW_SID).notes;
    expect(notes).toContain(HANDOFF_NOTES_COPIED_NOTE);
    expect(notes).not.toContain(HANDOFF_DECISIONS_NOTE);
    expect(notes.join('\n')).not.toContain('必须用 npm，不用 pnpm。');
    expect(notes.join('\n')).not.toContain('统一叫纪要。');

    // 普通 session_send 新建会话不复制纪要
    const NEW2 = '88888888-8888-4888-8888-888888888888';
    await h.manager.entries.session({
      toId: NEW2,
      text: '普通消息',
      msgId: '99999999-9999-4999-8999-999999999999',
      mode: 'next',
      source: 'peer',
      createCwd: dir,
      sendFrom: SID,
    });
    expect(h.sendOrigins[NEW2]).toBe(SID);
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
    h.startSession(SID).finish();
    h.stops.set(SID, h.waitingStop({ onReset: 'handoff' }));
    h.manager.coordinator.retry.cancel(SID);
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
    await h.manager.coordinator.retry.poll();
    expect(h.jobs.wrapping).toBe(true);
    expect(h.states().at(-1)).toMatchObject({ state: 'wrapping', remaining: 1 });
    r.finish();
    await a.complete('到点交接结果');
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0]![0]).toContain('到点交接结果');
    expect(h.started).toEqual([]);
    await h.store.idle();
  });

  it('取消等待中的到点交接，下一轮轮询不会再次冻结委派', async () => {
    const h = wrapHarness();
    const r = h.startSession(SID);
    r.finish();
    const a = await h.child('等待中的委派');
    h.stops.set(SID, h.waitingStop({ retryAt: Date.now() - 1, onReset: 'handoff' }));
    await h.manager.coordinator.retry.poll();
    expect(h.manager.cancelHandoff(SID)).toBe(true);
    await h.manager.coordinator.retry.poll();
    expect(h.jobs.wrapping).toBe(false);
    expect(h.stops.get(SID)?.onReset).toBeUndefined();
    await a.complete('继续原任务');
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toBeNull();
  });

  it('到点且 onReset=handoff：不重试原请求，改按「整理记忆 + 新会话记忆」交接', async () => {
    let now = 1_000_000;
    const h = makeHarness({
      now: () => now,
      prefs: { default: { organize: { account: 'acc-b', model: 'opus', effort: 'high' }, target: { account: 'acc-c', model: 'haiku' } } },
    });
    h.startSession(SID, '第一条').finish();
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'handoff' }));
    await h.manager.coordinator.retry.poll();
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(h.configs.get(SID)).toMatchObject({ model: 'opus', effort: 'high' });
    // 新会话用 = 记忆里的 target（有效时）
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual({ account: 'acc-c', model: 'haiku' });
    expect(h.stops.get(SID)).toBeNull();
    // 到点自动交接不覆盖用户保存的交接记忆
    expect(h.started).toEqual([]);
    const texts = h.host.last(SID).sends.map(s => s.text);
    expect(texts.some((t) => t.startsWith(HANDOFF_INSTRUCTION))).toBe(true);
    expect(texts.some((t) => t.includes('自动重试'))).toBe(false);
  });

  it('到点自动交接沿用跨引擎目标', async () => {
    const target = { engine: 'agy' as const, account: 'native', model: 'native/model' };
    const h = makeHarness({ prefs: { default: { ...PREF, target } } });
    Object.assign(h.manager, { engineAccount: (engine: string) => engine === 'agy' ? { id: target.account, dir } : null });
    h.startSession(SID).finish();
    h.stops.set(SID, h.waitingStop({ retryAt: Date.now() - 1, onReset: 'handoff' }));
    await h.manager.coordinator.retry.poll();
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(target);
    expect(h.started).toEqual([]);
  });

  it('记忆 target 无效（账号已不存在）：新会话回落原账号 + 该账号默认模型，整理记忆仍生效', async () => {
    const now = 1_000_000;
    const h = makeHarness({
      now: () => now,
      prefs: { default: { organize: { account: 'acc-b', model: 'opus', effort: 'high' }, target: { account: 'gone', model: 'haiku' } } },
    });
    h.startSession(SID, '第一条').finish();
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'handoff' }));
    await h.manager.coordinator.retry.poll();
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual({ account: 'default', model: 'opus', effort: 'high' });
  });

  it('没有交接记忆：整理用 = 原账号 + 会话当前模型和思考程度', async () => {
    const now = 1_000_000;
    const h = makeHarness({ now: () => now });
    h.startSession(SID, '第一条').finish();
    h.configs.set(SID, { model: 'opus', effort: 'max' });
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'handoff' }));
    await h.manager.coordinator.retry.poll();
    expect(h.accounts.boundAccount(SID)).toBe('default');
    expect(h.configs.get(SID)).toMatchObject({ model: 'opus', effort: 'max' });
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toMatchObject({ account: 'default' });
  });

  it('onReset 缺省仍走自动重试', async () => {
    const now = 1_000_000;
    const h = makeHarness({ now: () => now });
    h.startSession(SID, '第一条').finish();
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1 }));
    await h.manager.coordinator.retry.poll();
    expect(h.stops.get(SID)?.state).toBe('retrying');
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toBeNull();
  });

  it('交接执行失败：stop 转为 stopped，原因写明交接失败', async () => {
    const now = 1_000_000;
    const h = makeHarness({ now: () => now });
    h.startSession(SID, '第一条').finish();
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'handoff', account: 'acc-c' }));
    h.accounts.valid.delete('acc-c');
    await h.manager.coordinator.retry.poll();
    const stop = h.stops.get(SID)!;
    expect(stop.state).toBe('stopped');
    expect(stop.reason).toContain('交接失败');
    expect(stop.onReset).toBeUndefined();
    expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toBeNull();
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

  function prepareNative(runner: FakeMain) {
    if (runner.engine !== 'claude') Object.assign(runner, { loadSession: async () => { runner.start(); } });
  }

  function bindNative(h: ReturnType<typeof makeHarness>, engine: 'codex' | 'pi') {
    h.sessionStore.bind(SID, { engine, accountId: 'default', nativeId: SID });
    h.configs.set(SID, { engine, model: 'vendor/current', effort: 'medium' });
    const { local } = h.host.dual;
    local.store.save({ sessionId: SID, account: { machine: 'local', type: engine, accountId: 'default' },
      cwd: dir, model: 'vendor/current', kind: 'chat', createdAt: Date.now(), lastActiveAt: Date.now(), revision: 0 });
    // 不访问原生账号目录，只替换宿主迁移；准入、绑定和重投仍走协调器。
    vi.spyOn(local, 'switchAccount').mockImplementation(async (id, from, to) => {
      const row = local.store.get(id)!;
      expect(row.account.accountId).toBe(from);
      expect(local.store.save({ ...row, account: { ...row.account, accountId: to } }, row, 'switch')).toBeTruthy();
    });
  }

  function expectSwitched(h: ReturnType<typeof makeHarness>, engine: string, model: string) {
    expect(h.stops.get(SID), h.stops.get(SID)?.reason).toMatchObject({ state: 'retrying' });
    expect(h.sessionStore.binding(SID)).toMatchObject({ engine, accountId: 'acc-b' });
    const runner = h.host.last(SID);
    expect(runner.engine).toBe(engine);
    expect(runner.accountId).toBe('acc-b');
    expect(runner.sends).toMatchObject([{ text: retryPromptText('rate_limit'), config: { model } }]);
  }

  it.each(['原记录', '换新记录'] as const)('异步停止建议迟到补发：%s', async scenario => {
    const pick = { account: 'acc-b', remainPct: 80 };
    let finish!: (value: typeof pick) => void;
    const pending = new Promise<typeof pick>(resolve => { finish = resolve; });
    const h = makeHarness({ suggestAccount: (_exclude, _engine, _model, update) => {
      // 与 QuotaService.advice 一致：先同步返回，隔离核验完再补发。
      if (!update) return pending;
      void pending.then(update);
      return null;
    } });
    h.sessionStore.bind(SID, { engine: 'claude', accountId: 'default' });
    const changes = vi.fn();
    const unsubscribe = h.stops.onChange(changes);
    try {
      h.manager['onRunnerStopped'](SID, { kind: 'rate_limit', reason: 'limit' });
      const original = h.stops.get(SID)!;
      expect(original.state).toBe('waiting');
      expect(original.suggest).toBeUndefined();
      if (scenario === '换新记录') h.stops.set(SID, { ...original, reason: '新停止' });
      const current = h.stops.get(SID)!;
      changes.mockClear();
      finish(pick);
      await pending;
      if (scenario === '原记录') {
        expect(changes).toHaveBeenCalledTimes(1);
        expect(changes).toHaveBeenCalledWith(SID, { ...original, suggest: pick });
        expect(h.store.state.stops[SID]?.suggest).toEqual(pick);
      } else {
        expect(changes).not.toHaveBeenCalled();
        expect(h.stops.isCurrent(SID, current)).toBe(true);
        expect(h.stops.get(SID)?.suggest).toBeUndefined();
      }
    } finally { unsubscribe(); await h.manager.shutdown(); }
  });

  it.each(['压缩', '进程替换', '换新记录', '人工未决'])('到点换号异步复核期间进入%s', async scenario => {
    const now = Date.now();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const h = makeHarness({ now: () => now, suggestAccount: async () => {
      if (++calls === 2) { entered(); await pending; }
      return { account: 'acc-b', remainPct: 80 };
    } });
    h.sessionStore.bind(SID, { engine: 'claude', accountId: 'default' });
    h.configs.set(SID, CFG);
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'switch' }));
    const original = h.stops.get(SID)!;
    const move = vi.spyOn(h.manager.coordinator, 'run');
    const poll = () => h.manager.coordinator.retry.poll();
    const first = poll();
    try {
      await started;
      if (scenario === '压缩') h.manager['compactFlows'].add(SID);
      if (scenario === '进程替换') h.manager['replacingRunner'].set(SID, pending);
      if (scenario === '换新记录') h.stops.set(SID, { ...original, reason: '新停止' });
      if (scenario === '人工未决') reserveInput(h);
      const current = h.stops.get(SID)!;
      release();
      await first;
      expect(h.accounts.boundAccount(SID)).toBe('default');
      if (scenario === '人工未决') {
        expect(h.stops.get(SID)).toMatchObject({ state: 'stopped', reason: '切换账号失败：上次投递尚未确认，暂时无法切换账号' });
        expect(h.stops.get(SID)?.onReset).toBeUndefined();
        await poll();
        expect(move).toHaveBeenCalledTimes(1);
      } else {
        expect(h.stops.get(SID)).toEqual(current);
        expect(h.stops.isCurrent(SID, current)).toBe(true);
        expect(move).not.toHaveBeenCalled();
        if (scenario === '换新记录') return;
        expect(h.stops.isCurrent(SID, original)).toBe(true);
        h.manager['compactFlows'].delete(SID);
        h.manager['replacingRunner'].delete(SID);
        await poll();
        await poll();
        expect(move).toHaveBeenCalledTimes(1);
        expectSwitched(h, 'claude', 'opus');
      }
    } finally {
      release();
      h.manager['compactFlows'].delete(SID);
      h.manager['replacingRunner'].delete(SID);
      await h.manager.shutdown();
    }
  });

  describe.each(['claude', 'codex', 'pi'] as const)('%s 停止建议与到点换号', engine => {
    it.each(['合格候选', '只有其他引擎', '额度未知', '完整查询失败'])('%s', async scenario => {
      const now = Date.now();
      const foreign = engine === 'claude' ? 'codex' : 'claude';
      const h = makeHarness({ now: () => now, prepare: prepareNative, suggestAccount: (exclude, backend, model) =>
        suggestSessionAccount(exclude, backend, model, [
          { backend: foreign, id: 'foreign' }, { backend: engine, id: 'default' },
          ...(scenario === '只有其他引擎' ? [] : [{ backend: engine, id: 'acc-b' }, { backend: engine, id: 'blocked' }]),
          ...(engine === 'pi' && scenario !== '只有其他引擎' ? [{ backend: engine, id: 'wrong-provider' }] : []),
        ], ({ id }) => id === 'blocked' ? undefined : engine === 'pi' ? { provider: id === 'wrong-provider' ? 'other' : 'vendor' } : {},
        ({ family, id }) => ({ querySucceeded: family === engine && scenario !== '完整查询失败', windows: [{
          kind: 'weekly', key: 'weekly', label: '周', sampledAt: now, resetsAt: null, rejected: false,
          severity: 'normal', unavailableReason: null, usedPercent: id !== 'acc-b' ? 0 : scenario === '额度未知' ? null : 20,
        }] })) });
      if (engine === 'claude') {
        h.sessionStore.bind(SID, { engine, accountId: 'default' });
        h.configs.set(SID, { engine, model: 'vendor/current', effort: 'medium' });
      } else bindNative(h, engine);
      Object.assign(h.manager, { engineAccount: (_: string, id: string) => ({ id, dir }),
        engineDefaults: (e: string, id: string) => ({ model: `vendor/${e}-${id}`, effort: 'high' }) });
      const move = vi.spyOn(h.manager.coordinator, 'run');
      h.manager['onRunnerStopped'](SID, { kind: 'rate_limit', reason: 'limit' });
      const stop = h.stops.get(SID)!;
      expect(stop.suggest).toEqual(scenario === '合格候选' ? { account: 'acc-b', remainPct: 80 } : undefined);
      h.stops.set(SID, h.waitingStop({ account: undefined, retryAt: now - 1, onReset: 'switch', suggest: { account: 'foreign', remainPct: 100 } }));
      await h.manager.coordinator.retry.poll();
      if (scenario === '合格候选') {
        const model = engine === 'claude' ? 'opus' : `vendor/${engine}-acc-b`;
        expect(move).toHaveBeenCalledWith({ type: 'switch-account', sessionId: SID, account: 'acc-b',
          run: true, effort: 'high', model }, { by: 'system', reason: 'quota' }, {});
        expectSwitched(h, engine, model);
      } else {
        expect(move).not.toHaveBeenCalled();
        expect(h.stops.get(SID)?.reason).toContain('没有其它可用账号');
      }
      await h.manager.shutdown();
    });
  });

  it.each(['可用', '无模型', '加载后失效', '加载期间压缩'])('Codex 到点没有记忆时只加载目标模型：%s', async state => {
    const now = Date.now();
    let valid = true;
    const h = makeHarness({ now: () => now, prepare: prepareNative, suggestAccount: () => valid ? { account: 'acc-b', remainPct: 80 } : null });
    bindNative(h, 'codex');
    const load = vi.fn(async () => {
      if (state === '加载期间压缩') h.manager['compactFlows'].add(SID);
      valid = state !== '加载后失效';
      return state === '无模型' ? [] : [{ id: 'native', name: 'Native' }];
    });
    Object.assign(h.manager, { engineAccount: (_: string, id: string) => ({ id, dir }), codexModels: load });
    const move = vi.spyOn(h.manager.coordinator, 'run');
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'switch' }));
    const original = h.stops.get(SID)!;
    await h.manager.coordinator.retry.poll();
    expect(load).toHaveBeenCalledWith('acc-b', false);
    if (state === '加载期间压缩') {
      h.manager['compactFlows'].delete(SID);
      expect(h.stops.isCurrent(SID, original)).toBe(true);
      expect(move).not.toHaveBeenCalled();
      expect(h.sessionStore.binding(SID).accountId).toBe('default');
      await h.manager.coordinator.retry.poll();
      expect(load).toHaveBeenCalledTimes(1);
    }
    if (state === '可用' || state === '加载期间压缩') {
      expect(move).toHaveBeenCalledWith({ type: 'switch-account', sessionId: SID, account: 'acc-b',
        run: true, effort: 'medium', model: 'native' }, { by: 'system', reason: 'quota' }, {});
      expectSwitched(h, 'codex', 'native');
    } else {
      expect(move).not.toHaveBeenCalled();
      expect(h.stops.get(SID)?.reason).toContain(state === '无模型' ? '模型不可用' : '没有其它可用账号');
    }
    await h.manager.shutdown();
  });

  it('到点且 onReset=switch：切到建议账号并触发重跑', async () => {
    const now = 1_000_000;
    const h = makeHarness({
      now: () => now,
      suggestAccount: () => ({ account: 'acc-c', remainPct: 80 }),
    });
    h.startSession(SID, '第一条').finish();
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'switch' }));
    await h.manager.coordinator.retry.poll();
    expect(h.accounts.boundAccount(SID)).toBe('acc-c');
    expect(h.stops.get(SID)?.state).toBe('retrying');
  });

  it('到点且 onReset=switch 但没有其它可用账号：stop 转为 stopped 并写明切换账号失败', async () => {
    const now = 1_000_000;
    const h = makeHarness({
      now: () => now,
      suggestAccount: () => null,
    });
    h.startSession(SID, '第一条').finish();
    h.stops.set(SID, h.waitingStop({ retryAt: now - 1, onReset: 'switch' }));
    await h.manager.coordinator.retry.poll();
    const stop = h.stops.get(SID)!;
    expect(stop.state).toBe('stopped');
    expect(stop.reason).toContain('切换账号失败');
    expect(stop.onReset).toBeUndefined();
  });
});

describe('额度压缩与原账号续跑', () => {
  const compact = { account: 'acc-b', model: 'haiku' };
  const original = { model: 'opus', effort: 'high', permissionMode: 'plan', ultracode: true } as const;

  function setup(bound: string | null = null, deferRecover = false) {
    const h = makeHarness({ deferRecover });
    if (bound) h.accounts.bindings.set(SID, bound);
    h.configs.set(SID, original);
    const stop = h.waitingStop({ retryAt: 100, resetsAt: 1, account: bound ?? 'default', onReset: 'compact', onResetCompact: compact });
    h.stops.set(SID, stop);
    const client = { send: vi.fn() };
    const start = () => h.manager.handle(client, { t: 'retry.compact', sessionId: SID, compact });
    const running = async () => {
      await vi.waitFor(() => expect(h.stops.get(SID)?.quotaCompact?.phase).toBe('compacting'));
      return h.host.last(SID);
    };
    /** 各个主会话先后收到的消息 */
    const sent = () => h.host.runners.flatMap(r => r.sends);
    const compacts = () => h.host.runners.flatMap(r => r.calls).filter(c => c === 'startQuotaCompact').length;
    return { ...h, start, client, stop, running, sent, compacts };
  }

  it.each(['手动', '额度'])('排空期间出现人工未决：%s换号只拦外部请求', async kind => {
    const h = setup('default');
    await h.manager.coordinator.recovery.startRecovery();
    h.manager['cwdOf'].set(SID, dir);
    const emit = h.manager.emitAccountSwitch.bind(h.manager);
    const seen: string[][] = [];
    vi.spyOn(h.manager, 'emitAccountSwitch').mockImplementation(event => {
      if (event.state === 'waiting' && event.to === 'acc-b') {
        seen.push(h.manager.coordinator.occupants(SID).map(String));
        reserveInput(h);
      }
      emit(event);
    });
    if (kind === '手动') {
      expect(await h.manager.switchSessionAccount(SID, 'acc-b')).toEqual({ ok: false, code: 409, error: '上次投递尚未确认，暂时无法切换账号' });
      expect(h.accounts.boundAccount(SID)).toBe('default');
      expect(seen).toEqual([['switch-account']]);
    } else {
      h.start();
      await h.running();
      expect(h.accounts.boundAccount(SID)).toBe('acc-b');
      expect(seen).toEqual([['quota-compact']]);
    }
    expect(h.mailbox.messageState(SID, MSG)).toBe('unknown');
    await h.store.idle();
  });

  it.each([null, 'acc-c'])('直接压缩并按原配置重试，恢复绑定 %s，隔离并发请求和用户消息', async bound => {
    const h = setup(bound);
    await h.manager.coordinator.recovery.startRecovery();
    h.host.dual.local.store.save({ sessionId: SID, kind: 'chat', cwd: dir, model: original.model,
      account: { type: 'claude', accountId: bound ?? 'default', machine: 'local' }, createdAt: 1, lastActiveAt: 1, revision: 0 });
    const resume = vi.spyOn(h.manager.coordinator.recovery, 'resumeSession');
    const restored = vi.fn();
    h.stops.onChange((_, info) => { if (info?.state === 'waiting') restored(info); });
    h.start();
    expect(h.stops.get(SID)?.quotaCompact?.phase).toBe('switching-out');
    h.manager.handle(h.client, { t: 'send', sessionId: SID, text: '第一条', cwd: dir, id: MSG, isNew: false });
    const r = await h.running();
    expect(h.accounts.boundAccount(SID)).toBe('acc-b');
    expect(r.accountId).toBe('acc-b');
    expect(r.config.model).toBe('haiku');
    expect(h.stops.get(SID)?.quotaCompact).toMatchObject({
      originalConfig: original, originalAccount: bound ?? 'default', originalBinding: { kind: 'claude', boundAccount: bound },
    });
    await h.manager['send'](h.client, { t: 'send', sessionId: SID, text: '第二条', cwd: dir, id: NEW_SID, isNew: false });
    await vi.waitFor(() => expect(h.mailbox.entries(SID)).toMatchObject([
      { text: '第一条', heldReasons: ['compact', 'restart'] }, { text: '第二条', heldReasons: ['compact', 'restart'] },
    ]));
    expect(h.configs.get(SID)?.model).toBe('haiku');
    h.start();
    h.manager.handle(h.client, { t: 'retry.now', sessionId: SID });
    h.manager.handle(h.client, { t: 'retry.cancel', sessionId: SID });
    await h.manager.coordinator.retry.poll();
    expect(h.client.send.mock.calls.filter(([m]) => m.t === 'error')).toHaveLength(2);
    expect(await h.manager.switchSessionAccount(SID, 'acc-c')).toMatchObject({ ok: false, code: 409 });
    expect(h.manager.setStopOnReset(SID, 'retry')).toMatchObject({ ok: false });
    expect(h.sent()).toEqual([]);
    expect(h.compacts()).toBe(1);
    r.finish();
    expect(h.stops.get(SID)?.state).toBe('compacting'); // onTurnOk 不能清记录
    r.compress('done');
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('retrying'));
    expect(restored).toHaveBeenCalledWith(h.stop);
    expect(h.accounts.boundAccount(SID)).toBe(bound);
    expect(h.configs.get(SID)).toEqual(original);
    expect(h.host.last(SID).accountId).toBe(bound ?? 'default');
    expect(h.mailbox.holdReasons(SID)).toEqual([]);
    for (const text of [retryPromptText('rate_limit'), '第一条']) {
      expect(h.sent().at(-1)?.text).toBe(text);
      h.host.last(SID).finish();
      await h.mailbox.whenIdle(SID);
    }
    expect(h.sent().map(s => s.text)).toEqual([retryPromptText('rate_limit'), '第一条', '第二条']);
    expect(h.sent().every(({ config }) => config.model === 'opus' && config.effort === 'high')).toBe(true);
    expect(resume).not.toHaveBeenCalled();
    await h.manager.shutdown();
    await h.store.idle();
  });

  it('服务启动恢复不接管本进程刚收到的压缩请求，空错误也按失败处理', async () => {
    const h = setup(null, true);
    h.start();
    await h.manager.coordinator.recovery.startRecovery();
    const r = await h.running();
    h.manager['onRunnerStopped'](SID, { kind: 'transient', reason: '' });
    r.compress('done');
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
    h.manager.handle(h.client, { t: 'send', sessionId: SID, text: '追加', cwd: dir, id: MSG, isNew: false });
    const send = vi.spyOn(FakeMain.prototype, 'send').mockImplementation(() => {
      if (mode === '发送异常') throw new Error(mode);
      h.manager['onRunnerStopped'](SID, { kind: 'rate_limit', reason: mode });
    });
    r.compress('done');
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('waiting'));
    if (mode === '再次限额') {
      expect(h.stops.get(SID)).toMatchObject({ reason: mode, attempts: 1 });
      expect(h.stops.get(SID)?.onReset).toBeUndefined();
    } else expect(h.stops.get(SID)).toMatchObject({ error: mode, onResetCompact: compact });
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.mailbox.entries(SID)).toMatchObject([{ text: '追加', state: 'held' }]);
    await h.manager.shutdown(0); // 模拟同步失败的 send 不会启动子进程
    await h.store.idle();
  });

  it('到点压缩后原账号再次额度用尽，产生全新的停止记录', async () => {
    const h = setup();
    await h.manager.coordinator.retry.poll();
    const r = await h.running();
    r.compress('done');
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('retrying'));
    h.host.last(SID).finish({ ok: false }, { kind: 'rate_limit', reason: 'usage limit' });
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
    h.manager.handle(h.client, { t: 'send', sessionId: SID, text: '追加', cwd: dir, id: MSG, isNew: false });
    r.compress('done');
    await vi.waitFor(() => expect(h.stops.get(SID)?.error).toContain('切回原账号失败'));
    expect(h.accounts.boundAccount(SID)).toBe('acc-c');
    expect(h.configs.get(SID)).toEqual(original);
    expect(h.manager.hasLiveRunner(SID)).toBe(false);
    await h.manager.coordinator.run({ type: 'resume', sessionId: SID }, { by: 'system', reason: 'recovery' });
    expect(h.mailbox.entries(SID)).toMatchObject([{ text: '追加', state: 'held' }]);
    await h.manager.shutdown();
    await h.store.idle();
  });

  it.each(['压缩失败', '进程退出', '取消', '切回失败'])('%s 时保留原绑定，切回成功才恢复 waiting，不续跑也不反复触发', async mode => {
    const h = setup();
    const failedBack = mode === '切回失败';
    const state = failedBack ? 'compacting' : 'waiting';
    const restored = new Promise<Parameters<StopStore['set']>[1]>(resolve => {
      let compacting = false;
      const unsubscribe = h.stops.onChange((id, info) => {
        if (id !== SID || !info) return;
        if (info.state === 'compacting' && info.quotaCompact?.phase === 'compacting') compacting = true;
        if (compacting && info.state === state && (failedBack ? info.quotaCompact?.phase === 'switching-back' && info.error : !info.quotaCompact)) {
          unsubscribe();
          resolve(info);
        }
      });
    });
    h.start();
    const r = await h.running();
    if (mode === '切回失败') h.accounts.valid.delete('default');
    if (mode === '取消') h.manager.handle(h.client, { t: 'interrupt', sessionId: SID });
    else if (mode === '进程退出') r.exit();
    else if (mode === '压缩失败') r.compress('failed', 'compact failed');
    else r.compress('done');
    const signal = await restored;
    const result = h.stops.get(SID);
    expect(result).toEqual(signal);
    expect(result?.state).toBe(state);
    if (mode === '取消') expect(result?.error).toBe('压缩已取消');
    expect(result).toMatchObject({ retryAt: 100, resetsAt: 1, error: expect.any(String), onReset: 'compact', onResetCompact: compact });
    if (failedBack) {
      expect(result?.error).toContain('切回原账号失败');
      expect(result?.quotaCompact).toEqual({ phase: 'switching-back', originalAccount: 'default',
        originalBinding: { kind: 'claude', boundAccount: null }, originalConfig: original, target: compact });
      expect(h.mailbox.holdReasons(SID)).toContain('compact');
    } else expect(result?.quotaCompact).toBeUndefined();
    if (mode === '压缩失败') expect(result?.error).toContain('compact failed');
    expect(h.accounts.boundAccount(SID)).toBeNull();
    expect(h.configs.get(SID)).toEqual(original);
    await h.manager.coordinator.retry.poll();
    expect(h.stops.get(SID)).toEqual(signal);
    expect(h.sent()).toEqual([]);
    expect(h.compacts()).toBe(1);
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
    h.accounts.bindings.set(SID, 'acc-b');
    h.configs.set(SID, { ...CFG, model: 'haiku' });
    await vi.waitFor(() => expect(h.stops.get(SID)?.state).toBe('waiting'));
    expect(h.stops.get(SID)).toMatchObject({ error: expect.stringContaining('服务重启'), retryAt: 300, onResetCompact: compact });
    expect(h.stops.get(SID)?.quotaCompact).toBeUndefined();
    expect(h.accounts.boundAccount(SID)).toBe('acc-c');
    expect(h.configs.get(SID)).toEqual(original);
    expect(h.store.state.inflight[SID]).toBeUndefined();
    expect(h.host.runners).toHaveLength(0);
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
    await h.manager.coordinator.retry.poll();
    expect(h.stops.get(SID)?.error).toContain('缺少');
    h.stops.set(SID, h.stop);
    h.accounts.valid.delete('acc-b');
    await h.manager.coordinator.retry.poll();
    expect(h.stops.get(SID)).toMatchObject({ state: 'waiting', error: '账号不存在' });
    expect(h.host.runners).toHaveLength(0);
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
    h.startSession(SID).finish();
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
      expect(h.manager.handoffs.active.get(SID)?.pending ?? null).toEqual(target);
    } finally { await srv.close(); }
  });

  it('HTTP 交接经本机信箱投递到 Pi 新会话，保留自定义档而非模型默认档', async () => {
    const h = makeHarness();
    const target = { engine: 'pi', account: 'pi-b', model: 'provider/model', effort: 'custom-1' };
    Object.assign(h.manager['sessions'], { locateSync: () => null });
    Object.assign(h.manager, {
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
      const deliver = vi.spyOn(h.manager.entries, 'session');
      const child = finishNote(h).targetS!;
      await vi.waitFor(() => expect(h.handoffOrigins[child]).toBe(SID));
      expect(deliver.mock.calls[0]?.[0].handoff).toEqual(target);
      expect(h.sessionStore.binding(child)).toMatchObject({ engine: 'pi', accountId: target.account });
      expect(h.sessionStore.configOf(child)).toEqual({ engine: 'pi', model: target.model, effort: 'custom-1' });
    } finally {
      mailbox.stop();
      db.close();
      await h.manager.shutdown();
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

      h.sessionStore.bind(NEW_SID, { engine: 'pi', accountId: 'default' });
      const send = vi.spyOn(h.manager as any, 'sendInternal').mockImplementation(() => {});
      const out = await h.manager.entries.session({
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
    const piModels = async () => [{
      id: 'provider/model', name: 'Model',
      efforts: ['none', 'max', 'custom-1'], defaultEffort: 'custom-1',
    }];
    Object.assign(h.manager, {
      engineAccount: (engine: string, id?: string) => engine === 'pi' ? { id: id ?? 'default', dir } : null,
      piModels,
    });
    h.sessionStore.bind(SID, { engine: 'pi', accountId: 'default' });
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

  it.each(['冷恢复', '投递失败'])('知道了通过 DELETE 消费失败，广播清空且重新订阅不再出现：%s', async mode => {
    const h = makeHarness();
    h.startSession(SID);
    const flow = h.manager.handoffs;
    const store = h.host.dual.local.handoffs;
    const row = store.prepare(store.begin(SID, 'r'), 'note', { ...PREF.target, engine: 'claude' }, 't')!;
    store.advance(row, 'failed');
    if (mode === '冷恢复') flow.recoverSaved();
    expect(flow.progress(SID)?.state).toBe(mode === '冷恢复' ? 'failed' : undefined);
    const emit = vi.spyOn(flow['p'], 'emit');
    const srv = await startHttp(h);
    try {
      const res = await fetch(`${srv.base}/api/sessions/${SID}/handoff?dismiss=1`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(flow.progress(SID)).toBeNull();
      expect(store.unfinished()[0]).toMatchObject({ dismissed: true, description: 'note' });
      flow.recoverSaved();
      expect(emit).toHaveBeenCalledWith(SID, { t: 'handoff', sessionId: SID, info: null });
      const send = vi.fn();
      await h.manager['subscribe']({ send }, SID);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'handoff', info: null }));
    } finally { await srv.close(); }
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
      await fetch(srv.base + url + '?dismiss=1', { method: 'DELETE' });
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
      r.finish();
      await vi.waitFor(() => expect(h.started).toHaveLength(1));
    } finally {
      await srv.close();
    }
  });
});
