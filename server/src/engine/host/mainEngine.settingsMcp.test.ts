// 项2：Claude 会话级 MCP 开关对照用例（应有行为以 main 为准）
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { settingsFixture, SID, until, type EngineName } from './settingsFixture.js';

const OTHER_ENGINES: readonly [EngineName, SessionConfig][] = [
  ['codex', { model: 'gpt-5.3-codex', effort: 'low', engine: 'codex' }],
  ['pi', { model: 'test/sonnet', effort: 'low', engine: 'pi' }],
  ['agy', { model: 'gemini-4-hydrogen', effort: 'low', engine: 'agy' }],
];

describe('新引擎项2：Claude 会话级 MCP 开关', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('运行中开关 MCP：应下发 mcp_toggle 并返回更新后的 mcpServers', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    const h = f.boot();

    h.manager['sendInternal'](SID, h.cwd, '先启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '先启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    const offUsage = await h.manager.toggleMcp(SID, 'demo', false);
    expect(f.readTrace().filter(t => t.mcpToggle).at(-1)?.mcpToggle).toEqual({ server: 'demo', enabled: false });
    expect(offUsage?.mcpServers?.find(s => s.name === 'demo')?.status).toBe('disabled');

    const onUsage = await h.manager.toggleMcp(SID, 'demo', true);
    expect(f.readTrace().filter(t => t.mcpToggle).at(-1)?.mcpToggle).toEqual({ server: 'demo', enabled: true });
    expect(onUsage?.mcpServers?.find(s => s.name === 'demo')?.status).toBe('connected');
  }, 30_000);

  it('空闲时开关 MCP 并在重启后保持', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    let h = f.boot();

    h.manager['sendInternal'](SID, h.cwd, '先启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '先启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    // 停掉 runner 模拟空闲无进程
    const r = h.manager['runners'].get(SID)!;
    r.shutdown();
    await until(() => r.exited && !h.manager['runners'].has(SID), 'idle exit');

    const idleOff = await h.manager.toggleMcp(SID, 'demo', false, h.cwd);
    expect(idleOff?.mcpServers?.find(s => s.name === 'demo')?.status).toBe('disabled');

    // 重启后保持
    await h.close();
    h = f.boot();
    const afterRestart = await h.manager.refreshContext(SID, h.cwd);
    expect(afterRestart?.mcpServers?.find(s => s.name === 'demo')?.status).toBe('disabled');
  }, 30_000);

  it('下发失败时抛出 502 且界面状态不显示已切换', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    const h = f.boot();

    h.manager['sendInternal'](SID, h.cwd, '先启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '先启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    const before = await h.manager.refreshContext(SID, h.cwd);
    expect(before?.mcpServers?.find(s => s.name === 'demo')?.status).toBe('connected');

    await expect(h.manager.toggleMcp(SID, 'fail-mcp', false)).rejects.toMatchObject({ status: 502 });
    const cached = h.manager.getContext(SID);
    expect(cached?.mcpServers?.find(s => s.name === 'demo')?.status).toBe('connected');
    expect(cached?.mcpServers?.find(s => s.name === 'fail-mcp')).toBeUndefined();
  }, 30_000);

  it.each(OTHER_ENGINES)('其他引擎（%s）切换 MCP 仍明确拒绝', async (engine, cfg) => {
    const f = settingsFixture(engine, cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();

    h.manager['sendInternal'](SID, h.cwd, '先启动', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '先启动') && h.manager['runners'].get(SID)?.status === 'idle', `${engine} start`);

    await expect(h.manager.toggleMcp(SID, 'demo', false)).rejects.toMatchObject({
      status: 400,
      message: '当前引擎不支持切换 MCP',
    });
  }, 30_000);
});
