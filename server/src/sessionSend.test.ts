// Manager.entries.session（session_send 接收侧）：mode 映射、目标不存在、按 msgId 幂等、本机新建来源。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';
import { Manager } from './claude/manager.js';
import { SessionStore } from './session/store.js';
import { testSessionPorts, testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { testDual } from './engine/testing/testDual.js';

const TO = '33333333-3333-4333-8333-333333333333';

describe('Manager.entries.session', () => {
  let dir: string;
  let manager: Manager;
  let dual: ReturnType<typeof testDual>;
  let sent: Array<{ id: string; cwd: string; text: string; opts: Record<string, unknown> }>;
  const peerSet = vi.fn(() => true);
  const stores = new TestStores();

  function newStore(name: string): StateStore {
    const store = stores.track(new StateStore(path.join(dir, name, 'state.json')));
    void store.accountDb;
    return store;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sessionsend-'));
    stubFixtureHome(dir);
    const baseStore = newStore('base');
    const baseSessionStore = new SessionStore({ state: baseStore, enginesFile: path.join(dir, 'base', 'session-engines.json') });
    vi.spyOn(baseSessionStore, 'setPeer').mockImplementation(peerSet);
    const dots = new DotState(baseStore);
    const sessions = testSessions(dots);
    vi.spyOn(sessions, 'findCwd').mockImplementation(async (id: string) => (id === TO ? dir : null));
    dual = testDual({ database: path.join(dir, 'engine.sqlite') });
    manager = new Manager({
      dual,
      deferRecover: true,
      dots,
      sessions,
      claudePath: 'node',
      sessionStore: baseSessionStore,
      retryPollMs: 0,
    });
  });

  for (const hold of ['compact', 'restart', 'handoff', 'switch', 'env', 'imported', 'binding'] as const) {
    it.each([
      { by: 'user' }, { by: 'tool', sessionId: randomUUID() }, { by: 'schedule', jobId: randomUUID() },
      { by: 'peer', machine: 'remote' }, { by: 'system', reason: 'delegate-result' },
      { by: 'system', reason: 'notification' }, { by: 'system', reason: 'restart' },
    ] as const)(`${hold} 暂扣：%j 受理和重放不越过原件`, async trigger => {
      const { mailbox } = dual.local;
      const id = randomUUID();
      const external = trigger.by !== 'user';
      const text = external ? '/compact 外部正文' : '普通消息';
      const itemOnly = hold === 'binding' || hold === 'imported';
      const head = randomUUID();
      if (itemOnly) {
        dual.local.store.enqueue(TO, { messageId: head, mode: 'queue', at: 1, content: [{ type: 'text', text: '原件' }],
          state: 'held', heldReason: 'restart', meta: { holdReasons: [hold] } });
      } else await mailbox.hold(TO, hold);
      const send = () => manager.coordinator.run({ type: 'send', sessionId: TO, message: {
        messageId: id, external, text, mode: 'later', source: external ? trigger.by === 'peer' ? 'peer' : 'system' : undefined,
      } }, trigger);
      expect(await send()).toMatchObject({ status: 'done', accepted: {
        messageId: id, duplicate: false, ...(!itemOnly && { held: expect.arrayContaining([hold]) }),
      } });
      expect(await send()).toMatchObject({ status: 'done', accepted: { messageId: id, duplicate: true } });
      const held = { state: 'held', heldReasons: expect.arrayContaining([hold]) };
      if (hold === 'imported' && trigger.by === 'user') {
        // 首次用户输入是导入队列的显式恢复信号，外部通知不能代替它。
        expect(mailbox.entries(TO)).toMatchObject([{ id: head, state: 'pending' }, { id, text, state: 'pending' }]);
        return;
      }
      expect(mailbox.entries(TO)).toMatchObject(itemOnly
        ? [{ id: head, ...held }, { id, text, state: 'pending' }]
        : [{ id, text, ...held }]);
      expect(dual.hasOwner(TO)).toBe(false);
    });
  }

  function captureSend() {
    sent = [];
    vi.spyOn(manager as unknown as { sendInternal: (...a: unknown[]) => void }, 'sendInternal').mockImplementation(
      (...a: unknown[]) => {
        sent.push({ id: a[0] as string, cwd: a[1] as string, text: a[2] as string, opts: a[4] as Record<string, unknown> });
      },
    );
  }

  afterEach(async () => {
    try { await dual.dispose(); await stores.close(); } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('steer → next、queue → later，source 为 peer，isNew 为 false', async () => {
    captureSend();
    const a = randomUUID();
    const b = randomUUID();
    expect(await manager.entries.session({ toId: TO, text: 'x', msgId: a, mode: 'next' })).toBe('ok');
    expect(await manager.entries.session({ toId: TO, text: 'y', msgId: b, mode: 'later' })).toBe('ok');
    expect(sent.map((s) => s.opts)).toEqual([
      { isNew: false, msgId: a, mode: 'next', source: 'peer', external: 'session', trigger: { by: 'system', reason: 'notification' } },
      { isNew: false, msgId: b, mode: 'later', source: 'peer', external: 'session', trigger: { by: 'system', reason: 'notification' } },
    ]);
    expect(sent[0].cwd).toBe(dir);
    expect(peerSet).not.toHaveBeenCalled();
  });

  it('已知目录和配置时，投递前只核对一次同号受理', async () => {
    captureSend();
    manager['cwdOf'].set(TO, dir);
    manager['sessionStore'].setConfig(TO, { model: 'sonnet', effort: 'low' });
    const state = vi.spyOn(dual.local.mailbox, 'messageState');
    expect(await manager.entries.session({ toId: TO, text: 'x', msgId: randomUUID(), mode: 'later' })).toBe('ok');
    expect(state).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(1);
  });

  it('会话间投递使用已登记目录，不在受理路径同步重复检查目录', async () => {
    manager['cwdOf'].set(TO, dir);
    manager['sessionStore'].setConfig(TO, { model: 'sonnet', effort: 'low' });
    const stat = vi.spyOn(fs, 'statSync');
    const msgId = randomUUID();
    expect(await manager.entries.session({ toId: TO, text: 'x', msgId, mode: 'later' })).toBe('ok');
    expect(stat).not.toHaveBeenCalledWith(dir);
    expect(dual.local.mailbox.queue(TO).map(item => item.id)).toEqual([msgId]);
  });

  it.each(['先后', '并发'])('同一 msgId %s重复投递只发一次', async order => {
    const id = randomUUID();
    const { mailbox, store } = dual.local;
    const accept = vi.spyOn(mailbox, 'accept');
    const send = () => manager.entries.session({ toId: TO, text: 'x', msgId: id, mode: 'next' });
    const results = order === '并发' ? await Promise.all([send(), send()]) : [await send(), await send()];
    expect(results).toEqual(['ok', 'ok']);
    expect(accept).toHaveBeenCalledOnce();
    expect(await accept.mock.results[0]!.value).toEqual({ messageId: id, duplicate: false });
    expect(store.pending(TO, true).map(item => item.messageId)).toEqual([id]);
    expect(mailbox.queue(TO)).toHaveLength(1);
    // 第二次投递已由 messageState 拦下；再用同一原件验证受理事务自身也拒绝重复写入。
    expect(await mailbox.accept(...accept.mock.calls[0]!)).toEqual({ messageId: id, duplicate: true });
    expect(store.pending(TO, true).map(item => item.messageId)).toEqual([id]);
  });

  it('目标会话不存在返回 not_found', async () => {
    captureSend();
    const res = await manager.entries.session({
      toId: '44444444-4444-4444-8444-444444444444',
      text: 'x',
      msgId: randomUUID(),
      mode: 'next',
    });
    expect(res).toBe('not_found');
    expect(sent).toHaveLength(0);
    expect(await manager.sessionExists('44444444-4444-4444-8444-444444444444')).toBe(false);
    expect(await manager.sessionExists(TO)).toBe(true);
  });

  it('createCwd 存在 → 按新会话发送，通知外层新会话', async () => {
    const created: Array<[string, string]> = [];
    const setSendOrigin = vi.fn();
    const createStore = newStore('create');
    const createSessionStore = new SessionStore({ state: createStore, enginesFile: path.join(dir, 'create', 'session-engines.json') });
    const origSetOrigin = createSessionStore.setOrigin.bind(createSessionStore);
    vi.spyOn(createSessionStore, 'setOrigin').mockImplementation(((kind: any, id: string, val: any) => {
      if (kind === 'send') setSendOrigin(id, val);
      origSetOrigin(kind, id, val);
    }) as any);
    const dots2 = new DotState(createStore);
    manager = new Manager({
      dual: testDual(),
      dots: dots2,
      ...testSessionPorts(dots2),
      claudePath: 'node',
      sessionStore: createSessionStore,
      plans: { upsert: () => {}, get: () => undefined, forget: () => {} },
      onSessionCreated: (id, cwd) => {
        expect(setSendOrigin).toHaveBeenCalledWith(id, TO);
        created.push([id, cwd]);
      },
    });
    captureSend();
    const id = '55555555-5555-4555-8555-555555555555';
    const res = await manager.entries.session({ toId: id, text: 'x', msgId: randomUUID(), mode: 'next', createCwd: dir, sendFrom: TO });
    expect(res).toBe('ok');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id, cwd: dir });
    expect((sent[0].opts as { isNew: boolean }).isNew).toBe(true);
    expect(createSessionStore.setOrigin).toHaveBeenCalledOnce();
    expect(createSessionStore.setOrigin).toHaveBeenCalledWith('send', id, TO);
    expect(created).toEqual([[id, dir]]);
  });

  it('createCwd 不可用返回 bad_cwd，不建会话', async () => {
    captureSend();
    const res = await manager.entries.session({
      toId: '66666666-6666-4666-8666-666666666666',
      text: 'x',
      msgId: randomUUID(),
      mode: 'next',
      createCwd: path.join(dir, 'not-exist'),
    });
    expect(res).toBe('bad_cwd');
    expect(sent).toHaveLength(0);
  });

  it('cwdOfSession：内存没有时查磁盘记录，非法 id 返回 null', async () => {
    expect(await manager.cwdOfSession(TO)).toBe(dir);
    expect(await manager.cwdOfSession('../x')).toBeNull();
    expect(await manager.cwdOfSession('77777777-7777-4777-8777-777777777777')).toBeNull();
  });

  it('源会话已登记为 Skill 阶段会话时，send 新建继承登记并切阶段指针，且在 onSessionCreated 之前生效', async () => {
    const store2 = newStore('stage-send');
    const mark = { target: 'skill:cosyee:ui-design', stage: 'struct' as const };
    store2.setSkillOptSession(TO, mark);
    const dots2 = new DotState(store2);
    const onStageSessionContinued = vi.fn(() => true);
    const addedWorkspaces: string[] = [];
    const mgr = new Manager({
      dual: testDual(),
      dots: dots2,
      store: store2,
      ...testSessionPorts(dots2),
      claudePath: 'node',
      plans: { upsert: () => {}, get: () => undefined, forget: () => {} },
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'stage-send', 'session-engines.json') }),
      evolve: { onStageSessionContinued } as any,
      onSessionCreated: (id, cwd) => {
        // 模拟 server.ts：已登记为阶段会话时跳过加入工作区
        if (store2.getSkillOptSession(id)) return;
        addedWorkspaces.push(cwd);
      },
    });
    vi.spyOn(mgr as unknown as { sendInternal: (...a: unknown[]) => void }, 'sendInternal').mockImplementation(() => {});

    const newId = '88888888-8888-4888-8888-888888888888';
    const res = await mgr.entries.session({
      toId: newId,
      text: '继续执行',
      msgId: randomUUID(),
      mode: 'next',
      createCwd: dir,
      sendFrom: TO,
    });
    expect(res).toBe('ok');
    expect(store2.getSkillOptSession(newId)).toEqual(mark);
    expect(onStageSessionContinued).toHaveBeenCalledWith(TO, newId, mark, dir);
    expect(addedWorkspaces).toEqual([]);
  });
});
