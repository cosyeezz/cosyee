import { setTestRunning } from './session/sessionFixture.js';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { appendHandoff, HANDOFF_BLOCK, planHandoffMessage, stripHandoff, type PendingPrompt, type ServerMsg } from '@cosyee/shared';
import { Manager, type PlanStore } from './claude/manager.js';
import { createHandler, type HttpDeps } from './http.js';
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

describe('旧版计划审批 HTTP', () => {
  it('有效的旧客户端请求返回 410，不进入协调器', async () => {
    const run = vi.fn();
    const handle = createHandler({ port: () => 8080, manager: { coordinator: { run } } } as unknown as HttpDeps);
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ promptId: 'p1', account: 'acc2' }))]), {
      method: 'POST', url: `/api/sessions/${SID}/plan-handoff`,
      headers: { host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    expect(res.writeHead).toHaveBeenCalledWith(410, expect.anything());
    expect(res.end).toHaveBeenCalledWith(JSON.stringify({ error: '旧版计划审批已停用，请在管家中重新分析' }));
    expect(run).not.toHaveBeenCalled();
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

  it('迟到快照与回复均不能创建或改写历史，显式删除会话仍清理', () => {
    const p: PendingPrompt = { kind: 'plan', id: 'req_1', at: 1, plan: '# P1' };
    const { m, anyM, planMem, fake, client, pins } = setupFull([p]);
    const saved = { promptId: p.id, status: 'pending' as const, at: 1 };
    planMem.store.upsert(SID, { ...saved });
    const write = vi.spyOn(planMem.store, 'upsert');
    anyM.emitPrompts(SID, [p, { ...p, id: 'late' }]);
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: p.id, reply: { kind: 'approve' } });
    anyM.emitPrompts(SID, []);
    expect(write).not.toHaveBeenCalled();
    expect(planMem.store.get(SID, p.id)).toEqual(saved);
    expect(fake.promptItems()).toEqual([p]);
    anyM.runners.delete(SID);
    m.forgetSession(SID);
    expect(planMem.plans.has(SID)).toBe(false);
    pins.dispose();
  });

  it('手动和异步迟到的协调器交接都拒绝，不改变历史、原会话或普通问题', async () => {
    const plan: PendingPrompt = { kind: 'plan', id: 'p1', at: 1, plan: '# 计划' };
    const question: PendingPrompt = { kind: 'question', id: 'q1', at: 2, questions: [] };
    const { m, fake, dots, pins, planMem, broadcasts, sent, setPrompts } = setupFull([plan]);
    onTestFinished(() => pins.dispose());
    setTestRunning(dots, SID, true);
    dots.markInflight(SID, dir, 'waiting-user');
    pins.pin(SID, dir);
    const record = { promptId: plan.id, status: 'pending' as const, at: 1 };
    planMem.store.upsert(SID, record);
    const inflight = dots.getInflight(SID);
    broadcasts.length = 0;
    const cmd = { type: 'handoff' as const, sessionId: SID, promptId: plan.id, account: 'acc2' };
    await expect(m.coordinator.run(cmd, { by: 'user' })).rejects.toMatchObject({ status: 410 });
    const late = Promise.resolve().then(() => m.coordinator.run(cmd, { by: 'system', reason: 'recovery' }));
    setPrompts([question]);
    await expect(late).rejects.toMatchObject({ status: 410 });
    await expect(m.planHandoff(SID, question.id)).rejects.toMatchObject({ status: 410 });
    expect(fake.promptItems()).toEqual([question]);
    expect(fake.interrupted).toBe(0);
    expect(planMem.store.get(SID, plan.id)).toEqual(record);
    expect(planMem.origins.size).toBe(0);
    expect(dots.getInflight(SID)).toEqual(inflight);
    expect(pins.kind(SID)).toBe('manual');
    expect(broadcasts).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('Skill 阶段会话拒绝旧计划交接，普通 fork 仍继承登记但不切指针', async () => {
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

    await expect(m.planHandoff(SID, 'req_stage')).rejects.toMatchObject({ status: 410 });
    expect(stateStore.getSkillOptSession(SID)).toEqual(mark);
    expect(continued).toEqual([]);
    expect(order).toEqual([]);
    prompts = [];

    // fork 同样继承阶段登记且不 autoPin，但不切阶段指针
    const forkRes = await m.fork(SID, dir);
    expect(forkRes.sessionId).toBe(forkedId);
    expect(stateStore.getSkillOptSession(forkedId)).toEqual(mark);
    expect(pins.kind(forkedId)).toBeNull();
    expect(continued).toHaveLength(0);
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

  it('历史自动批准记录仍可从 StateStore 重载', () => {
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
  });
});
