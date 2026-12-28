// 分支中途断电：能续完就续完，来源历史已经没有时不留半成品。Claude 只复制本地历史，其他引擎还需恢复绑定。
import fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { crashFixture, CONFIG, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture('codex'); });
afterEach(async c => { if (c.task.result?.state === 'fail') console.log(JSON.stringify(f.dump(), null, 1)); await f.dispose(); });

const M = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;
const idle = (h: Host) => until(() => !h.dual.local.mailbox.hasOutstanding(SID)
  && h.manager['runners'].get(SID)?.status === 'idle', '会话没有回到空闲');
const texts = (h: Host, id: string) => fs.readFileSync(h.history(id), 'utf8');
const children = (h: Host) => [...h.store.records()].map(r => r.sessionId).filter(id => id !== SID);
async function talk() {
  const h = f.boot();
  for (let n = 1; n <= 3; n++) {
    h.send('第' + n, M(n), n === 1);
    await until(() => f.received().length === n);
    await idle(h);
  }
  return h;
}
async function complete(h: Host, child: string) {
  await until(() => !h.store.intents('fork').length, '分支没有补完');
  expect(children(h)).toEqual([child]);
  expect(f.forks()).toHaveLength(1);
  expect(h.sessionStore.binding(child)).toMatchObject({ engine: 'codex', accountId: 'a', nativeId: f.forks()[0] });
  expect(h.state.state.forks[child]).toMatchObject({ src: SID });
  expect(texts(h, child)).toContain('第2');
  expect(texts(h, child)).not.toContain('第3');
  expect(texts(h, child).match(/"custom-title"/g)).toHaveLength(1);
  expect(fs.existsSync(h.history(child) + '.tmp')).toBe(false);
  // 补完后的分支能直接接着聊，来源会话不受影响。
  h.manager['sendInternal'](child, f.cwd, '分支里继续', CONFIG, { msgId: M(4), mode: 'later', isNew: false });
  await until(() => f.received().includes('分支里继续'));
  await until(() => !h.dual.local.mailbox.hasOutstanding(child));
  expect(f.starts().at(-1)).toMatchObject({ start: f.forks()[0], resume: true });
  expect(texts(h, SID)).not.toContain('分支里继续');
}

for (const engine of ['claude', 'codex'] as const) for (const target of [undefined, M(3)]) {
  it.each(['复制前', '临时文件', '已复制'])(`${engine} ${target ? '指定消息' : '整份'} %s 断电沿用意图`, async stage => {
    if (engine === 'claude') { await f.dispose(); f = crashFixture(engine); }
    const h = await talk();
    const copy = stage === '已复制' ? f.crashAt(h.manager as never, 'bindFork' as never, { before: true })
      : f.crashAt(h.manager['transcriptWrites'], 'fork', { before: true });
    const { sessionId } = await h.manager.fork(SID, f.cwd, target);
    const cutoff = h.sessionStore.forkOf(sessionId)?.until;
    const home = await copy;
    await h.close();
    if (stage === '临时文件') fs.writeFileSync(f.historyOf(home, sessionId) + '.tmp', '{');
    const next = f.boot(home);
    const intent = next.store.intents<{ messageId?: string; until?: number }>('fork')[0];
    expect(intent?.session).toBe(sessionId);
    expect(intent?.data.messageId).toBe(target);
    expect(intent?.data.until).toBeGreaterThan(0);
    await next.manager.coordinator.recovery.startRecovery();
    await until(() => !next.store.intents('fork').length);
    expect(next.sessionStore.forkOf(sessionId)?.until).toBe(cutoff);
    expect(texts(next, sessionId).includes('第3')).toBe(!target);
  });
}

it('整份分叉复制后断电从原意图恢复相同费用截止', async () => {
  const h = await talk();
  const copy = f.crashAt(h.manager as never, 'bindFork' as never, { before: true });
  const { sessionId } = await h.manager.fork(SID, f.cwd);
  const cutoff = h.sessionStore.forkOf(sessionId)?.until;
  const home = await copy;
  await h.close();
  const next = f.boot(home);
  expect(cutoff).toBeGreaterThan(0);
  expect(next.store.intents('fork')[0]?.data).toMatchObject({ until: cutoff });
  await next.manager.coordinator.recovery.startRecovery();
  await until(() => !next.store.intents('fork').length);
  expect(next.sessionStore.forkOf(sessionId)?.until).toBe(cutoff);
});

it('没有断电：建完分支后不留意图', async () => {
  const h = await talk();
  const { sessionId } = await h.manager.fork(SID, f.cwd, M(3));
  await complete(h, sessionId);
});

it.each([
  ['子会话已登记、历史还没复制', (h: Host) => f.crashAt(h.dual, 'forkId', { before: true })],
  ['历史已复制、还没绑定', (h: Host) => f.crashAt(h.manager as never, 'bindFork' as never, { before: true })],
  ['已绑定、意图还没销', (h: Host) => f.crashAt(h.manager as never, 'finishForkIntent' as never, { before: true })],
] as const)('%s时断电：重启后续完', async (_name, at) => {
  const h = await talk();
  const copy = at(h);
  const { sessionId } = await h.manager.fork(SID, f.cwd, M(3));
  const home = await copy;
  await h.close();
  const next = f.boot(home);
  expect(next.store.intents('fork').map(i => i.session)).toEqual([sessionId]);
  await next.manager.coordinator.recovery.startRecovery();
  expect(next.sessionStore.binding(sessionId).engine).toBe('codex');
  await complete(next, sessionId);
});

it('历史只写了一半时断电：重启后重新复制', async () => {
  const h = await talk();
  const copy = f.crashAt(h.dual, 'forkId', { before: true });
  const { sessionId } = await h.manager.fork(SID, f.cwd, M(3));
  const home = await copy;
  await h.close();
  const file = f.historyOf(home, sessionId);
  fs.writeFileSync(file, '{"type":"us');
  fs.writeFileSync(file + '.tmp', '{"type":"user"');
  const next = f.boot(home);
  next.manager.coordinator.recovery.startRecovery();
  await complete(next, sessionId);
});

it('来源历史已经没有：撤掉子会话登记和绑定，来源标未读', async () => {
  const h = await talk();
  const copy = f.crashAt(h.dual, 'forkId', { before: true });
  const { sessionId } = await h.manager.fork(SID, f.cwd, M(3));
  const home = await copy;
  await h.close();
  fs.unlinkSync(f.historyOf(home));
  const next = f.boot(home);
  const unread = vi.spyOn(next.dots, 'markUnread');
  next.manager.coordinator.recovery.startRecovery();
  await until(() => !next.store.intents('fork').length);
  expect(children(next)).toEqual([]);
  expect(next.sessionStore.hasEngineBinding(sessionId)).toBe(false);
  await until(() => unread.mock.calls.some(([id]) => id === SID));
});

it('暂时读不了：保留记录，下次启动再补', async () => {
  const h = await talk();
  const copy = f.crashAt(h.dual, 'forkId', { before: true });
  const { sessionId } = await h.manager.fork(SID, f.cwd, M(3));
  const home = await copy;
  await h.close();
  const next = f.boot(home);
  vi.spyOn(next.manager['transcriptWrites'], 'fork').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
  const unread = vi.spyOn(next.dots, 'markUnread');
  next.manager.coordinator.recovery.startRecovery();
  await until(() => unread.mock.calls.length);
  expect(next.store.intents('fork').map(i => i.session)).toEqual([sessionId]);
  const again = f.crash();
  await next.close();
  const last = f.boot(again);
  last.manager.coordinator.recovery.startRecovery();
  await complete(last, sessionId);
});

it('没断电但复制失败：报错并撤掉登记，重启后不会冒出分支', async () => {
  const h = await talk();
  vi.spyOn(h.manager['transcriptWrites'], 'fork').mockRejectedValue(new Error('磁盘已满'));
  await expect(h.manager.fork(SID, f.cwd, M(3))).rejects.toThrow('磁盘已满');
  expect(children(h)).toEqual([]);
  expect(h.store.intents('fork')).toEqual([]);
});

it('登记时写库失败：不留子会话记录和句柄', async () => {
  const h = await talk();
  vi.spyOn(h.store, 'branch').mockImplementation(() => { throw new Error('写库失败'); });
  const forget = vi.spyOn(h.dual.local.registry, 'forget');
  await expect(h.manager.fork(SID, f.cwd, M(3))).rejects.toThrow('引擎操作失败');
  expect(children(h)).toEqual([]);
  expect(forget).toHaveBeenCalledOnce();
});

it('刚建好、还没打开过的分支不占着句柄，可以换号', async () => {
  const h = await talk();
  const { sessionId } = await h.manager.fork(SID, f.cwd, M(3));
  expect(h.dual.local.registry.peekLocal(sessionId)).toBeUndefined();
});
