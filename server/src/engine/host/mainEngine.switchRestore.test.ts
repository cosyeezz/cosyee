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
      m['sendInternal'](SID, h.cwd, text, m['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later', isNew });
      await until(() => h.errors.length || f!.received().some(t => t.includes(text)), text);
      expect(h.errors).toEqual([]);
      await until(() => !h.dual.queue.outstanding(SID) && !h.store.hasStaged(SID) && m['runners'].get(SID)?.status === 'idle', '会话没有回到空闲');
    };
    const pick = () => { const r = h.store.get(SID)!; return structuredClone({ account: r.account, native: r.native, model: r.model, effort: r.effort,
      bound: m['accounts']!.boundAccount!(SID) ?? 'a', config: m['configs']!.get(SID) }); };
    await chat('你好', true);
    if (kind === '未指定') h.store.save({ ...h.store.get(SID)!, model: '', effort: undefined });
    const before = pick();
    expect(before).toMatchObject({ account: { accountId: 'a' }, bound: 'a', config: CONFIG });
    shown.length = 0;

    if (at === '写绑定') vi.spyOn(m['accounts']!, 'bind').mockImplementationOnce(() => { throw Error('目标账号已停用'); });
    else vi.spyOn(m, 'resumeSession').mockRejectedValueOnce(Error('目标账号已停用'));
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
