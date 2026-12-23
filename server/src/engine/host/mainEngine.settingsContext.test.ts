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
    }
  }, 30_000);

  it('项6 Claude 自动压缩窗口：运行中修改应立即经 apply_flag_settings 下发并更新 autoCompactThreshold', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    const h = f.boot();

    h.manager['sendInternal'](SID, h.cwd, '启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    await h.manager.setCompactWindow(200000);
    const flags = f.readTrace().filter(t => t.flags?.env);
    expect(flags.at(-1)?.flags).toEqual({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' }, autoCompactEnabled: true });
    const ctx = await h.manager.refreshContext(SID, h.cwd);
    expect(ctx?.autoCompactThreshold).toBe(200000 - 33000);
  }, 30_000);
});
