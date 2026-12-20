import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const ask: DriverEvent = { kind: 'request', data: { kind: 'question', requestId: 'live', at: 1, questions: [] } };
const native = { kind: 'fake', id: 'old-driver' };

it.each(['rememberRequests', 'saveFailedRequests', 'native', 'commit', 'send'])(
  '%s：旧句柄写回不能撤销另一连接已提交的换号', async path => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const notices: string[] = [];
    const f = fixture(true, { database, onEvent(_, event) {
      if (event.kind === 'notice' && event.data.code === 'INTERNAL') notices.push(event.data.message);
    } });
    let peer: InstanceType<typeof DatabaseSync> | undefined;
    try {
      const { registry } = f;
      const { store } = registry;
      const account = { type: f.type, machine: registry.machine, accountId: 'a' };
      expect(store.save({ sessionId: 's', kind: 'chat', account, cwd: f.cwd, model: 'one',
        revision: 0, createdAt: 1, lastActiveAt: 1 })).toBe(true);
      const s = await registry.session('s');
      const db = peer = new DatabaseSync(database);
      const read = () => JSON.parse(String(db.prepare("SELECT data FROM sessions WHERE id='s'").get()!.data)) as typeof s.record;
      let switched: typeof s.record | undefined;
      const switchAccount = () => {
        expect(s.record.account).toEqual(account);
        expect(read().account).toEqual(account);
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = db.prepare("UPDATE sessions SET data=json_set(data,'$.account.accountId','b') WHERE id='s'").run();
          expect(result.changes).toBe(1);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        const saved = read();
        expect(saved.account).toEqual({ ...account, accountId: 'b' });
        expect(store.get('s')).toEqual(saved);
        expect(s.record.account.accountId).toBe('a');
        switched = saved;
      };

      const { driver } = await registry.placement.driver(s.record.account);
      const start = driver.start.bind(driver);
      let emit!: (event: DriverEvent) => void;
      let starts = 0;
      let startedNative: unknown;
      driver.start = async (spec, callback) => {
        starts++;
        emit = callback;
        const live = await start(spec, callback);
        startedNative = live.native;
        if (path === 'commit') switchAccount();
        return live;
      };

      if (path !== 'commit') {
        await s.warm();
        expect(starts).toBe(1);
        expect(read().native).toEqual(startedNative);
      }
      if (path === 'saveFailedRequests') {
        // 开轮在提交时回滚，保留此前真实的待答；退出时再拒写一次，迫使 close 补存。
        emit(ask);
        expect(read().requests).toMatchObject([{ requestId: 'live' }]);
        db.exec(`
          CREATE TABLE parents(id INTEGER PRIMARY KEY);
          CREATE TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER reject_commit AFTER INSERT ON frames
          WHEN NEW.s='s' BEGIN INSERT INTO children VALUES(1); END;
        `);
        await s.send({ messageId: 'first', content: [{ type: 'text', text: 'first' }] });
        await nextTurn();
        expect(notices).toContainEqual(expect.stringContaining('开轮保存失败'));
        db.exec(`
          DROP TRIGGER reject_commit;
          CREATE TRIGGER reject_requests BEFORE UPDATE OF data ON sessions
          WHEN OLD.id='s' AND json_extract(NEW.data,'$.requests') <> json_extract(OLD.data,'$.requests')
          BEGIN SELECT RAISE(ABORT,'reject requests'); END;
        `);
        emit({ kind: 'exit', data: { reason: 'crashed' } });
        expect(s.current.requests[0]!.stale).toBeFalsy();
        expect(read().requests![0]!.stale).toBeFalsy();
        db.exec('DROP TRIGGER reject_requests');
      }
      if (path !== 'commit') switchAccount();

      let rejected = false;
      let failure: unknown;
      try {
        if (path === 'commit') await s.warm();
        else if (path === 'saveFailedRequests') await s.close();
        else if (path === 'native') emit({ kind: 'native', data: native });
        else if (path === 'send') await s.send({ messageId: 'old-send', content: [{ type: 'text', text: 'old-send' }] });
        else emit(ask);
      } catch (error) {
        rejected = true;
        failure = error;
      }
      await nextTurn();
      const after = read();
      expect(after.account).toEqual({ ...account, accountId: 'b' });
      expect(switched).toBeDefined();
      expect(after).toEqual(switched);
      expect(starts).toBe(1);
      expect(startedNative).toBeTruthy();
      expect(f.requests.map(r => r.messages.map(m => m.messageId))).toEqual(path === 'saveFailedRequests' ? [['first']] : []);
      if (path === 'send') {
        expect(rejected).toBe(true);
        expect(db.prepare('SELECT 1 FROM inputs WHERE s=? AND id=?').get('s', 'old-send')).toBeUndefined();
      }
      if (rejected) {
        expect(failure).toMatchObject({ code: expect.stringMatching(/^(SESSION_CLOSED|CONFLICT)$/) });
      } else if (path === 'saveFailedRequests') {
        expect(s.current.requests).toMatchObject([{ requestId: 'live', stale: true }]);
      } else if (path === 'rememberRequests') {
        expect(s.current.requests).toMatchObject([{ requestId: 'live' }]);
      } else {
        expect(s.record.native).toEqual(path === 'native' ? native : startedNative);
      }
    } finally {
      try { await f.dispose(); } finally { peer?.close(); }
    }
  },
);

it.each(['换号', '仅更新非绑定字段'])(
  'rewind.apply 等待驱动期间另一连接%s', async change => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const f = fixture(true, { database });
    let peer: InstanceType<typeof DatabaseSync> | undefined;
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let pending: Promise<unknown> | undefined;
    try {
      const { registry } = f;
      const { store } = registry;
      const account = { type: f.type, machine: registry.machine, accountId: 'a' };
      expect(store.save({ sessionId: 's', kind: 'chat', account, cwd: f.cwd, model: 'one',
        revision: 0, createdAt: 1, lastActiveAt: 1 })).toBe(true);
      const s = await registry.session('s');
      const db = peer = new DatabaseSync(database);
      const row = () => db.prepare("SELECT * FROM sessions WHERE id='s'").get()!;
      const read = () => JSON.parse(String(row().data)) as typeof s.record;
      const history = () => ({
        turns: db.prepare("SELECT * FROM turns WHERE s='s' ORDER BY rowid").all(),
        frames: db.prepare("SELECT * FROM frames WHERE s='s' ORDER BY n").all(),
        usages: db.prepare("SELECT * FROM usages WHERE s='s' ORDER BY rowid").all(),
      });
      const { driver } = await registry.placement.driver(account);
      const start = driver.start.bind(driver);
      const rewound = { kind: 'fake', id: 'rewound' };
      driver.start = async (spec, callback) => {
        const live = await start(spec, callback);
        live.rewind = async () => {
          enter();
          await resume;
          return rewound;
        };
        return live;
      };
      for (const messageId of ['one', 'two']) {
        await s.send({ messageId, content: [{ type: 'text', text: messageId }] });
        await nextTurn();
      }
      const before = history();
      const ids = before.turns.map(turn => turn.id);
      expect(ids).toHaveLength(2);
      expect(before.frames.map(frame => frame.t)).toEqual(ids);
      expect(before.usages.map(usage => usage.t)).toEqual(ids);
      const original = read();
      expect(original.account).toEqual(account);
      expect(original.native).toBeTruthy();
      expect(original.native).not.toEqual(rewound);
      expect(s.record.native).toEqual(original.native);

      pending = s.invoke('rewind', 'apply', { messageId: 'two' });
      await Promise.race([entered, pending.then(() => { throw new Error('未等待驱动回退'); })]);
      expect(history()).toEqual(before);
      const switched = change === '换号';
      const lastActiveAt = original.lastActiveAt + 1000;
      const update = switched
        ? db.prepare("UPDATE sessions SET data=json_set(data,'$.account.accountId','b') WHERE id='s'").run()
        : db.prepare("UPDATE sessions SET data=json_set(data,'$.lastActiveAt',?,'$.title','peer') WHERE id='s'").run(lastActiveAt);
      expect(update.changes).toBe(1);
      const latest = row();
      const saved = read();
      expect(saved).toEqual(switched ? { ...original, account: { ...account, accountId: 'b' } }
        : { ...original, lastActiveAt, title: 'peer' });
      expect(store.get('s')).toEqual(saved);
      expect(s.record.account).toEqual(account);
      release();
      if (switched) {
        await expect(pending).rejects.toMatchObject({
          code: 'SESSION_CLOSED', message: expect.stringMatching(/绑定.*(变|改|切换)|换号/),
        });
        expect(row()).toEqual(latest);
        expect(s.record.native).toEqual(original.native);
        expect(history()).toEqual(before);
      } else {
        await expect(pending).resolves.toEqual({ prefill: [{ type: 'text', text: 'two' }] });
        expect(read()).toEqual({ ...saved, native: rewound });
        expect(s.record.native).toEqual(rewound);
        expect(history()).toEqual({
          turns: before.turns.slice(0, 1), frames: before.frames.slice(0, 1), usages: before.usages.slice(0, 1),
        });
      }
    } finally {
      release();
      await pending?.catch(() => {});
      try { await f.dispose(); } finally { peer?.close(); }
    }
  },
);
