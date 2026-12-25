// 项1：模型与思考强度对照用例（新引擎：PATCH /api/engine/sessions/:id 与 WS config 双通道，覆盖四家引擎）
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { NATIVE_SUBAGENT_TOOLS } from '../../delegate/mcp.js';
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

    // 停用一个工具并压缩，触发压缩后重建 runner
    const firstRunner = h.manager['runners'].get(SID)!;
    await h.manager.applyToolProfile({ tools: { NotebookEdit: false } }, 'live');
    expect(firstRunner.resetPending).toBe(true);
    h.manager['sendInternal'](SID, h.cwd, '/compact', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '/compact'), 'claude compact');
    await until(() => {
      const cur = h.manager['runners'].get(SID);
      return cur !== undefined && cur !== firstRunner && cur.status === 'idle';
    }, 'claude 压缩重建');

    h.manager['sendInternal'](SID, h.cwd, '压缩后', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    // 停用工具后的第一条消息带一句变更说明，正文在最后
    const after = () => f.readTrace().find(t => t.user?.endsWith('压缩后'));
    await until(() => after() && idle(), 'claude 压缩后');
    expect(after()).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });
    expect(after()!.user).toContain('NotebookEdit');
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

  it('PATCH 被拒的字段不写回（全拒与部分被拒）', async () => {
    const [engine, initCfg] = ENGINES[0];
    const f = settingsFixture(engine, initCfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), 'claude 第1轮');
    h.broadcasts.length = 0;

    // 全部被拒：不存在的模型
    const badAll = await h.patchSession({ model: 'non-existent-model' });
    expect(badAll.status).toBe(200);
    expect(badAll.body.fields?.model?.error).toBeDefined();
    expect(f.readConfigs()[SID]).toMatchObject({ model: 'sonnet', effort: 'low' });
    expect(h.broadcasts.filter(m => m.t === 'session.config')).toHaveLength(0);

    // 部分被拒：模型合法、强度不支持
    const partial = await h.patchSession({ model: 'opus', effort: 'ultra-invalid' });
    expect(partial.status).toBe(200);
    expect(partial.body.fields?.model?.error).toBeUndefined();
    expect(partial.body.fields?.effort?.error).toBeDefined();
    expect(f.readConfigs()[SID]).toMatchObject({ model: 'opus', effort: 'low' });
  }, 45_000);

  it('PATCH 写回并通知其他窗口后，后续发言子进程不收到第二次相同设置', async () => {
    const [engine, initCfg, nextCfg] = ENGINES[0];
    const f = settingsFixture(engine, initCfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), 'claude 第1轮');
    h.broadcasts.length = 0;

    const res = await h.patchSession({ model: nextCfg.model, effort: nextCfg.effort });
    expect(res.status).toBe(200);

    const cfgBroadcasts = h.broadcasts.filter(m => m.t === 'session.config' && m.sessionId === SID);
    expect(cfgBroadcasts.length).toBeGreaterThanOrEqual(1);
    expect(cfgBroadcasts.at(-1)?.config).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });

    // 发送下一轮消息，子进程不应收到第二次 setModel 或重复 effortLevel
    h.manager['sendInternal'](SID, h.cwd, '第2轮', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第2轮') && idle(), 'claude 第2轮');
    const traces = f.readTrace();
    expect(traces.filter(t => t.setModel === nextCfg.model)).toHaveLength(1);
    expect(traces.filter(t => t.flags?.effortLevel === nextCfg.effort)).toHaveLength(1);
    expect(traces.find(t => t.user === '第2轮')).toMatchObject({ model: nextCfg.model, effort: nextCfg.effort });
  }, 45_000);

  it('连续快速改两次与旧结果晚到：保存最后一次生效的值，旧结果不覆盖', async () => {
    const [engine, initCfg] = ENGINES[0];
    const f = settingsFixture(engine, initCfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), 'claude 第1轮');

    // 连续并发两次 PATCH
    const [r1, r2] = await Promise.all([
      h.patchSession({ model: 'opus', effort: 'high' }),
      h.patchSession({ model: 'sonnet', effort: 'medium' }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const info = (await h.getSession()).body.info;
    expect(f.readConfigs()[SID]).toMatchObject({ model: info.model, effort: info.effort });

    // 显式模拟先发后到的旧 revision 结果：不得覆盖最新配置
    const olderRev = Math.min(r1.body.revision, r2.body.revision);
    h.manager.syncEngineConfigured(
      { ...info, model: 'opus', effort: 'high' },
      { revision: olderRev, fields: { model: { effective: 'now', actual: 'opus' }, effort: { effective: 'now', actual: 'high' } } },
    );
    expect(f.readConfigs()[SID]).toMatchObject({ model: info.model, effort: info.effort });
  }, 45_000);

  it('PATCH 与 WS 通道交替修改：最终保存值与引擎生效值一致且重启保持', async () => {
    const [engine, initCfg] = ENGINES[0];
    const f = settingsFixture(engine, initCfg);
    cleanups.push(() => f.dispose());
    let h = f.boot();
    const client = { send: () => {} } as never;
    h.manager.addClient(client);
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), 'claude 第1轮');

    // 交替发起 PATCH(opus/high) 与 WS(sonnet/medium)
    const patchPromise = h.patchSession({ model: 'opus', effort: 'high' });
    h.manager.handle(client, { t: 'config', sessionId: SID, config: { model: 'sonnet', effort: 'medium' } });
    const patchRes = await patchPromise;
    expect(patchRes.status).toBe(200);

    // 再发一轮确认引擎内部队列排空，且配置与引擎一致
    h.manager['sendInternal'](SID, h.cwd, '第2轮', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第2轮') && idle(), 'claude 第2轮');
    const info = (await h.getSession()).body.info;
    expect(f.readConfigs()[SID]).toMatchObject({ model: info.model, effort: info.effort });
    expect(f.readTrace().find(t => t.user === '第2轮')).toMatchObject({ model: info.model, effort: info.effort });

    // 重启后保持最终生效的值
    await h.close();
    h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '重启后', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '重启后') && h.manager['runners'].get(SID)?.status === 'idle', 'claude 重启后');
    expect(f.readTrace().find(t => t.user === '重启后')).toMatchObject({ model: info.model, effort: info.effort });
  }, 45_000);

  it('refreshSettings 无 revision 返回完整模型名与超强模式强度时：多次发消息不重复下发 set_model，配置仍是用户选的值', async () => {
    const initCfg: SessionConfig = { model: 'sonnet', effort: 'low', ultracode: true };
    const f = settingsFixture('claude', initCfg);
    cleanups.push(() => f.dispose());
    vi.stubEnv('TEST_CLAUDE_RESOLVED_SETTINGS', '1');
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), '第1轮');
    // 等待异步 refreshSettings 回读完成
    await until(() => h.manager['settingsCache'].get(SID)?.model === 'claude-sonnet-4-6', 'refreshSettings applied');
    expect(h.manager['settingsCache'].get(SID)?.effort).toBe('high');
    expect(h.manager['runners'].get(SID)?.config).toMatchObject(initCfg);

    h.manager['sendInternal'](SID, h.cwd, '第2轮', initCfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第2轮') && idle(), '第2轮');

    h.manager['sendInternal'](SID, h.cwd, '第3轮', initCfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第3轮') && idle(), '第3轮');

    const traces = f.readTrace();
    expect(traces.filter(t => t.setModel)).toEqual([]);
    expect(h.manager['runners'].get(SID)?.config).toMatchObject({ model: 'sonnet', effort: 'low' });
    expect(f.readConfigs()[SID]).toMatchObject({ model: 'sonnet', effort: 'low' });
  }, 45_000);

  it('改 A、改 B、A 回执未到时发消息：最终配置、子进程和重启后都必须是 B', async () => {
    const initCfg: SessionConfig = { model: 'sonnet', effort: 'low' };
    const cfgA: SessionConfig = { model: 'opus', effort: 'high' };
    const cfgB: SessionConfig = { model: 'sonnet', effort: 'medium' };
    const f = settingsFixture('claude', initCfg);
    cleanups.push(() => f.dispose());
    vi.stubEnv('TEST_CLAUDE_SLOW_MODEL', 'opus');
    let h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), '第1轮');

    const runner = h.manager['runners'].get(SID)!;
    // 先发起慢的改 A（PATCH），不等 A 回执立刻改 B，再等 A 回执到达时检查 runner.config 不被改回 A，并发消息
    const patchA = h.patchSession({ model: cfgA.model, effort: cfgA.effort });
    h.manager.handle({ send: () => {} } as never, { t: 'config', sessionId: SID, config: cfgB });
    h.manager['sendInternal'](SID, h.cwd, '在途', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    expect((await patchA).status).toBe(200);
    // A 的回执到达后，runner.config 仍须是 B（不能被 A 改回）
    expect(runner.config).toMatchObject(cfgB);
    expect(f.readConfigs()[SID]).toMatchObject(cfgB);
    h.manager['sendInternal'](SID, h.cwd, '第2轮', runner.config, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第2轮') && idle(), '第2轮');

    expect(runner.config).toMatchObject(cfgB);
    expect(f.readConfigs()[SID]).toMatchObject(cfgB);
    expect(f.readTrace().find(t => t.user === '在途')).toMatchObject(cfgB);
    expect(f.readTrace().find(t => t.user === '第2轮')).toMatchObject(cfgB);

    await h.close();
    h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '重启后', h.manager['configs']!.get(SID)!, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '重启后') && h.manager['runners'].get(SID)?.status === 'idle', '重启后');
    expect(f.readTrace().find(t => t.user === '重启后')).toMatchObject(cfgB);
  }, 45_000);

  it('configRevisions 清理：会话删除或引擎记录重建后序号从头开始，后续写回不得被忽略', async () => {
    const initCfg: SessionConfig = { model: 'sonnet', effort: 'low' };
    const f = settingsFixture('claude', initCfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    h.manager['sendInternal'](SID, h.cwd, '第1轮', initCfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), '第1轮');

    const r1 = await h.patchSession({ model: 'opus', effort: 'high' });
    const r2 = await h.patchSession({ model: 'sonnet', effort: 'medium' });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const info = (await h.getSession()).body.info;
    expect(r2.body.revision).toBeGreaterThan(1);

    // 路径1：会话删除后，同 ID 新会话从 revision=1 开始写回不得被旧序号拦截
    await h.manager['runners'].get(SID)!.shutdown();
    h.manager.forgetSession(SID, { notify: false });
    h.manager.syncEngineConfigured(
      { ...info, model: 'opus', effort: 'high' },
      { revision: 1, fields: { model: { effective: 'now', actual: 'opus' }, effort: { effective: 'now', actual: 'high' } } },
    );
    expect(f.readConfigs()[SID]).toMatchObject({ model: 'opus', effort: 'high' });

    // 先推进到一个较高 revision
    h.manager.syncEngineConfigured(
      { ...info, model: 'sonnet', effort: 'medium' },
      { revision: 5, fields: { model: { effective: 'now', actual: 'sonnet' }, effort: { effective: 'now', actual: 'medium' } } },
    );
    expect(f.readConfigs()[SID]).toMatchObject({ model: 'sonnet', effort: 'medium' });

    // 路径2：引擎记录重建（createdAt 变化、revision 从 1 重新开始），后续写回不得被旧序号拦截
    h.manager.syncEngineConfigured(
      { ...info, createdAt: info.createdAt + 1000, model: 'opus', effort: 'low' },
      { revision: 1, fields: { model: { effective: 'now', actual: 'opus' }, effort: { effective: 'now', actual: 'low' } } },
    );
    expect(f.readConfigs()[SID]).toMatchObject({ model: 'opus', effort: 'low' });
  }, 45_000);

  it('运行中改停用工具和子代理类型：每次下发都仍停用自带的子代理工具，并保留已停用的工具', async () => {
    const cfg = { model: 'sonnet', effort: 'low' } as SessionConfig;
    const f = settingsFixture('claude', cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';
    const denies = () => f.readTrace().flatMap(t => t.flags?.permissions?.deny ? [t.flags.permissions.deny as string[]] : []);
    h.manager['sendInternal'](SID, h.cwd, '第1轮', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '第1轮') && idle(), '第1轮');
    await h.manager.applyToolProfile({ tools: { NotebookEdit: false } }, 'live');
    await until(() => denies().length, '下发停用工具');
    const before = denies().length;
    await h.manager.applyToolProfile({ tools: { CronCreate: false } }, 'live');
    await until(() => denies().length > before, '再次下发');
    for (const deny of denies()) {
      expect(deny).toEqual(expect.arrayContaining([...NATIVE_SUBAGENT_TOOLS, 'NotebookEdit']));
      expect(new Set(deny).size).toBe(deny.length);
    }
    expect(denies().at(-1)).toContain('CronCreate');
  });
});
