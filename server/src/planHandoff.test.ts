import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { stripHandoff, type ServerMsg } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { Pins } from './pins.js';
import { SessionStore } from './session/store.js';
import { runningPins, testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { testDual } from './engine/testing/testDual.js';

const SID = '11111111-1111-4111-8111-111111111111';

it('读取历史时去掉旧交接块，普通消息不变', () => {
  const block = '<plan-handoff>legacy</plan-handoff>';
  expect(stripHandoff(`a\n\n${block}\nb\n\n${block}`)).toBe('a\nb');
  expect(stripHandoff('普通消息')).toBe('普通消息');
});

describe('会话派生与状态快照', () => {
  const stores = new TestStores();
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-session-mgr-'));
  });
  afterEach(async () => {
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('Skill 阶段会话普通 fork 继承登记但不切指针、不自动置顶', async () => {
    const stateStore = stores.track(new StateStore(path.join(dir, 'state-stage.json')));
    const mark = { target: 'skill:cosyee:ui-design', stage: 'struct' as const };
    stateStore.setSkillOptSession(SID, mark);
    const dots = new DotState(stateStore);
    const pins = new Pins(stateStore, {
      hasStatus: (id) => dots.dot(id) !== null,
      isPeer: (id) => !!stateStore.getSkillOptSession(id),
    });
    onTestFinished(() => pins.dispose());
    const continued = vi.fn();
    const forkedId = '99999999-9999-4999-8999-999999999999';
    const m = new Manager({
      dual: testDual(), dots, store: stateStore,
      sessionStore: new SessionStore({ state: stateStore, enginesFile: path.join(dir, 'session-engines.json') }),
      pins,
      evolve: { onStageSessionContinued: continued },
      sessions: {
        findCwd: async () => dir,
        locate: async () => ({ file: path.join(dir, 's.jsonl') }),
      },
      transcriptWrites: { fork: async () => ({ sessionId: forkedId }) },
    } as any);
    m['cwdOf'].set(SID, dir);
    (m as any).runners.set(SID, {
      sessionId: SID, cwd: dir, accountId: 'acc1', status: 'running', alive: true,
      config: { model: 'opus', effort: 'high' }, promptItems: () => [],
    });
    const forkRes = await m.fork(SID, dir);
    expect(forkRes.sessionId).toBe(forkedId);
    expect(stateStore.getSkillOptSession(forkedId)).toEqual(mark);
    expect(pins.kind(forkedId)).toBeNull();
    expect(continued).not.toHaveBeenCalled();
  });

  it('置顶占位透出普通交接来源和常驻任务数，为空时不带字段', async () => {
    const stateStore = stores.track(new StateStore(path.join(dir, 'state-sess.json')));
    const dots = new DotState(stateStore);
    const target = '33333333-3333-4333-8333-333333333333';
    const sessions = testSessions(dots, {
      pins: runningPins(dir, SID, target),
      isDeleted: () => false,
      pinKind: () => null,
      originOf: id => id === target ? { sessionId: SID, kind: 'handoff' } : undefined,
      persistentOf: id => id === SID ? 2 : 0,
    });
    onTestFinished(() => sessions.transcripts.titles.close());
    vi.spyOn(sessions, 'locate').mockResolvedValue(null);
    const rows = await sessions.pins();
    expect(rows[0]!.persistent).toBe(2);
    expect(rows[0]!.origin).toBeUndefined();
    expect(rows[1]!).not.toHaveProperty('persistent');
    expect(rows[1]!.origin).toEqual({ sessionId: SID, kind: 'handoff' });
  });

  it('订阅快照在 waiting 有值时补发 t:"waiting"', async () => {
    const stateStore = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(stateStore);
    const m = new Manager({
      dual: testDual(), dots,
      sessionStore: new SessionStore({ state: stateStore, enginesFile: path.join(dir, 'session-engines.json') }),
      sessions: testSessions(dots),
    } as any);
    const detail = { delegates: 2, awaited: 1, queued: 0 };
    m['waitingOf'].set(SID, detail);
    (m as any).runners.set(SID, {
      sessionId: SID, cwd: dir, status: 'running', alive: true,
      config: { model: 'opus', effort: 'high' },
      promptItems: () => [], queueItems: () => [],
      snapshot: () => ({ events: [], status: 'running' }),
    });
    const received: ServerMsg[] = [];
    const subClient = { send: (msg: ServerMsg) => received.push(msg) };
    await m['subscribe'](subClient, SID);
    expect(received).toContainEqual({ t: 'status', sessionId: SID, status: 'running' });
    expect(received).toContainEqual({ t: 'waiting', sessionId: SID, waiting: detail });
  });
});
