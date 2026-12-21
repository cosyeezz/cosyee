import { expect, it, vi } from 'vitest';
import type { EngineSession } from '../engine/contract.js';
import { Storage } from '../storage/index.js';
import { Sessions } from './index.js';

const identity = { sessionId: 'S', projectId: 'p', userId: 'u', manager: 'm' };
const config = { account: { machine: 'local', type: 'mock', accountId: 'a' }, cwd: '/mock', model: 'm', effort: 'low', permissionMode: 'plan', promptRef: 'v1' };
const native = { kind: 'thread', id: 'native' };
const change = { sessionId: 'S', expected: 1, target: { ...config, account: { ...config.account, machine: 'other' } },
  native: { ...native, id: 'other' }, safe: true, turnId: 't1', reason: 'move' };

it('creates main and children without startup; relations are typed, immutable and paged', async () => {
  const db = new Storage('instance');
  try {
    const session = vi.fn(), get = vi.fn();
    const s = new Sessions(db, { registry: { session }, legacy: { has: () => false, get } });
    s.create(identity, config);
    for (const kind of ['delegate', 'independent'] as const) {
      s.create({ ...identity, sessionId: kind }, config, { parentId: 'S', kind });
      expect(s.relation(kind)).toEqual({ parentId: 'S', childId: kind, kind });
    }
    expect(s.children('S', '', 1)).toEqual([s.relation('delegate')]);
    expect(s.children('S', 'delegate')).toEqual([s.relation('independent')]);
    expect(() => s.create({ ...identity, sessionId: 'x' }, config, { parentId: 'missing', kind: 'delegate' })).toThrow();
    expect(() => s.get('x')).toThrow();
    expect((await s.summary('S')).engine).toBeNull();
    expect(session).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
    s.archive('S');
    expect(() => s.bind('S', native)).toThrow();
  } finally { db.close(); }
});

it('tracks activity independently of title and lifecycle; deleted sessions are read-only', () => {
  const db = new Storage('instance');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  try {
    const s = new Sessions(db);
    s.create({ ...identity, title: 'draft' }, config);
    expect(s.get('S')).toMatchObject({ title: 'draft', status: 'normal', lastActiveAt: 100 });
    for (const kind of ['branch', 'handoff', 'reference'] as const) {
      s.create({ ...identity, sessionId: kind }, config, { parentId: 'S', kind });
      expect(s.relation(kind)?.kind).toBe(kind);
    }
    clock.mockReturnValue(200); s.touch('S');
    clock.mockReturnValue(300); s.rename('S', 'final'); s.archive('S');
    expect(s.get('S')).toMatchObject({ title: 'final', status: 'archived', lastActiveAt: 200, updatedAt: 300 });
    s.delete('S');
    expect(s.get('S').status).toBe('deleted');
    for (const write of [() => s.rename('S', 'x'), () => s.touch('S'), () => s.archive('S'), () => s.delete('S'),
      () => s.bind('S', native), () => s.create({ ...identity, sessionId: 'x' }, config, { parentId: 'S', kind: 'branch' })]) {
      expect(write).toThrow();
    }
    s.bind('branch', native); s.delete('branch');
    expect(() => s.begin({ ...change, sessionId: 'branch' })).toThrow();
  } finally { clock.mockRestore(); db.close(); }
});

it('reads by application ID and machine without sending, joins only requested projections', async () => {
  const db = new Storage('instance');
  try {
    const send = vi.fn(), warm = vi.fn(), context = vi.fn();
    const session = vi.fn(async () => ({ send, warm, state: () => ({ queue: [], turn: null }),
      info: async () => ({ sessionId: 'S', account: config.account, cwd: config.cwd, model: config.model }) } as unknown as EngineSession));
    const s = new Sessions(db, { registry: { session }, mailbox: () => 2, delegate: () => 3, permissions: () => 'plan', context });
    s.create(identity, config); s.bind('S', native);
    expect(() => s.bind('S', native)).toThrow();
    expect(await s.summary('S', ['engine', 'mailbox', 'delegate', 'permissions'])).toMatchObject({
      engine: { queue: [] }, mailbox: 2, delegate: 3, permissions: 'plan' });
    expect(session).toHaveBeenCalledWith('S', 'local');
    for (const fn of [warm, send, context]) expect(fn).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('rejects a summary when a handoff begins during projection', async () => {
  const db = new Storage('instance');
  try {
    const s = new Sessions(db, { context: async () => 'context' });
    s.create(identity, config); s.bind('S', native);
    const pending = s.summary('S', ['context']);
    const token = s.begin(change);
    await expect(pending).rejects.toThrow(/binding changed/);
    expect(s.get('S').pending).toBe(token);
  } finally { db.close(); }
});

it.each(['cwd', 'model'])('rejects engine %s drift before reading state', async field => {
  const db = new Storage('instance');
  try {
    const state = vi.fn();
    const session = async () => ({ state, info: async () => ({ sessionId:'S', ...config, [field]:'other' }) } as unknown as EngineSession);
    const s = new Sessions(db, { registry: { session } });
    s.create(identity, config); s.bind('S', native);
    await expect(s.summary('S')).rejects.toThrow(/engine mismatch/);
    expect(state).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('projects explicit legacy bindings without fallback or runtime writes', async () => {
  const db = new Storage('instance');
  try {
    const legacy = { engine: 'future', nativeId: 'other-id' };
    const s = new Sessions(db, { legacy: { has: () => true, get: () => legacy } });
    s.create(identity, config);
    expect(await s.summary('S', ['legacy'])).toMatchObject({ legacy, binding: null });
  } finally { db.close(); }
});

it('persists handoff, rejects unsafe, stale, mismatched and replayed confirmations', () => {
  const db = new Storage('instance');
  try {
    const s = new Sessions(db);
    s.create(identity, config); s.bind('S', native);
    expect(() => s.begin({ ...change, safe: false })).toThrow();
    const old = s.begin(change);
    s.fail(old, 'offline');
    const handoffId = s.begin(change);
    const restore = db.backup(), copy = restore();
    try {
      const r = new Sessions(copy);
      expect(r.handoff(old)).toMatchObject({ failure: 'offline', turnId: 't1', endedAt: expect.any(Number) });
      const ack = { ...change, handoffId };
      for (const patch of [{ handoffId: old }, { expected: 2 }, { native }, { target: config }, { safe: false }, { sessionId: 'D' }]) {
        expect(() => r.confirm({ ...ack, ...patch })).toThrow();
        expect(r.get('S').binding).toEqual({ version: 1, native, config });
      }
      copy.sql(`CREATE TRIGGER interrupt BEFORE INSERT ON bindings BEGIN SELECT RAISE(ABORT,'disk fault'); END`).run();
      expect(() => r.confirm(ack)).toThrow('disk fault');
      expect(r.get('S')).toMatchObject({ binding: { version: 1 }, pending: handoffId });
      expect(r.handoff(handoffId).endedAt).toBeNull();
      copy.sql('DROP TRIGGER interrupt').run();
      r.confirm(ack);
      expect(r.get('S').binding).toEqual({ version: 2, native: change.native, config: change.target });
      expect(() => r.confirm(ack)).toThrow();
      expect(() => r.begin(change)).toThrow();
      expect(r.bindingHistory('S', 0, 1)).toEqual([{ version: 1, native, config, startedAt: expect.any(Number), endedAt: r.handoff(handoffId).endedAt }]);
      expect(r.bindingHistory('S', 1)).toMatchObject([{ version: 2, native: change.native, config: change.target, endedAt: null }]);
      expect(() => r.bindingHistory('S', 0, -1)).toThrow();
    } finally { copy.close(); }
  } finally { db.close(); }
});
