import { testSessions } from './session/sessionFixture.js';
// 保留历史受理、偏好和借号压缩，新增请求只走同号重建。
import { appendSessionMsgFooter } from '@cosyee/shared';
import { DelegateRecorder } from './delegate/record.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffPref, SessionConfig } from '@cosyee/shared';
import { retryPromptText } from './session/coordinator/retry.js';
import { Manager, type SessionAccounts } from './claude/manager.js';
import type { DecisionStore } from './claude/decisionStore.js';
import { HANDOFF_DECISIONS_NOTE, HANDOFF_NOTES_COPIED_NOTE } from './session/coordinator/handoffInstruction.js';
import { createHandler, type HttpDeps } from './http.js';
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
let recorder: DelegateRecorder | undefined;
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
  await recorder?.close();
  recorder = undefined;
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
  suggestAccount?: (excludeAccount: string) => { account: string; remainPct: number } | null;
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
  const host = fakeMainHost({ accounts: fakeMainAccounts(accounts.valid, dir) });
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
    dual: host.dual, delegateRecord: recorder,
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
function wrapHarness() {
  recorder = new DelegateRecorder(dir);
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
    const result = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '执行', description: name, run_in_background: true },
      ctx, name, new AbortController().signal);
    expect(result.isError).not.toBe(true);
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

function reserveInput(h: ReturnType<typeof makeHarness>) {
  const { store } = h.host.dual.local;
  const item = { messageId: MSG, content: [{ type: 'text' as const, text: '旧原件' }], mode: 'queue' as const, at: 1 };
  store.enqueue(SID, item);
  expect(store.receipts.reserve(SID, 'attempt', [item])).toBeTruthy();
}

function enableRebuild(h: ReturnType<typeof makeHarness>, fixture: { account: string; model: string; effort?: string } = PREF.target) {
  const runtime = h.host.dual.local;
  const now = Date.now();
  runtime.store.save({ sessionId: SID, kind: 'chat', cwd: dir, ...CFG, revision: 0, createdAt: now, lastActiveAt: now,
    account: { machine: 'local', type: 'claude', accountId: 'default' }, native: { kind: 'claude', id: SID } });
  h.sessionStore.bind(SID, { engine: 'claude', accountId: 'default' });
  h.sessionStore.setConfig(SID, CFG);
  // 仅模拟交接端口，固定用例数据，不从运行时请求构造回读。
  const trial = vi.spyOn(runtime, 'trial').mockResolvedValue({ engine: 'claude', accountId: fixture.account,
    place: 'host', native: 'probe', actual: { source: 'rpc', model: fixture.model, effort: fixture.effort ?? null } });
  vi.spyOn(h.manager, 'engineList').mockResolvedValue([{ id: 'claude', models: ['sonnet', 'opus', 'haiku'].map(id =>
    ({ id, name: id, efforts: ['low', 'medium', 'high'] })) }] as never);
  h.manager.coordinator['source'].rebuild = (id, entry, target, reason, run) => h.manager['rebuildSegment'](id, target, reason, {
    accounts: { resolveMovedToResult: key => ({ ok: true, record: { ...key, generation: 1, place: 'host', dir: null,
      label: '', createdAt: 1, position: 1, removedAt: null, disabled: false, shown: true } }) },
    status: row => ({ loggedIn: h.accounts.valid.has(row.id), bindable: true, loggingIn: false }), occupation: () => 'idle',
    routeOf: () => ({ place: 'host' }), vmStatus: () => null,
  }, run, entry);
  return { runtime, trial };
}

const choices = [CFG, { model: 'opus', effort: 'high' }, { model: 'haiku', effort: 'low' }] as const;
const targets = ['default', 'acc-b', 'acc-c'].flatMap(account => choices.map(c => ({ ...c, account })));
describe('同号更新上下文', () => {
  it.each(targets)('原整理账号不可用，$account / $model 新段保留源纪要和历史', async target => {
    const h = makeHarness();
    const { runtime, trial } = enableRebuild(h, target);
    const notes = h.manager['decisionStore']!;
    notes.append(SID, '原会话约束');
    const before = fs.readFileSync(notes.filePath(SID));
    const epoch = runtime.store.bindingEpoch(SID);
    const result = await h.manager.startHandoff(SID, { organize: { account: 'gone', model: 'old' }, target });
    expect(result).toEqual({ ok: true });
    expect(runtime.store.bindingEpoch(SID)).not.toBe(epoch);
    expect(runtime.updates.segments.list([SID])).toMatchObject([{ native: SID }, { seq: 1, native: null, accountId: target.account }]);
    expect(h.accounts.boundAccount(SID)).toBe(target.account);
    expect(h.configs.get(SID)).toMatchObject({ model: target.model, effort: target.effort });
    expect(trial).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(notes.filePath(SID))).toEqual(before);
    expect(runtime.handoffs.recipient(SID)).toBe(SID);
    expect(h.manager.handoffs.active.size).toBe(0);
    expect(h.host.dual.hasOwner(SID)).toBe(false);
    expect(h.mailbox.queue(SID)).toEqual([]);
  });

  it.each(targets)('试开 $account / $model 失败时保留旧绑定和排队原文，可重试', async target => {
    const h = makeHarness({ deferRecover: true });
    const { runtime, trial } = enableRebuild(h, target);
    const epoch = runtime.store.bindingEpoch(SID);
    runtime.store.enqueue(SID, { messageId: MSG, content: [{ type: 'text', text: '旧原件' }], mode: 'queue', at: 1, state: 'held', heldReason: 'restart' });
    trial.mockRejectedValueOnce(new Error('试开失败'));
    const req = { ...PREF, target };
    expect(await h.manager.handoffSession(SID, req)).toMatchObject({ ok: false, error: '试开失败' });
    expect(runtime.store.bindingEpoch(SID)).toBe(epoch);
    expect(runtime.updates.segments.list([SID])).toEqual([]);
    expect(runtime.store.get(SID)?.native?.id).toBe(SID);
    expect(h.accounts.boundAccount(SID)).toBe('default');
    expect(await h.manager.handoffSession(SID, req)).toEqual({ ok: true });
    expect(runtime.store.pending(SID)).toMatchObject([{ messageId: MSG, content: [{ text: '旧原件' }] }]);
    expect(runtime.updates.segments.active(SID)?.seq).toBe(1);
  });

  it.each(targets)('委派独立运行，不等待 $account / $model 更新也不迁移归属', async target => {
    const h = wrapHarness();
    const { runtime } = enableRebuild(h, target);
    const child = await h.child('独立任务');
    const brief = h.jobs.sameSessionBrief(SID);
    expect(brief.groups).toMatchObject([{ tasks: [{ status: 'running', description: '独立任务' }] }]);
    expect(await h.manager.startHandoff(SID, { ...PREF, target })).toEqual({ ok: true });
    expect(runtime.updates.segments.active(SID)?.seq).toBe(1);
    expect(h.jobs.sameSessionBrief(SID)).toEqual(brief);
    expect(h.jobs.sameSessionBrief(NEW_SID).groups).toEqual([]);
    expect(h.jobs.wrapping).toBe(false);
    await child.complete('完成');
    await h.jobs.flushPersist();
    expect(h.jobs.sameSessionBrief(SID).groups).toEqual([]);
  });

  const faults = [
    'UPDATE ON operations WHEN NEW.step=\'probing\'',
    'UPDATE ON operations WHEN NEW.step=\'ready\'',
    'UPDATE ON operations WHEN NEW.step=\'committed\'',
    'INSERT ON binding_segments WHEN NEW.seq=0',
    'UPDATE ON binding_segments WHEN NEW.ended_at IS NOT NULL',
    'INSERT ON binding_segments WHEN NEW.seq=1',
    'UPDATE ON sessions', 'UPDATE ON binding_epochs', "UPDATE ON inputs WHEN json_extract(NEW.item,'$.epoch') IS NOT NULL",
  ];
  it.each(['原配置', '换模型', '换账号'].flatMap(mode => faults.map(point => ({ mode, point }))))(
    '$mode 在 $point 写失败后保留原生身份、排队顺序、配置和旧代次', async ({ mode, point }) => {
      const h = makeHarness({ deferRecover: true });
      const target = { ...CFG, account: mode === '换账号' ? 'acc-b' : 'default', model: mode === '换模型' ? 'opus' : CFG.model };
      const { runtime } = enableRebuild(h, target);
      const db = runtime.store['db'];
      const epoch = runtime.store.bindingEpoch(SID);
      for (const [i, messageId] of [MSG, NEW_SID].entries()) runtime.store.enqueue(SID, {
        messageId, content: [{ type: 'text', text: `排队 ${i}` }], mode: 'queue', at: i + 1,
      });
      const queue = runtime.store.pending(SID);
      db.exec(`CREATE TEMP TRIGGER refuse BEFORE ${point} BEGIN SELECT RAISE(ABORT,'disk'); END`);
      expect(await h.manager.startHandoff(SID, { ...PREF, target })).toMatchObject({ ok: false, error: 'disk' });
      expect(runtime.store.bindingEpoch(SID)).toBe(epoch);
      expect(runtime.updates.segments.list([SID])).toEqual([]);
      expect(runtime.store.get(SID)).toMatchObject({ native: { id: SID }, account: { accountId: 'default' }, ...CFG });
      expect(h.accounts.boundAccount(SID)).toBe('default');
      expect(h.configs.get(SID)).toMatchObject(CFG);
      expect(runtime.store.pending(SID)).toEqual(queue);
      expect(h.manager.coordinator.isDraining(SID)).toBe(false);
      db.exec('DROP TRIGGER refuse');
      expect(await h.manager.startHandoff(SID, { ...PREF, target })).toEqual({ ok: true });
      expect(runtime.store.pending(SID).map(m => m.messageId)).toEqual([MSG, NEW_SID]);
    });

  it.each(['无记录', '已重试', '停用', '模型缺失', '回执未决'])('%s 时拒绝直接执行，不试开不换代', async kind => {
    const h = makeHarness();
    const { runtime, trial } = enableRebuild(h);
    if (kind !== '无记录') h.stops.set(SID, h.waitingStop(kind === '已重试' ? { state: 'retrying' } : {}));
    if (kind === '停用') h.accounts.valid.delete('acc-b');
    if (kind === '回执未决') reserveInput(h);
    const result = await h.manager.switchSessionAccount(SID, 'acc-b', { run: true, model: kind === '模型缺失' ? 'unknown' : CFG.model });
    expect(result.ok).toBe(false);
    expect(trial).not.toHaveBeenCalled();
    expect(runtime.updates.segments.list([SID])).toEqual([]);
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

  it('恢复只指向原会话核心、追加和按需详情，不内联旧纪要', () => {
    const { manager } = makeHarness();
    const notes = manager['decisionStore']!;
    notes.append(SID, '必须用 npm');
    const instruction = manager['handoffNotesText'](SID);
    expect(instruction).toContain(notes.filePath(SID).replaceAll('\\', '/'));
    expect(instruction).toContain('分界线下');
    expect(instruction).toContain('#<id>');
    expect(instruction).not.toContain('必须用 npm');
  });

  it('冷会话从原生绑定找项目目录；没有任何记录时用数据目录', () => {
    const { manager } = makeHarness({ deferRecover: true });
    Object.assign(manager, { dual: { record: (id: string) => id === SID ? { cwd: dir } : undefined } });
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
    Object.assign(manager['transcriptWrites'], { fork: async () => ({ sessionId: NEW_SID }) });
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

  it('连续交接 A→B→C 时保留全部纪要和详情，各自独立', async () => {
    const h = makeHarness();
    const decisions = (h.manager as any).decisionStore as DecisionStore;
    const third = '88888888-8888-4888-8888-888888888888';
    const handoff = { account: 'acc-c', model: 'opus' };
    decisions.append(SID, 'A 的决定');
    fs.writeFileSync(path.join(path.dirname(decisions.filePath(SID)), '3.md'), '详情');
    await h.manager.entries.session({
      toId: NEW_SID, text: '交接给 B', msgId: MSG, mode: 'next', source: 'peer', createCwd: dir, handoff, handoffFrom: SID,
    });
    expect(decisions.list(NEW_SID).map(d => d.text)).toEqual(['A 的决定']);
    decisions.append(NEW_SID, 'B 的决定');
    await h.manager.entries.session({
      toId: third, text: '交接给 C', msgId: '99999999-9999-4999-8999-999999999999', mode: 'next',
      source: 'peer', createCwd: dir, handoff, handoffFrom: NEW_SID,
    });
    expect(decisions.list(SID).map(d => d.text)).toEqual(['A 的决定']);
    expect(decisions.list(NEW_SID).map(d => d.text)).toEqual(['A 的决定', 'B 的决定']);
    expect(decisions.list(third).map(d => d.text)).toEqual(['A 的决定', 'B 的决定']);
    expect(h.manager.noteDetail(third, '3')).toBe('详情');
  });

  it('本机交接目标已有纪要时不覆盖，首轮只给纪要路径', async () => {
    const h = makeHarness();
    const store = h.manager['decisionStore']!;
    store.append(SID, '原会话约束');
    store.append(NEW_SID, '已有内容');
    await h.manager.entries.session({ toId: NEW_SID, text: '说明', msgId: MSG, mode: 'next',
      createCwd: dir, handoff: { account: 'acc-c', model: 'opus' }, handoffFrom: SID });
    expect(store.list(NEW_SID).map(d => d.text)).toEqual(['已有内容']);
    const notes = h.manager['promptStore']!.read(NEW_SID).notes;
    expect(notes).toContain(HANDOFF_DECISIONS_NOTE);
    expect(notes.join('\n')).not.toContain('原会话约束');
    expect(notes.join('\n')).toContain('notes.md');
  });

  it('跨机交接导入完整目录，非法包退回旧提示且不写文件', async () => {
    const h = makeHarness();
    const store = h.manager['decisionStore']!;
    store.append(SID, '原文 #3');
    fs.writeFileSync(path.join(path.dirname(store.filePath(SID)), '3.md'), '详情');
    const notesBundle = store.notes.exportBundle(SID);
    const delivery = { toId: NEW_SID, text: '交接', msgId: MSG, mode: 'next' as const, createCwd: dir, notesBundle };
    await h.manager.entries.session(delivery);
    expect(store.notes.exportBundle(NEW_SID)).toEqual(notesBundle);
    expect(h.manager['promptStore']!.read(NEW_SID).notes).toContain(HANDOFF_NOTES_COPIED_NOTE);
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
      // 未装配同号重建时，已废止的异号入口不创建新会话。
      const disabled = await srv.post(url, PREF);
      expect(disabled.status).toBe(409);
      expect(await disabled.json()).toEqual({ error: '跨会话交接已停用' });
      expect(h.started).toEqual([]);
      expect(h.accounts.boundAccount(SID)).toBe('default');
      // retry-action：action 不合法 400；没有 stop 记录 400；rate_limit waiting 200
      expect((await srv.post(`/api/sessions/${SID}/retry-action`, { action: 'x' })).status).toBe(400);
      expect((await srv.post(`/api/sessions/${SID}/retry-action`, { action: 'handoff' })).status).toBe(400);
      h.stops.set(SID, h.waitingStop());
      expect((await srv.post(`/api/sessions/${SID}/retry-action`, { action: 'handoff' })).status).toBe(200);
      expect(h.stops.get(SID)?.onReset).toBe('handoff');
      const compact = { account: 'acc-c', model: 'haiku' };
      const action = `/api/sessions/${SID}/retry-action`;
      for (const bad of [undefined, {}, { account: 'acc-c', model: 1 }, { ...compact, account: 'default' }]) {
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
      expect((await srv.post(`/api/sessions/${SID}/handoff`, pref)).status).toBe(409);
      expect(h.manager.handoffs.active.has(SID)).toBe(false);
    } finally { await srv.close(); }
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

  it('HTTP 更新不等委派，不创建异号关系，取消不影响子任务', async () => {
    const h = wrapHarness();
    const { runtime } = enableRebuild(h);
    const child = await h.child('后台');
    const srv = await startHttp(h);
    try {
      const url = `/api/sessions/${SID}/handoff`;
      const response = await srv.post(url, SAME_ACCOUNT);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true });
      expect(runtime.handoffs.recipient(SID)).toBe(SID);
      expect(runtime.updates.segments.active(SID)?.accountId).toBe(PREF.target.account);
      expect(await (await fetch(srv.base + url, { method: 'DELETE' })).json()).toMatchObject({ cancelled: false });
      await child.complete('完成');
      await h.jobs.flushPersist();
    } finally { await srv.close(); }
  });
});
