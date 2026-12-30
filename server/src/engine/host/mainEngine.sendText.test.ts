// 发给命令行的文字与界面上看到的不一样时：展开、系统通知、重启后待附送的提示
import fs from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { crashFixture, SID, until, untilTurn, type Host } from './crashFixture.js';

const PLAN_APPROVED_NOTE = 'The plan was approved. Permission mode is now auto: you can edit files and run commands.';
let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(() => f.dispose());

const runner = (h: Host) => h.manager['runners'].get(SID)!;

function expandWith(h: Host, expandText: (text: string) => string) {
  const create = h.dual.create.bind(h.dual);
  h.dual.create = context => create({ ...context, init: { ...context.init, expandText } });
}

it.each([
  ['改写', (t: string) => `${t}+`, ['开轮 HOLD+', '插话+', '通知']],
  ['改写出错', () => { throw new Error('展开失败'); }, ['开轮 HOLD', '插话', '通知']],
] as const)('%s：只影响给命令行的文字，排队显示原文，系统通知不改写', async (_name, expand, sent) => {
  const h = f.boot();
  expandWith(h, expand);
  h.send('开轮 HOLD', undefined, true);
  await until(() => f.received().length === 1 && runner(h).status === 'running');
  h.send('插话');
  await until(() => runner(h).queueItems().length === 1);
  expect(runner(h).queueItems().map(q => q.text)).toEqual(['插话']);
  f.release();
  await until(() => f.received().length === 2 && runner(h).status === 'idle');
  await runner(h).inject('空闲进度不补发');
  await h.manager.coordinator.run({ type: 'send', sessionId: SID, message: {
    text: '通知', messageId: 'notice-1', source: 'system', external: true, mode: 'later',
  } }, { by: 'system', reason: 'notification' });
  await until(() => f.received().length === 3 && runner(h).status === 'idle');
  expect(f.received()).toEqual(sent);
}, 30_000);

it('排队只保存原文，撤回不消耗提示，实际开轮才展开并清掉提示', async () => {
  const h = f.boot();
  let version = 1;
  expandWith(h, text => `${text}+${version}`);
  const first = h.send('开轮 HOLD', undefined, true);
  await untilTurn(h, 'running', first, '未开轮');
  runner(h).addPendingNote(PLAN_APPROVED_NOTE);
  runner(h).addPendingNote('普通提醒');
  const id = h.send('不发');
  await until(() => h.store.pending(SID).some(q => q.messageId === id));
  expect(h.store.pending(SID).find(q => q.messageId === id)?.content).toEqual([{ type: 'text', text: '不发' }]);
  expect(h.promptStore.read(SID).notes).toEqual(['普通提醒']);
  await runner(h).cancelQueued(id);
  const next = h.send('保留');
  await until(() => h.store.pending(SID).some(q => q.messageId === next));
  version = 2;
  f.release();
  await untilTurn(h, 'idle', next, '未续发');
  expect(f.received()).toEqual(['开轮 HOLD+1', '普通提醒\n保留+2']);
  expect(h.promptStore.read(SID).notes).toEqual([]);
}, 30_000);

it('重启后旧批准被过滤，普通提醒只带一次，不改写用户引用的原文', async () => {
  const h = f.boot();
  h.send('第一轮', undefined, true);
  await until(() => f.received().length === 1 && runner(h).status === 'idle');
  h.promptStore.addNote(SID, PLAN_APPROVED_NOTE);
  h.promptStore.addNote(SID, '普通提醒');
  await h.close();

  const n = f.boot(f.crash());
  n.send('继续执行');
  await until(() => f.received().length === 2 && runner(n)?.status === 'idle');
  expect(f.received()[1]).toBe('普通提醒\n继续执行');
  expect(n.promptStore.read(SID).notes).toEqual([]);
  const quote = `请解释这句历史文案：${PLAN_APPROVED_NOTE}`;
  n.send(quote);
  await until(() => f.received().length === 3 && runner(n).status === 'idle');
  expect(f.received()[2]).toBe(quote);
  expect(n.promptStore.read(SID).notes).toEqual([]);
}, 30_000);

it('系统通知不携带也不消耗普通提醒，旧批准回调不能重新插入', async () => {
  const h = f.boot();
  h.send('开始', undefined, true);
  await until(() => f.received().length === 1 && runner(h).status === 'idle');
  runner(h).addPendingNote('普通提醒');
  runner(h).addPendingNote(PLAN_APPROVED_NOTE);
  await h.manager.coordinator.run({ type: 'send', sessionId: SID, message: {
    text: '系统通知', messageId: 'notice-note', source: 'system', external: true, mode: 'later',
  } }, { by: 'system', reason: 'notification' });
  await until(() => f.received().length === 2 && runner(h).status === 'idle');
  expect(f.received()[1]).toBe('系统通知');
  expect(h.promptStore.read(SID).notes).toEqual(['普通提醒']);
  h.send('下一轮');
  await until(() => f.received().length === 3 && runner(h).status === 'idle');
  expect(f.received()[2]).toBe('普通提醒\n下一轮');
  expect(h.promptStore.read(SID).notes).toEqual([]);
}, 30_000);

it('停用或恢复工具后随下一条消息说一次，界面仍显示原文；压缩后再补一次', async () => {
  const h = f.boot();
  const turn = async (text: string) => {
    const count = f.received().length;
    h.send(text, undefined, !count);
    await until(() => f.received().length === count + 1 && runner(h).status === 'idle');
    return f.received().at(-1);
  };
  const set = (on: boolean) => h.manager.applyToolProfile({ tools: { NotebookEdit: on } }, 'live');
  expect(await turn('一')).toBe('一');
  await set(false);
  expect(await turn('二')).toBe('Disabled in this session: NotebookEdit. Do not call them.\n二');
  const events = JSON.stringify(h.manager['runners'].get(SID)!.snapshot().events);
  expect(events).not.toContain('Disabled in this session');
  expect(await turn('三')).toBe('三');
  f.selfCompacted();
  await until(() => f.carried().length === 1);
  expect(f.carried()[0]).toContain('Disabled in this session: NotebookEdit.');
  await set(true);
  expect(await turn('四')).toBe('Available again: NotebookEdit.\n四');
  f.selfCompacted();
  await until(() => f.carried().length === 2);
  expect(f.carried()[1] ?? '').not.toContain('NotebookEdit');
}, 30_000);

it('改会话名：运行中的命令行自己写进记录，不认时由 Cosyee 直接写', async () => {
  const h = f.boot();
  h.send('第一轮', undefined, true);
  await until(() => f.received().length === 1 && runner(h).status === 'idle');
  const titles = () => fs.readFileSync(f.historyOf(h.home), 'utf8').split('\n').filter(line => line.includes('"custom-title"'));
  await h.manager['autoTitle']!.manual(SID, h.cwd, '新标题');
  await until(() => f.renames().length === 1);
  expect(f.renames()).toEqual(['新标题']);
  expect(titles()).toEqual([]);
  await h.manager['autoTitle']!.manual(SID, h.cwd, '拒绝的标题');
  await until(() => titles().length === 1);
  expect(JSON.parse(titles()[0]).customTitle).toBe('拒绝的标题');
}, 30_000);
