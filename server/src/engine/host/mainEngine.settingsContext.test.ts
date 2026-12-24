// 项4/5/6：上下文用量、上下文明细、Claude 自动压缩窗口对照用例（应有行为以 main 为准）
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { settingsFixture, SID, until, type EngineName } from './settingsFixture.js';

const ENGINES: readonly [EngineName, SessionConfig][] = [
  ['claude', { model: 'sonnet', effort: 'low' }],
  ['codex', { model: 'gpt-5.3-codex', effort: 'low', engine: 'codex' }],
  ['pi', { model: 'test/sonnet', effort: 'low', engine: 'pi' }],
  ['agy', { model: 'gemini-4-hydrogen', effort: 'low', engine: 'agy' }],
];

describe('新引擎项4/5/6：上下文用量、明细与 Claude 自动压缩窗口', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it.each(ENGINES)('项4/5 上下文用量与明细（%s）：接口与面板不应返回 0/0，Claude 应保留分类与 MCP 明细', async (engine, cfg) => {
    const f = settingsFixture(engine, cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();

    h.manager['sendInternal'](SID, h.cwd, '测上下文', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '测上下文') && h.manager['runners'].get(SID)?.status === 'idle', `${engine} turn`);

    const r = h.manager['runners'].get(SID)!;
    const raw = await r.request('get_context_usage');
    const engineCtx = await h.getSessionContext();
    const usage = await h.manager.refreshContext(SID, h.cwd);
    console.log(`[V2_CTX:${engine}]`, JSON.stringify({
      raw,
      engineApiContext: engineCtx.body,
      usage: usage ? {
        usedTokens: usage.usedTokens,
        totalTokens: usage.totalTokens,
        percent: usage.percent,
        categories: usage.categories.map(c => c.name),
        deferred: usage.deferred.map(d => d.name),
        mcpTools: usage.mcpTools.length,
        mcpServers: usage.mcpServers?.map(s => s.name) ?? null,
        skills: usage.skills.length,
        agents: usage.agents.length,
        tools: usage.tools?.length ?? null,
        autoCompactThreshold: usage.autoCompactThreshold ?? null,
        untilAutocompact: usage.untilAutocompact,
      } : null,
    }));

    expect(usage).not.toBeNull();
    // 面板算出的已用和总量（ContextPanel.tsx:398-399: used={usage.usedTokens}, window={usage.totalTokens}）
    expect(usage!.usedTokens).toBeGreaterThan(0);
    expect(usage!.totalTokens).toBeGreaterThan(0);
    if (engine === 'claude') {
      // 对照 main（shared/fixtures/control-probe.jsonl c0 真实样例）
      expect(usage!.usedTokens).toBe(22746 - 239);
      expect(usage!.totalTokens).toBe(150000);
      expect(usage!.categories).toHaveLength(6);
      expect(usage!.deferred).toHaveLength(1);
      expect(usage!.agents.length).toBeGreaterThan(0);
      expect(usage!.mcpServers?.find(s => s.name === 'demo')).toBeDefined();
      expect(usage!.autoCompactThreshold).toBe(117000);
      // get_settings 应返回 effective（含 skillOverrides）
      const settings = await r.request('get_settings');
      const eff = (settings as { effective?: { skillOverrides?: Record<string, unknown> } }).effective;
      expect(eff).toBeDefined();
      expect(eff?.skillOverrides).toBeTypeOf('object');
    }
  }, 30_000);

  it('项4/5 Claude 进程退出后读上次保存的用量不为 0/0，且原始明细不写进引擎库', async () => {
    const cfg: SessionConfig = { model: 'sonnet', effort: 'low' };
    const f = settingsFixture('claude', cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();

    h.manager['sendInternal'](SID, h.cwd, '测退出后上下文 [USAGE:22507]', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('测退出后上下文')) && h.manager['runners'].get(SID)?.status === 'idle', 'claude turn');

    // 先刷新一次以确认明细可用
    const liveUsage = await h.manager.refreshContext(SID, h.cwd);
    expect(liveUsage?.usedTokens).toBe(22746 - 239);
    expect(liveUsage?.totalTokens).toBe(150000);

    // 核对引擎库里保存的 lastContext 不含 detail（原始明细不落盘）
    const savedRow = h.dual.local.store.get(SID);
    expect(savedRow?.lastContext).toBeDefined();
    expect((savedRow?.lastContext as Record<string, unknown> | undefined)?.detail).toBeUndefined();

    // 进程退出后经引擎接口读上次保存的用量，不应退化为 0/0
    const r = h.manager['runners'].get(SID)!;
    r.shutdown();
    await until(() => r.exited && !h.manager['runners'].has(SID), 'claude exit');
    const afterExitCtx = (await h.getSessionContext()).body;
    expect(afterExitCtx?.usedTokens).toBe(22507);
    expect(afterExitCtx?.windowTokens).toBeGreaterThan(0);
    expect(afterExitCtx?.detail).toBeUndefined();
  }, 30_000);

  it('项4/5 Claude 提醒点按自动压缩线计算：窗口 150000、压缩线 117000 时 76050 提醒而非 97500，后续档位与文案一致', async () => {
    const cfg: SessionConfig = { model: 'sonnet', effort: 'low' };
    const f = settingsFixture('claude', cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    // 第1轮建立上下文缓存（窗口 150000，autoCompactThreshold 117000）
    h.manager['sendInternal'](SID, h.cwd, '第1轮 [USAGE:10000]', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第1轮')) && idle(), 'turn 1');
    const usage = await h.manager.refreshContext(SID, h.cwd);
    expect(usage?.totalTokens).toBe(150000);
    expect(usage?.autoCompactThreshold).toBe(117000);

    // 第2轮达到 76000（低于 76050）：不应提醒
    h.manager['sendInternal'](SID, h.cwd, '第2轮 [USAGE:76000]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第2轮')) && idle(), 'turn 2');

    // 第3轮达到 76050（0.65 * 117000）：第3轮自身未收提醒，但本轮结束后触发首档提醒并在第4轮送给模型
    h.manager['sendInternal'](SID, h.cwd, '第3轮 [USAGE:76050]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第3轮')) && idle(), 'turn 3');
    expect(f.readTrace().find(t => t.user?.includes('第3轮'))?.user).not.toContain('Context:');

    // 第4轮达到 91260（76050 + 0.13 * 117000）：模型实际收到首档提醒（含 76k of 150k 与 automatic compaction happens at 117k）
    h.manager['sendInternal'](SID, h.cwd, '第4轮 [USAGE:91260]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第4轮')) && idle(), 'turn 4');
    const turn4User = f.readTrace().find(t => t.user?.includes('第4轮'))?.user as string;
    expect(turn4User).toContain('Context: 76k of 150k tokens used.');
    expect(turn4User).toContain('since automatic compaction happens at 117k.');

    // 第5轮：模型实际收到后续档位提醒（91k of 150k）
    h.manager['sendInternal'](SID, h.cwd, '第5轮 [USAGE:91260]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第5轮')) && idle(), 'turn 5');
    const turn5User = f.readTrace().find(t => t.user?.includes('第5轮'))?.user as string;
    expect(turn5User).toContain('Context: 91k of 150k tokens used. request_compaction remains available.');
  }, 45_000);

  it('项4/5 反向断言：非 Claude 引擎（agy）提醒点仍按窗口计算且不含自动压缩线文案', async () => {
    const cfg: SessionConfig = { model: 'gemini-4-hydrogen', effort: 'low', engine: 'agy' };
    const f = settingsFixture('agy', cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';

    // 窗口 100000，65% = 65000；先报 64000 不提醒，再报 65000 触发提醒
    h.manager['sendInternal'](SID, h.cwd, '第1轮 [USAGE:64000]', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第1轮')) && idle(), 'agy turn 1');

    h.manager['sendInternal'](SID, h.cwd, '第2轮 [USAGE:65000]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第2轮')) && idle(), 'agy turn 2');
    expect(f.readTrace().find(t => t.user?.includes('第2轮'))?.user).not.toContain('Context:');

    h.manager['sendInternal'](SID, h.cwd, '第3轮 [USAGE:65000]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第3轮')) && idle(), 'agy turn 3');
    const turn3User = f.readTrace().find(t => t.user?.includes('第3轮'))?.user as string;
    expect(turn3User).toContain('Context: 65k of 100k tokens used.');
    expect(turn3User).not.toContain('since automatic compaction happens at');
  }, 45_000);

  it('项6 Claude 自动压缩窗口：运行中修改应立即经 apply_flag_settings 下发、更新 autoCompactThreshold 且重启保持', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    let h = f.boot();

    h.manager['sendInternal'](SID, h.cwd, '启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    await h.manager.setCompactWindow(200000);
    const flags = f.readTrace().filter(t => t.flags?.env);
    expect(flags.at(-1)?.flags).toEqual({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' }, autoCompactEnabled: true });
    const ctx = await h.manager.refreshContext(SID, h.cwd);
    expect(ctx?.autoCompactThreshold).toBe(200000 - 33000);

    await h.close();
    h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '重启后', { model: 'sonnet', effort: 'low' }, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '重启后') && h.manager['runners'].get(SID)?.status === 'idle', 'restart');
    const lastStart = f.readTrace().filter(t => t.start).at(-1);
    expect(lastStart?.settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');
    expect(lastStart?.settings.autoCompactEnabled).toBe(true);
    const ctxAfter = await h.manager.refreshContext(SID, h.cwd);
    expect(ctxAfter?.autoCompactThreshold).toBe(200000 - 33000);
  }, 30_000);

  it('项6 Claude 修改压缩窗口后提醒点跟着变（窗口 150000、压缩窗口改为 120000 后 autoAt=87000，56550 即提醒）', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    const h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';
    const cfg = { model: 'sonnet', effort: 'low' as const };

    h.manager['sendInternal'](SID, h.cwd, '第1轮 [USAGE:56550]', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第1轮')) && idle(), 'turn 1');
    await h.manager.refreshContext(SID, h.cwd);
    // 原 autoAt=117000（首档 76050），56550 不触发提醒
    h.manager['sendInternal'](SID, h.cwd, '第2轮 [USAGE:56550]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第2轮')) && idle(), 'turn 2');
    expect(f.readTrace().find(t => t.user?.includes('第2轮'))?.user).not.toContain('automatic compaction happens at');

    // 将压缩窗口改小为 120000 -> autoAt=87000，65% = 56550；第3轮结束按新 autoAt 触发，第4轮送给模型
    await h.manager.setCompactWindow(120000);
    await h.manager.refreshContext(SID, h.cwd);

    h.manager['sendInternal'](SID, h.cwd, '第3轮 [USAGE:56550]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第3轮')) && idle(), 'turn 3');

    h.manager['sendInternal'](SID, h.cwd, '第4轮 [USAGE:56550]', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user?.includes('第4轮')) && idle(), 'turn 4');
    const turn4User = f.readTrace().find(t => t.user?.includes('第4轮'))?.user as string;
    expect(turn4User).toContain('Context: 57k of 150k tokens used.');
    expect(turn4User).toContain('automatic compaction happens at 87k');
  }, 45_000);
});
