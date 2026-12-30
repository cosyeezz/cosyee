import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { EngineMessage } from '@cosyee/shared';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { inputItem } from './persisted.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

it('旧请求仅供冷恢复核对，不生成待答、不自动答复、不阻塞新消息', async () => {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const f = fixture(true, { database });
  try {
    await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
    expect(f.registry.store.legacyDecision('s')).toBeUndefined();
    expect(f.registry.store.hasRetiredRequest('s')).toBe(false);
  } finally { await f.dispose(); }

  const db = new DatabaseSync(database);
  const retired = { kind: 'plan', requestId: 'old', at: 1, plan: '待审批' };
  const question = { kind: 'question', requestId: 'q', at: 2, questions: [] };
  try {
    db.prepare("UPDATE sessions SET data=json_set(data,'$.requests',json(?)) WHERE id='s'").run(JSON.stringify([retired, question]));
    db.exec(`CREATE TABLE legacy_recovery(s TEXT PRIMARY KEY, target TEXT, decision TEXT, evidence TEXT, token TEXT);
      INSERT INTO legacy_recovery VALUES('s','target','plan-hold','old','token'),('r','target','review','old','token')`);
  } finally { db.close(); }

  const g = fixture(true, { database });
  try {
    const store = g.registry.store;
    expect(store.legacyDecision('s')?.decision).toBe('plan-hold');
    expect(store.legacyDecision('r')?.decision).toBe('review');
    const turn = { turnId: 'probe', messageIds: ['probe'], startedAt: 1, startedBy: 'message' as const };
    expect(() => store.transaction(() => {
      store.start('s', turn);
      expect(store.legacyDecision('s')).toBeUndefined();
      throw new Error('撤销开轮');
    })).toThrow('撤销开轮');
    expect(store.legacyDecision('s')?.decision).toBe('plan-hold');
    store.start('r', turn, undefined, true);
    expect(store.legacyDecision('r')?.decision).toBe('review');
    expect(store.get('s')?.requests).toEqual([question]);
    expect(store.hasRetiredRequest('s')).toBe(true);
    const s = await g.registry.session('s');
    expect(s.state().requests).toEqual([{ ...question, stale: true }]);
    for (const kind of ['approve', 'revise']) {
      // @ts-expect-error 旧客户端的审批动作不再属于回复契约
      expect(await s.reply('q', { kind })).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(await s.reply('old', { kind: 'skip' })).toMatchObject({ ok: false });
    expect(g.requests).toEqual([]);
    expect(store.hasRetiredRequest('s')).toBe(true);
    await expect(s.send(msg('new'))).resolves.toMatchObject({ state: 'started' });
    expect(g.requests).toHaveLength(1);
    expect(store.hasRetiredRequest('s')).toBe(false);
  } finally { await g.dispose(); }
  const reopened = fixture(true, { database });
  try {
    expect(reopened.registry.store.legacyDecision('s')).toBeUndefined();
    expect(reopened.registry.store.legacyDecision('r')?.decision).toBe('review');
  } finally { await reopened.dispose(); }
});

it('驱动残留请求不发布、不同号也不同意审批，正常提问仍可跳过', async () => {
  const f = fixture(true);
  try {
    const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
    const { driver } = await f.registry.placement.driver((await s.info()).account);
    const start = driver.start;
    let emit!: (event: DriverEvent) => void;
    driver.start = async (spec, send) => { emit = send; return start(spec, send); };
    f.script([{ kind: 'question', questions: [] }]);
    await s.send(msg('start'));
    const [question] = s.state().requests;
    // @ts-expect-error 模拟未升级的驱动
    emit({ kind: 'request', data: { kind: 'plan', requestId: 'old', at: 1, plan: '旧卡' } });
    expect(s.state().requests).toEqual([question]);
    // @ts-expect-error 模拟未升级的客户端
    expect(await s.reply('old', { kind: 'approve' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await s.reply(question.requestId, { kind: 'skip' })).toMatchObject({ ok: true });
  } finally { await f.dispose(); }
});

it('旧受限队列原件不能提升为自动权限重放', () => {
  const raw = JSON.stringify({ ...msg('old'), mode: 'queue', at: 1,
    meta: { config: { model: 'fake', effort: 'medium', permissionMode: 'plan' } } });
  expect(() => inputItem(raw, 'old')).toThrow('信箱原件损坏');
});
