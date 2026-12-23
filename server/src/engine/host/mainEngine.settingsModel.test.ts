// 项1：模型与思考强度对照用例（新引擎：PATCH /api/engine/sessions/:id 与 WS config 双通道，覆盖四家引擎）
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { settingsFixture, SID, until, type EngineName } from './settingsFixture.js';

const ENGINES: readonly [EngineName, SessionConfig, SessionConfig][] = [
  ['claude', { model: 'sonnet', effort: 'low' }, { model: 'opus', effort: 'high' }],
  ['codex', { model: 'gpt-5.3-codex', effort: 'low', engine: 'codex' }, { model: 'gpt-5.4', effort: 'high', engine: 'codex' }],
  ['pi', { model: 'test/sonnet', effort: 'low', engine: 'pi' }, { model: 'test/opus', effort: 'high', engine: 'pi' }],
  ['agy', { model: 'gemini-4-hydrogen', effort: 'low', engine: 'agy' }, { model: 'gemini-4-neon', effort: 'high', engine: 'agy' }],
];

describe('新引擎项1：模型与思考强度', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it.each(ENGINES)('经界面实际通道 PATCH /api/engine/sessions/:id 修改（%s）：刷新读回、空闲回收重开、重启均应保持新值', async (engine, initCfg, nextCfg) => {
    const f = settingsFixture(engine, initCfg);
    cleanups.push(() => f.dispose());
    let h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    // 首轮启动
    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), `${engine} 第1轮`);

    // 经界面实际通道（MainApp.tsx:2331-2336 useSessionConfigure → PATCH /api/engine/sessions/:id）修改模型与强度
    const res = await h.patchSession({ model: nextCfg.model, effort: nextCfg.effort });
    expect(res.status).toBe(200);
    expect(res.body.fields?.model?.error).toBeUndefined();
    expect(res.body.fields?.effort?.error).toBeUndefined();

    // 1. 刷新读回：Manager 持久化配置（Sessions 列表与页面刷新读取的来源）应同步为新值
    const refreshedConfig = f.readConfigs()[SID];
    const runtimeInfo = (await h.getSession()).body.info;
    console.log(`[V2_MODEL_PATCH:${engine}]`, JSON.stringify({
      refreshedConfig: { model: refreshedConfig?.model, effort: refreshedConfig?.effort },
      runtimeInfo: { model: runtimeInfo?.model, effort: runtimeInfo?.effort },
    }));
    expect(refreshedConfig).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });

    // 2. 空闲回收后重开：子进程应收到新模型与新强度
    const r = h.manager['runners'].get(SID)!;
    r.shutdown();
    await until(() => r.exited && !h.manager['runners'].has(SID), `${engine} 空闲回收`);
    h.manager['sendInternal'](SID, h.cwd, '回收后', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '回收后') && idle(), `${engine} 回收后`);
    expect(f.readTrace().find(t => t.user === '回收后')).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });

    // 3. 重启后续聊：子进程应收到新模型与新强度
    await h.close();
    h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '重启后', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '重启后') && h.manager['runners'].get(SID)?.status === 'idle', `${engine} 重启后`);
    expect(f.readTrace().find(t => t.user === '重启后')).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });
  }, 45_000);

  it('经 PATCH /api/engine/sessions/:id 修改（claude）：压缩重建后应保持新模型与新强度', async () => {
    const [engine, initCfg, nextCfg] = ENGINES[0];
    const f = settingsFixture(engine, initCfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '首轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '首轮') && idle(), 'claude 首轮');

    const res = await h.patchSession({ model: nextCfg.model, effort: nextCfg.effort });
    expect(res.status).toBe(200);

    // 标记启动输入已变化并压缩，触发压缩后重建 runner
    const firstRunner = h.manager['runners'].get(SID)!;
    firstRunner.markInputsChanged();
    h.manager['sendInternal'](SID, h.cwd, '/compact', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '/compact'), 'claude compact');
    await until(() => {
      const cur = h.manager['runners'].get(SID);
      return cur !== undefined && cur !== firstRunner && cur.status === 'idle';
    }, 'claude 压缩重建');

    h.manager['sendInternal'](SID, h.cwd, '压缩后', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '压缩后') && idle(), 'claude 压缩后');
    expect(f.readTrace().find(t => t.user === '压缩后')).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });
  }, 45_000);

  it.each(ENGINES)('经 WS config 通道修改（%s）：刷新读回、空闲回收重开、重启均保持新值', async (engine, initCfg, nextCfg) => {
    const f = settingsFixture(engine, initCfg);
    cleanups.push(() => f.dispose());
    let h = f.boot();
    const client = { send: () => {} } as never;
    h.manager.addClient(client);
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), `${engine} 第1轮`);

    // 走 WS config（备用/旧通道：草稿或同时改其他字段时使用）
    h.manager.handle(client, { t: 'config', sessionId: SID, config: nextCfg });
    expect(f.readConfigs()[SID]).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });

    h.manager['sendInternal'](SID, h.cwd, '第2轮', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第2轮') && idle(), `${engine} 第2轮`);
    expect(f.readTrace().find(t => t.user === '第2轮')).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });

    // 空闲回收后重开
    const r = h.manager['runners'].get(SID)!;
    r.shutdown();
    await until(() => r.exited && !h.manager['runners'].has(SID), `${engine} 空闲回收`);
    h.manager['sendInternal'](SID, h.cwd, '回收后', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '回收后') && idle(), `${engine} 回收后`);
    expect(f.readTrace().find(t => t.user === '回收后')).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });

    // 重启后
    await h.close();
    h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '重启后', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '重启后') && h.manager['runners'].get(SID)?.status === 'idle', `${engine} 重启后`);
    expect(f.readTrace().find(t => t.user === '重启后')).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });
  }, 45_000);
});
