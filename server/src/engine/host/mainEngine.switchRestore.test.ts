// Claude 换号失败退回：换号时不加载目标进程，失败点在写绑定或写完配置之后、续跑之前。
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture> | undefined;
afterEach(async () => { vi.restoreAllMocks(); await f?.dispose(); f = undefined; });

it.each((['写绑定', '续跑前'] as const).flatMap(at => [[at, '已指定'], [at, '未指定']] as const))(
  '换号同时改模型和强度，%s失败，原模型%s：记录、配置、绑定全部退回，原账号可续聊', async (at, kind) => {
    f = crashFixture('claude', 'normal');
    const h: Host = f.boot();
    const m = h.manager;
    const shown: SessionConfig[] = [];
    // session.config 由 broadcast 发给全部连接，不走会话订阅
    m['clients'].add({ send: (x: { t: string; config?: SessionConfig }) => { if (x.t === 'session.config') shown.push(x.config!); } } as never);
    const chat = async (text: string, isNew = false) => {
      m['sendInternal'](SID, h.cwd, text, h.sessionStore.configOf(SID)!, { msgId: crypto.randomUUID(), mode: 'later', isNew });
      await until(() => h.errors.length || f!.received().some(t => t.includes(text)), text);
      expect(h.errors).toEqual([]);
      await until(() => !h.dual.local.mailbox.hasOutstanding(SID) && m['runners'].get(SID)?.status === 'idle', '会话没有回到空闲');
    };
    const pick = () => { const r = h.store.get(SID)!; return structuredClone({ account: r.account, native: r.native, model: r.model, effort: r.effort,
      bound: m['accounts']!.boundAccount!(SID) ?? 'a', config: h.sessionStore.configOf(SID) }); };
    await chat('你好', true);
    if (kind === '未指定') h.store.save({ ...h.store.get(SID)!, model: '', effort: undefined });
    const before = pick();
    expect(before).toMatchObject({ account: { accountId: 'a' }, bound: 'a', config: CONFIG });
    shown.length = 0;

    if (at === '写绑定') vi.spyOn(h.sessionStore, 'bind').mockImplementationOnce(() => { throw Error('目标账号已停用'); });
    else vi.spyOn(m.coordinator.recovery, 'resumeSession').mockRejectedValueOnce(Error('目标账号已停用'));
    expect(await m.switchSessionAccount(SID, 'b', { force: true, model: 'haiku', effort: 'high' })).toMatchObject({ ok: false });
    expect(pick()).toEqual(before);
    if (at === '写绑定') expect(shown).toEqual([]);
    else {
      // 写完新配置后才失败：界面先收到新值，退回后最后收到的必须是原值
      expect(shown.some(c => c.model === 'haiku')).toBe(true);
      expect(shown.at(-1)).toEqual(CONFIG);
    }

    await chat('退回后续聊');
    expect(f.starts().at(-1)).toMatchObject({ account: 'claude', resume: true });
    expect(pick()).toMatchObject({ account: before.account, bound: 'a', config: CONFIG });
  }, 40_000);

it.each(['等待排空', '续跑前'] as const)('S22: Claude 换号中（%s）用户改了模型和强度，换号失败退回后仍是用户改的值', async at => {
  f = crashFixture('claude', 'normal');
  const h: Host = f.boot();
  const m = h.manager;
  const shown: SessionConfig[] = [];
  const client = { send: (x: { t: string; config?: SessionConfig; message?: string }) => {
    if (x.t === 'session.config') shown.push(x.config!);
    if (x.t === 'error') h.errors.push(String(x.message));
  } } as never;
  m['clients'].add(client);
  const chat = async (text: string, isNew = false) => {
    m['sendInternal'](SID, h.cwd, text, h.sessionStore.configOf(SID)!, { msgId: crypto.randomUUID(), mode: 'later', isNew });
    await until(() => h.errors.length || f!.received().some(t => t.includes(text)), text);
    expect(h.errors).toEqual([]);
    await until(() => !h.dual.local.mailbox.hasOutstanding(SID) && m['runners'].get(SID)?.status === 'idle', '会话没有回到空闲');
  };
  await chat('你好', true);
  const picked = { ...h.sessionStore.configOf(SID)!, model: 'opus', effort: 'medium' as const };
  // 用户改完后界面就显示所选值，只看之后推送的配置
  const pick = async () => {
    shown.length = 0;
    await m.coordinator.run({ type: 'configure', sessionId: SID, config: { model: picked.model, effort: picked.effort } }, { by: 'user' });
  };
  if (at === '等待排空') {
    const drain = m.coordinator.drainSession.bind(m.coordinator);
    vi.spyOn(m.coordinator, 'drainSession').mockImplementationOnce(async (...args) => { await pick(); return drain(...args); });
    vi.spyOn(m.coordinator.recovery, 'resumeSession').mockRejectedValueOnce(Error('目标账号已停用'));
  } else vi.spyOn(m.coordinator.recovery, 'resumeSession').mockImplementationOnce(async () => { await pick(); throw Error('目标账号已停用'); });
  const res = await m.switchSessionAccount(SID, 'b', { force: true, model: 'haiku', effort: 'high' });
  await new Promise(r => setTimeout(r, 500));
  const row = h.store.get(SID)!;
  console.log(`S22 claude ${at}`, JSON.stringify({ res, errors: h.errors, config: h.sessionStore.configOf(SID), shown, row: { model: row.model, effort: row.effort, account: row.account.accountId } }));
  expect(res).toMatchObject({ ok: false });
  expect(h.errors).toEqual([]);
  expect(h.sessionStore.configOf(SID)).toMatchObject({ model: 'opus', effort: 'medium' });
  expect(shown.at(-1) ?? picked).toMatchObject({ model: 'opus', effort: 'medium' });
  await chat('退回后续聊');
  expect(f.starts().at(-1)).toMatchObject({ account: 'claude', resume: true });
  expect(h.store.get(SID)).toMatchObject({ account: { accountId: 'a' }, model: 'opus', effort: 'medium' });
  // 真正下发：原账号的命令行在执行这条消息前收到用户改的模型和强度
  const inputs = f.inputs();
  const before = inputs.slice(0, inputs.findIndex(t => t.user?.includes('退回后续聊')));
  expect(before.filter(t => t.setModel).at(-1)?.setModel ?? f.starts().at(-1)?.model).toBe('opus');
  expect(before.filter(t => t.flags?.effortLevel).at(-1)?.flags?.effortLevel ?? f.starts().at(-1)?.effort).toBe('medium');
}, 40_000);

it('S23: Claude 换号中用户选了原账号不支持的模型，退回后保留原值并提示一次', async () => {
  f = crashFixture('claude', 'normal');
  const h: Host = f.boot();
  const m = h.manager;
  const errors: string[] = [];
  const client = { send: (x: { t: string; message?: string }) => { if (x.t === 'error') errors.push(String(x.message)); } } as never;
  m['clients'].add(client);
  m['subs'].set(SID, new Set([client]) as never);
  const chat = async (text: string, isNew = false) => {
    m['sendInternal'](SID, h.cwd, text, h.sessionStore.configOf(SID)!, { msgId: crypto.randomUUID(), mode: 'later', isNew });
    await until(() => f!.received().some(t => t.includes(text)), text);
    await until(() => !h.dual.local.mailbox.hasOutstanding(SID) && m['runners'].get(SID)?.status === 'idle', '会话没有回到空闲');
  };
  await chat('你好', true);
  const available = m.modelAvailableOnAccount.bind(m);
  vi.spyOn(m, 'modelAvailableOnAccount').mockImplementation((id, account, model) => !(account === 'a' && model === 'opus') && available(id, account, model));
  vi.spyOn(m.coordinator.recovery, 'resumeSession').mockImplementationOnce(async () => {
    await m.coordinator.run({ type: 'configure', sessionId: SID, config: { model: 'opus', effort: 'medium' } }, { by: 'user' });
    throw Error('目标账号已停用');
  });
  expect(await m.switchSessionAccount(SID, 'b', { force: true, model: 'haiku', effort: 'high' })).toMatchObject({ ok: false, code: 409 });
  expect(errors).toEqual(['该账号不支持模型 opus']);
  expect(h.sessionStore.configOf(SID)).toMatchObject(CONFIG);
  await chat('退回后续聊');
  expect(errors).toHaveLength(1);
  expect(h.store.get(SID)).toMatchObject({ account: { accountId: 'a' }, model: CONFIG.model });
  expect(f.inputs().some(t => t.setModel === 'opus')).toBe(false);
}, 40_000);

it('Claude 换号写入目标模型后用户只切换计划模式，退回后恢复原模型和强度、保留计划模式', async () => {
  f = crashFixture('claude', 'normal');
  const h: Host = f.boot();
  const m = h.manager;
  h.send('你好', undefined, true);
  await until(() => f!.received().includes('你好'));
  await until(() => !h.dual.local.mailbox.hasOutstanding(SID) && m['runners'].get(SID)?.status === 'idle');
  vi.spyOn(m.coordinator.recovery, 'resumeSession').mockImplementationOnce(async () => {
    const shown = h.sessionStore.configOf(SID)!;
    expect(shown).toMatchObject({ model: 'haiku', effort: 'high' });
    await m.coordinator.run({ type: 'configure', sessionId: SID, config: { permissionMode: 'plan' } }, { by: 'user' });
    throw Error('目标账号已停用');
  });
  expect(await m.switchSessionAccount(SID, 'b', { force: true, model: 'haiku', effort: 'high' })).toMatchObject({ ok: false });
  expect(h.sessionStore.configOf(SID)).toMatchObject({ ...CONFIG, permissionMode: 'plan' });
}, 40_000);
