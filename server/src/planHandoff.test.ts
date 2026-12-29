import { setTestRunning } from './session/sessionFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { appendHandoff, HANDOFF_BLOCK, planHandoffMessage, stripHandoff, type PendingPrompt, type ServerMsg } from '@cosyee/shared';
import { Manager, type PlanStore } from './claude/manager.js';
import { Pins } from './pins.js';
import { SessionStore } from './session/store.js';
import { runningPins, testSessions } from './session/sessionFixture.js';
import { stripAdded } from './engine/shared/history.js';
import { DotState } from './state.js';
import { StateStore, type PlanOrigin, type PlanRecord } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { testDual } from './engine/testing/testDual.js';

const SID = '11111111-1111-4111-8111-111111111111';

describe('计划交接文本', () => {
  it('append / strip 往返；CLI 合并多条消息后每处都去掉；没有标记原样返回', () => {
    expect(stripHandoff(appendHandoff('做个计划'))).toBe('做个计划');
    expect(stripHandoff(`${appendHandoff('a')}\n${appendHandoff('b')}`)).toBe('a\nb');
    expect(stripHandoff('a\r\n\r\n' + HANDOFF_BLOCK + ' 尾')).toBe('a 尾');
    expect(stripHandoff('普通消息')).toBe('普通消息');
    expect(HANDOFF_BLOCK).not.toMatch(/cosyee/i);
  });

  it('会话记录读取时连同 skill 正文一起去掉', () => {
    expect(stripAdded(appendHandoff('规划一下'))).toBe('规划一下');
  });

  it('首条消息：计划 + 计划文件 + 会话记录，缺的省略', () => {
    const full = planHandoffMessage({ plan: '\n# 计划\n', planFilePath: '/p/plan.md', transcript: '/t/s.jsonl' });
    expect(full.startsWith('Implement the following plan:\n\n# 计划\n\nThe plan file is at: /p/plan.md\n')).toBe(true);
    expect(full).toContain('read the planning session transcript at: /t/s.jsonl');
    const bare = planHandoffMessage({ plan: '# 计划' });
    expect(bare).not.toContain('plan file is at');
    expect(bare).not.toContain('transcript');
    expect(bare).toContain('"Execution handoff"');
  });
});

const stores = new TestStores();

describe('Manager.planHandoff', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-handoff-')); });
  afterEach(async () => {
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(prompts: PendingPrompt[], locate: () => Promise<{ file: string } | null> = async () => ({ file: path.join(dir, 's.jsonl') })) {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') });
    const bound: [string, string][] = [];
    const origBind = sessionStore.bind.bind(sessionStore);
    sessionStore.bind = (id, input) => {
      if (input.engine === 'claude' && input.accountId) bound.push([id, input.accountId]);
      return origBind(id, input);
    };
    const m = new Manager({
      dual: testDual(),
      dots: new DotState(store),
      sessionStore,
      sessions: { findCwd: async () => dir, locate } as any,
      accounts: {} as any,
    } as any);
    const anyM = m as any;
    const fake = {
      sessionId: SID, cwd: dir, accountId: 'acc1', interrupted: 0,
      config: { model: 'opus', effort: 'high', permissionMode: 'plan' },
      promptItems: () => prompts,
      interrupt() { fake.interrupted++; },
    };
    anyM.runners.set(SID, fake);
    const sent: any[] = [];
    anyM.sendInternal = (...a: any[]) => sent.push(a);
    return { m, fake, sent, bound };
  }

  it('中断原会话，新会话用 auto、沿用账号和模型，首条消息是计划', async () => {
    const { m, fake, sent, bound } = setup([{ kind: 'plan', id: 'p1', at: 1, plan: '# 计划', planFilePath: '/p/plan.md' }]);
    const res = await m.planHandoff(SID, 'p1');
    expect(res.cwd).toBe(dir);
    expect(res.sessionId).not.toBe(SID);
    expect(fake.interrupted).toBe(1);
    expect(bound).toEqual([[res.sessionId, 'acc1']]);
    expect(sent).toHaveLength(1);
    const [id, cwd, text, config, opts] = sent[0];
    expect([id, cwd]).toEqual([res.sessionId, dir]);
    expect(config).toEqual({ model: 'opus', effort: 'high' });
    expect(opts).toMatchObject({ isNew: true });
    expect(text).toBe(planHandoffMessage({ plan: '# 计划', planFilePath: '/p/plan.md', transcript: path.join(dir, 's.jsonl') }));
  });

  it('协调器计划卡交接查记录期间请求失效，不中断、不绑号、不发送', async () => {
    const prompts: PendingPrompt[] = [{ kind: 'plan', id: 'p1', at: 1, plan: '执行计划' }];
    const { m, fake, sent, bound } = setup(prompts, async () => { prompts.length = 0; return null; });
    await expect(m.coordinator.run({ type: 'handoff', sessionId: SID, promptId: 'p1' }, { by: 'user' }))
      .rejects.toMatchObject({ status: 409, message: '计划请求已失效' });
    expect(fake.interrupted).toBe(0);
    expect(bound).toEqual([]);
    expect(sent).toEqual([]);
    expect(m).not.toHaveProperty('executePlanHandoff');
  });

  it('计划正文为空时读计划文件；找不到会话记录就省略那一行', async () => {
    const file = path.join(dir, 'plan.md');
    fs.writeFileSync(file, '# 文件里的计划\n');
    const { m, sent } = setup([{ kind: 'plan', id: 'p1', at: 1, plan: '', planFilePath: file }], async () => null);
    await m.planHandoff(SID, 'p1');
    expect(sent[0][2]).toBe(planHandoffMessage({ plan: '# 文件里的计划', planFilePath: file }));
  });

  it('请求已失效 / 不是计划 / 计划为空：报错且不动原会话', async () => {
    const q: PendingPrompt = { kind: 'question', id: 'q1', at: 1, questions: [] };
    const a = setup([q]);
    await expect(a.m.planHandoff(SID, 'q1')).rejects.toMatchObject({ status: 409 });
    await expect(a.m.planHandoff(SID, 'nope')).rejects.toMatchObject({ status: 409 });
    expect(a.fake.interrupted).toBe(0);
    const b = setup([{ kind: 'plan', id: 'p1', at: 1, plan: '  ' }]);
    await expect(b.m.planHandoff(SID, 'p1')).rejects.toMatchObject({ status: 400 });
    expect(b.sent).toHaveLength(0);
  });

  function setupWithAccount(validate: (acc: string) => any) {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines-acc.json') });
    const bound: [string, string][] = [];
    const origBind = sessionStore.bind.bind(sessionStore);
    sessionStore.bind = (id, input) => {
      if (input.engine === 'claude' && input.accountId) bound.push([id, input.accountId]);
      return origBind(id, input);
    };
    const planMem = createPlanStore();
    const m = new Manager({
      dual: testDual(),
      dots: new DotState(store),
      plans: planMem.store,
      sessionStore,
      sessions: { findCwd: async () => dir, locate: async () => ({ file: path.join(dir, 's.jsonl') }) } as any,
      accounts: {
        validateTarget: validate,
      } as any,
    } as any);
    const anyM = m as any;
    const fake = {
      sessionId: SID, cwd: dir, accountId: 'acc1', interrupted: 0,
      config: { model: 'opus', effort: 'high', permissionMode: 'plan' },
      promptItems: () => [{ kind: 'plan', id: 'p1', at: 1, plan: '# 计划' }],
      interrupt() { fake.interrupted++; },
    };
    anyM.runners.set(SID, fake);
    const sent: any[] = [];
    anyM.sendInternal = (...a: any[]) => sent.push(a);
    return { m, fake, sent, bound, plans: planMem.plans };
  }

  it('指定账号：新会话绑定到该账号，原会话账号不动', async () => {
    const { m, fake, sent, bound } = setupWithAccount(() => ({ ok: true, dir: '/acc2' }));
    const { sessionId: newId } = await m.planHandoff(SID, 'p1', { account: 'acc2' });
    expect(fake.interrupted).toBe(1);
    expect(bound).toEqual([[newId, 'acc2']]);
    expect(bound.some(([id]) => id === SID)).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('指定账号无效：报错，原会话没被中断、计划记录没写', async () => {
    const { m, fake, sent, bound, plans } = setupWithAccount(() => ({ ok: false, code: 410, error: '账号登录已失效' }));
    await expect(m.planHandoff(SID, 'p1', { account: 'acc2' })).rejects.toMatchObject({ status: 410 });
    expect(fake.interrupted).toBe(0);
    expect(sent).toHaveLength(0);
    expect(bound).toHaveLength(0);
    expect(plans.size).toBe(0);
  });

  it('未启用多账号时指定账号报 400', async () => {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') });
    const m = new Manager({
      dual: testDual(),
      dots: new DotState(store),
      sessionStore,
      sessions: { findCwd: async () => dir, locate: async () => null } as any,
    } as any);
    const fake = {
      sessionId: SID, cwd: dir, interrupted: 0, config: { model: 'opus', effort: 'high' },
      promptItems: () => [{ kind: 'plan', id: 'p1', at: 1, plan: '# 计划' }],
      interrupt() { fake.interrupted++; },
    };
    (m as any).runners.set(SID, fake);
    await expect(m.planHandoff(SID, 'p1', { account: 'acc2' })).rejects.toMatchObject({ status: 400 });
    expect(fake.interrupted).toBe(0);
  });
});

function createPlanStore(): { store: PlanStore; plans: Map<string, PlanRecord[]>; origins: Map<string, PlanOrigin> } {
  const plans = new Map<string, PlanRecord[]>();
  const origins = new Map<string, PlanOrigin>();
  const store: PlanStore = {
    upsert(sessionId, rec) {
      const list = plans.get(sessionId) ?? [];
      const idx = list.findIndex((r) => r.promptId === rec.promptId);
      if (idx >= 0) list[idx] = { ...rec };
      else list.push({ ...rec });
      plans.set(sessionId, list);
    },
    get(sessionId, promptId) {
      return plans.get(sessionId)?.find((r) => r.promptId === promptId);
    },
    forget(sessionId) {
      plans.delete(sessionId);
      origins.delete(sessionId);
    },
  };
  return { store, plans, origins };
}

describe('Manager 计划记录与 planHandoff 状态/置顶联动', () => {
  let dir: string;
  let now = 10_000;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-plan-mgr-'));
    now = 10_000;
  });
  afterEach(async () => {
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setupFull(initialPrompts: PendingPrompt[] = []) {
    const stateStore = stores.track(new StateStore(path.join(dir, 'state.json')));
    const sessionStore = new SessionStore({ state: stateStore, enginesFile: path.join(dir, 'session-engines.json') });
    const dots = new DotState(stateStore);
    const pins = new Pins(stateStore, { now: () => now, hasStatus: (id) => dots.dot(id) !== null });
    const planMem = createPlanStore();
    const origSetOrigin = sessionStore.setOrigin.bind(sessionStore);
    sessionStore.setOrigin = ((kind: any, newId: string, val: any) => {
      if (kind === 'plan') planMem.origins.set(newId, { ...val });
      origSetOrigin(kind, newId, val);
    }) as any;
    const broadcasts: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => broadcasts.push(msg) };
    const m = new Manager({
      dual: testDual(),
      dots,
      pins,
      plans: planMem.store,
      sessionStore,
      now: () => now,
      sessions: Object.assign(testSessions(dots), {
        findCwd: async () => dir, locate: async () => ({ file: path.join(dir, 's.jsonl') }),
      }),
    } as any);
    m.addClient(client);
    const anyM = m as any;
    let prompts = initialPrompts.slice();
    const fake = {
      sessionId: SID,
      cwd: dir,
      accountId: 'acc1',
      status: 'running',
      alive: true,
      interrupted: 0,
      config: { model: 'opus', effort: 'high', permissionMode: 'plan' },
      promptItems: () => prompts,
      queueItems: () => [] as any[],
      snapshot: () => ({ events: [] as any[], status: 'running' as const }),
      reply(pid: string) {
        const idx = prompts.findIndex((p) => p.id === pid);
        if (idx < 0) return false;
        prompts = prompts.filter((p) => p.id !== pid);
        // 模拟真实 runner.reply 同步触发 onPrompts
        anyM.emitPrompts(SID, prompts);
        return true;
      },
      interrupt() {
        fake.interrupted++;
        prompts = [];
        anyM.emitPrompts(SID, prompts);
      },
    };
    anyM.runners.set(SID, fake);
    anyM.cwdOf.set(SID, dir);
    const sent: any[] = [];
    anyM.sendInternal = (...a: any[]) => sent.push(a);
    return { m, anyM, fake, dots, pins, planMem, broadcasts, client, sent, setPrompts: (next: PendingPrompt[]) => { prompts = next; } };
  }

  it('四种计划结局：pending → approved / revise→dropped / 消失→dropped；重启后首次 emit 不误判消失；forgetSession 清理', () => {
    const { m, anyM, planMem, client } = setupFull();
    const p1: PendingPrompt = { kind: 'plan', id: 'req_1', toolUseId: 'tu_1', at: 1, plan: '# P1' };
    const p2: PendingPrompt = { kind: 'plan', id: 'req_2', toolUseId: 'tu_2', at: 2, plan: '# P2' };
    const p3: PendingPrompt = { kind: 'plan', id: 'req_3', toolUseId: 'tu_3', at: 3, plan: '# P3' };

    // 1. 首次出现 plan → pending
    anyM.emitPrompts(SID, [p1]);
    expect(planMem.store.get(SID, 'req_1')).toEqual({ promptId: 'req_1', toolUseId: 'tu_1', status: 'pending', at: 10_000 });

    // 2. approve → approved（同步 emitPrompts 空列表不会误覆盖为 dropped）
    now = 11_000;
    anyM.runners.get(SID).promptItems = () => [p1];
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'req_1', reply: { kind: 'approve' } });
    expect(planMem.store.get(SID, 'req_1')?.status).toBe('approved');

    // 3. revise → dropped
    now = 12_000;
    anyM.emitPrompts(SID, [p2]);
    expect(planMem.store.get(SID, 'req_2')?.status).toBe('pending');
    now = 13_000;
    anyM.runners.get(SID).promptItems = () => [p2];
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'req_2', reply: { kind: 'revise', feedback: '改一下' } });
    expect(planMem.store.get(SID, 'req_2')?.status).toBe('dropped');

    // 4. 未经回复直接消失 → dropped
    now = 14_000;
    anyM.emitPrompts(SID, [p3]);
    expect(planMem.store.get(SID, 'req_3')?.status).toBe('pending');
    now = 15_000;
    anyM.emitPrompts(SID, []);
    expect(planMem.store.get(SID, 'req_3')?.status).toBe('dropped');

    // 5. 模拟服务重启（清空 lastPlanIds）：已有 pending 记录在首次空 emit 时不会被判 dropped
    planMem.store.upsert(SID, { promptId: 'req_restart', toolUseId: 'tu_r', status: 'pending', at: 16_000 });
    anyM.lastPlanIds.clear();
    anyM.emitPrompts(SID, []);
    expect(planMem.store.get(SID, 'req_restart')?.status).toBe('pending');

    // 6. forgetSession 清空 plans
    m.forgetSession(SID);
    expect(planMem.plans.has(SID)).toBe(false);
  });

  it('planHandoff：写 handoff+planOrigins、清 inflight、不出蓝点、移出自动置顶、新会话 autoPin', async () => {
    const planPrompt: PendingPrompt = { kind: 'plan', id: 'req_h', toolUseId: 'tu_plan_h', at: 1, plan: '# 计划内容' };
    const { m, anyM, fake, dots, pins, planMem, broadcasts } = setupFull([planPrompt]);

    // 原会话执行中 + 橙点 → 自动置顶，且有 inflight
    setTestRunning(dots, SID, true);
    dots.markInflight(SID, dir, 'waiting-user');
    anyM.emitPrompts(SID, [planPrompt]);
    expect(dots.dot(SID)).toBe('attention');
    expect(pins.kind(SID)).toBe('auto');

    broadcasts.length = 0;
    const { sessionId: newId } = await m.planHandoff(SID, 'req_h');

    // 计划记录与来源
    expect(planMem.store.get(SID, 'req_h')).toMatchObject({
      promptId: 'req_h',
      toolUseId: 'tu_plan_h',
      status: 'handoff',
      handoffTo: newId,
    });
    expect(planMem.origins.get(newId)).toEqual({ sessionId: SID, toolUseId: 'tu_plan_h' });

    // 清 inflight；原会话移出自动置顶；新会话自动置顶；广播侧栏与列表刷新
    expect(dots.getInflight(SID)).toBeNull();
    expect(pins.kind(SID)).toBeNull();
    expect(pins.kind(newId)).toBe('auto');
    m.changes.flush();
    expect(broadcasts.filter(b => b.t === 'sessions.changed')).toMatchObject([
      { dirs: [dir], scopes: ['pins'] },
    ]);

    // 模拟原会话中断后的回合结束（无订阅者）：不出现蓝点，也不重新自动置顶
    setTestRunning(dots, SID, false);
    anyM.onRunnerTurnEnd(SID, fake, dir, { ok: false, interrupted: true, compactedInTurn: false, compactRequestedInTurn: false });
    expect(dots.dot(SID)).toBeNull();
    expect(pins.kind(SID)).toBeNull();
    pins.dispose();
  });

  it('planHandoff：原会话为手动置顶时保留手动置顶', async () => {
    const planPrompt: PendingPrompt = { kind: 'plan', id: 'req_m', toolUseId: 'tu_m', at: 1, plan: '# 计划' };
    const { m, anyM, dots, pins } = setupFull([planPrompt]);
    pins.pin(SID, dir);
    setTestRunning(dots, SID, true);
    anyM.emitPrompts(SID, [planPrompt]);
    expect(pins.kind(SID)).toBe('manual');

    await m.planHandoff(SID, 'req_m');
    expect(pins.kind(SID)).toBe('manual');
    pins.dispose();
  });

  it('planHandoff / fork：源会话为 Skill 阶段会话时继承登记且不 autoPin，planHandoff 切指针而 fork 不切', async () => {
    const stateStore = stores.track(new StateStore(path.join(dir, 'state-stage.json')));
    const mark = { target: 'skill:cosyee:ui-design', stage: 'struct' as const };
    stateStore.setSkillOptSession(SID, mark);
    const dots = new DotState(stateStore);
    const pins = new Pins(stateStore, {
      now: () => now,
      hasStatus: (id) => dots.dot(id) !== null,
      isPeer: (id) => !!stateStore.getSkillOptSession(id),
    });
    const planMem = createPlanStore();
    const order: string[] = [];
    const continued: Array<{ from: string; to: string; mark: typeof mark; cwd: string }> = [];
    const forkedId = '99999999-9999-4999-8999-999999999999';
    const m = new Manager({
      dual: testDual(),
      dots,
      store: stateStore,
      sessionStore: new SessionStore({ state: stateStore, enginesFile: path.join(dir, 'session-engines.json') }),
      pins,
      plans: planMem.store,
      evolve: {
        onStageSessionContinued: (from: string, to: string, mk: typeof mark, cwd: string) => {
          order.push('continued');
          continued.push({ from, to, mark: mk, cwd });
          return true;
        },
      } as any,
      now: () => now,
      sessions: {
        findCwd: async () => dir,
        locate: async () => ({ file: path.join(dir, 's.jsonl') }),
      } as any,
      transcriptWrites: {
        fork: async () => ({ sessionId: forkedId }),
      } as any,
    } as any);
    const anyM = m as any;
    const planPrompt: PendingPrompt = { kind: 'plan', id: 'req_stage', toolUseId: 'tu_s', at: 1, plan: '# 阶段计划' };
    let prompts = [planPrompt];
    const fake = {
      sessionId: SID,
      cwd: dir,
      accountId: 'acc1',
      status: 'running',
      alive: true,
      config: { model: 'opus', effort: 'high', permissionMode: 'plan' },
      promptItems: () => prompts,
      interrupt() {
        order.push('interrupt');
        prompts = [];
      },
    };
    anyM.runners.set(SID, fake);
    anyM.cwdOf.set(SID, dir);
    anyM.sendInternal = () => {};

    const { sessionId: newId } = await m.planHandoff(SID, 'req_stage');
    expect(stateStore.getSkillOptSession(newId)).toEqual(mark);
    expect(pins.kind(newId)).toBeNull();
    expect(continued).toEqual([{ from: SID, to: newId, mark, cwd: dir }]);
    expect(order).toEqual(['continued', 'interrupt']);

    // fork 同样继承阶段登记且不 autoPin，但不切阶段指针
    const forkRes = await m.fork(SID, dir);
    expect(forkRes.sessionId).toBe(forkedId);
    expect(stateStore.getSkillOptSession(forkedId)).toEqual(mark);
    expect(pins.kind(forkedId)).toBeNull();
    expect(continued).toHaveLength(1);
    pins.dispose();
  });

  it('置顶占位透出 plan / planHandoffs / planFrom / persistent，为空时不带字段', async () => {
    const stateStore = stores.track(new StateStore(path.join(dir, 'state-sess.json')));
    const dots = new DotState(stateStore);
    const sessions = testSessions(dots, {
      pins: runningPins(dir, SID, '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'),
      isDeleted: () => false,
      pinKind: () => null,
      planOf: (id) =>
        id === SID
          ? {
              plan: { status: 'handoff', toolUseId: 'tu_1', handoffTo: '22222222-2222-4222-8222-222222222222', at: 100 },
              planHandoffs: [{ toolUseId: 'tu_1', to: '22222222-2222-4222-8222-222222222222' }],
            }
          : id === '33333333-3333-4333-8333-333333333333'
            ? { origin: { sessionId: SID, kind: 'handoff' as const } }
            : null,
      persistentOf: (id) => (id === SID ? 2 : 0),
    });

    onTestFinished(() => sessions.transcripts.titles.close());
    vi.spyOn(sessions, 'locate').mockResolvedValue(null);
    const rows = await sessions.pins();
    const withPlan = rows[0]!;
    expect(withPlan.plan).toEqual({ status: 'handoff', toolUseId: 'tu_1', handoffTo: '22222222-2222-4222-8222-222222222222', at: 100 });
    expect(withPlan.planHandoffs).toEqual([{ toolUseId: 'tu_1', to: '22222222-2222-4222-8222-222222222222' }]);
    expect(withPlan.planFrom).toBeUndefined();
    expect(withPlan.persistent).toBe(2);

    const other = rows[1]!;
    expect('plan' in other).toBe(false);
    expect('planHandoffs' in other).toBe(false);
    expect('planFrom' in other).toBe(false);
    expect('persistent' in other).toBe(false);
    expect(withPlan.origin).toBeUndefined();
    expect(rows[2]!.origin).toEqual({ sessionId: SID, kind: 'handoff' });
  });

  it('订阅快照在 waiting 有值时补发 t:"waiting"', async () => {
    const { anyM, pins } = setupFull();
    const detail = { delegates: 2, awaited: 1, queued: 0 };
    anyM.waitingOf.set(SID, detail);

    const received: ServerMsg[] = [];
    const subClient = { send: (msg: ServerMsg) => received.push(msg) };
    await anyM.subscribe(subClient, SID);

    expect(received).toContainEqual({ t: 'status', sessionId: SID, status: 'running' });
    expect(received).toContainEqual({ t: 'waiting', sessionId: SID, waiting: detail });
    pins.dispose();
  });

  it('onPlanAutoApproved 写入 auto: true，StateStore 持久化重载后保留 auto', async () => {
    const { anyM, planMem, pins } = setupFull();
    const p1: PendingPrompt = { kind: 'plan', id: 'req_auto', toolUseId: 'tu_auto', at: 1, plan: '# 自动批准计划' };
    anyM.emitPrompts(SID, [p1]);
    now = 12_000;
    anyM.recordPlanAutoApproved(SID, 'req_auto', 'tu_auto');
    expect(planMem.store.get(SID, 'req_auto')).toEqual({
      promptId: 'req_auto',
      toolUseId: 'tu_auto',
      status: 'approved',
      auto: true,
      at: 12_000,
    });

    const stateFile = path.join(dir, 'legacy', 'state-auto.json');
    fs.mkdirSync(path.dirname(stateFile));
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        plans: {
          [SID]: [{ promptId: 'req_auto', toolUseId: 'tu_auto', status: 'approved', auto: true, at: 12_000 }],
        },
      }),
    );
    const st = stores.track(new StateStore(stateFile));
    expect(st.state.plans[SID]).toEqual([
      { promptId: 'req_auto', toolUseId: 'tu_auto', status: 'approved', auto: true, at: 12_000 },
    ]);
    pins.dispose();
  });
});
