// 项3：会话级 / 全局 Skill 开关对照用例（开启、手动、关闭、移除）
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeSession } from '../adapters/claude/session.js';
import { settingsFixture, SID, until } from './settingsFixture.js';

describe('新引擎项3：Skill 开关（开启、手动、关闭、移除）', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function createDiskSkill(base: string, name = 'demo-skill', parent = '.agents') {
    const dir = path.join(base, parent, 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: demo\n---\nhello\n`);
  }

  it.each(['用户级', '项目级'])('%s 经 Manager 设置 Skill（开启、手动、关闭、移除）：应立即下发 apply_flag_settings，面板与实际一致，重启与放回后仍为关闭', async scope => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    const project = scope === '项目级';
    const base = project ? f.cwd : f.home;
    createDiskSkill(base);

    let h = f.boot();
    const client = { send: () => {} } as never;
    h.manager.addClient(client);
    h.manager.handle(client, { t: 'subscribe', sessionId: SID });
    h.manager['sendInternal'](SID, h.cwd, '启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    for (const mode of ['on', 'user-invocable-only', 'off'] as const) {
      await h.manager.setSkillMode('demo-skill', mode);
      const flags = f.readTrace().filter(t => t.flags?.skillOverrides);
      expect(flags.at(-1)?.flags.skillOverrides['demo-skill']).toBe(mode);
      const ctx = await h.manager.refreshContext(SID, h.cwd);
      expect(ctx?.skills.find(s => s.name === 'demo-skill')).toMatchObject({ mode, onDisk: true, removable: true });
    }

    const removed = await h.manager.removeSkill(SID, 'demo-skill', h.cwd);
    expect(removed.backup).toBeTruthy();
    const flagsAfterRemove = f.readTrace().filter(t => t.flags?.skillOverrides);
    expect(flagsAfterRemove.at(-1)?.flags.skillOverrides['demo-skill']).toBe('off');
    const ctxAfterRemove = await h.manager.refreshContext(SID, h.cwd);
    expect(ctxAfterRemove?.skills.find(s => s.name === 'demo-skill')).toBeUndefined();

    await h.close();
    h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '重启后', { model: 'sonnet', effort: 'low' }, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '重启后') && h.manager['runners'].get(SID)?.status === 'idle', 'restart');
    expect(fs.existsSync(path.join(base, '.agents', 'skills', 'demo-skill'))).toBe(false);
    // 移除后保留关闭状态，同名技能放回来不会自己启用。
    expect(f.readTrace().filter(t => t.start).at(-1)?.settings.skillOverrides?.['demo-skill']).toBe('off');

    await h.close();
    createDiskSkill(base);
    h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '放回后', { model: 'sonnet', effort: 'low' }, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '放回后') && h.manager['runners'].get(SID)?.status === 'idle', 'restored');
    expect(f.readTrace().filter(t => t.start).at(-1)?.settings.skillOverrides?.['demo-skill']).toBe('off');
    const ctxRestored = await h.manager.refreshContext(SID, h.cwd);
    expect(ctxRestored?.skills.find(s => s.name === 'demo-skill')).toMatchObject({ mode: 'off', onDisk: true });
  }, 45_000);

  it.each(['Claude 配置目录', '项目 .claude/skills', '主目录 .claude/skills'])('只存在于%s的 Skill：面板不给移除入口', async where => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    if (where === 'Claude 配置目录') createDiskSkill(f.claudeDir, 'demo-skill', '');
    else createDiskSkill(where.startsWith('项目') ? f.cwd : f.home, 'demo-skill', '.claude');

    const h = f.boot();
    const client = { send: () => {} } as never;
    h.manager.addClient(client);
    h.manager.handle(client, { t: 'subscribe', sessionId: SID });
    const row = (skills?: Array<{ name: string; removable?: boolean }>) => skills?.find(s => s.name === 'demo-skill');
    expect(row(h.manager['buildStaticEngineContext'](SID, h.cwd, 'claude').skills)?.removable).not.toBe(true);
    h.manager['sendInternal'](SID, h.cwd, '启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');
    // 假 CLI 的 init 会报出 demo-skill，面板有这一行，只是不能移除。
    const live = row((await h.manager.refreshContext(SID, h.cwd))?.skills);
    expect(live).toBeDefined();
    expect(live?.removable).not.toBe(true);
    h.manager['updateSkillContext'](SID);
    expect(row(h.manager['contextCache'].get(SID)?.skills)?.removable).not.toBe(true);
    await expect(h.manager.removeSkill(SID, 'demo-skill', h.cwd)).rejects.toThrow('找不到可移除的共享技能');
  }, 30_000);

  it.each(['on', 'user-invocable-only'] as const)('经新引擎会话级 PATCH resources.skills 设置为 %s：返回 422 或 500，不留未生效值，会话与重启后均可继续', async mode => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    createDiskSkill(f.cwd);

    let h = f.boot();
    const idle = () => h.manager['runners'].get(SID)?.status === 'idle';
    h.manager['sendInternal'](SID, h.cwd, '启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && idle(), 'start');

    const res = await h.patchSession({ resources: { skills: { 'demo-skill': mode } } });
    expect([422, 500]).toContain(res.status);
    // 设置记录里没有留下未生效的 resources.skills 值
    expect(h.dual.local.store.get(SID)?.resources?.skills?.['demo-skill']).toBeUndefined();

    // 报错后会话还能继续发消息并正常完成
    h.manager['sendInternal'](SID, h.cwd, '报错后继续', { model: 'sonnet', effort: 'low' }, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '报错后继续') && idle(), 'after error');

    // 重启后也能正常继续且无未生效残留
    await h.close();
    h = f.boot();
    expect(h.dual.local.store.get(SID)?.resources?.skills?.['demo-skill']).toBeUndefined();
    h.manager['sendInternal'](SID, h.cwd, '重启后继续', { model: 'sonnet', effort: 'low' }, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '重启后继续') && h.manager['runners'].get(SID)?.status === 'idle', 'after restart');
  }, 30_000);

  it('Skill、压缩窗口、超强模式、思考强度接连修改：子进程最终收到的设置与重启后一致', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    createDiskSkill(f.cwd);

    let h = f.boot();
    const client = { send: () => {} } as never;
    h.manager.addClient(client);
    h.manager.handle(client, { t: 'subscribe', sessionId: SID });
    h.manager['sendInternal'](SID, h.cwd, '启动', { model: 'sonnet', effort: 'low', ultracode: false }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    // 接连修改四类设置
    await h.manager.setSkillMode('demo-skill', 'user-invocable-only');
    await h.manager.setCompactWindow(180000);
    h.manager.handle(client, { t: 'config', sessionId: SID, config: { model: 'sonnet', effort: 'high', ultracode: true } });
    await until(() => {
      const flags = f.readTrace().filter(t => t.flags);
      return flags.some(t => t.flags.effortLevel === 'high' && t.flags.ultracode === true);
    }, 'effort + ultracode applied');

    const ctx = await h.manager.refreshContext(SID, h.cwd);
    expect(ctx?.skills.find(s => s.name === 'demo-skill')?.mode).toBe('user-invocable-only');
    expect(ctx?.autoCompactThreshold).toBe(180000 - 33000);
    const runner = h.manager['runners'].get(SID)!;
    const settings = await runner.request('get_settings') as { applied?: { effort?: string; ultracode?: boolean }; effective?: { skillOverrides?: Record<string, string> } };
    expect(settings.applied?.effort).toBe('high');
    expect(settings.applied?.ultracode).toBe(true);
    expect(settings.effective?.skillOverrides?.['demo-skill']).toBe('user-invocable-only');

    // 重启后验证四类设置全部保持
    await h.close();
    h = f.boot();
    const saved = h.manager['configs']!.get(SID)!;
    expect(saved.effort).toBe('high');
    expect(saved.ultracode).toBe(true);
    h.manager['sendInternal'](SID, h.cwd, '重启后', saved, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '重启后') && h.manager['runners'].get(SID)?.status === 'idle', 'restart');
    const lastStart = f.readTrace().filter(t => t.start).at(-1);
    expect(lastStart?.effort).toBe('high');
    expect(lastStart?.settings.ultracode).toBe(true);
    expect(lastStart?.settings.skillOverrides?.['demo-skill']).toBe('user-invocable-only');
    expect(lastStart?.settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('180000');
    expect(lastStart?.settings.autoCompactEnabled).toBe(true);
  }, 45_000);

  it('移除只隐藏本项目，同名技能仍在其他项目显示，放回后不自动解禁', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    const other = path.join(f.root, 'other');
    createDiskSkill(f.cwd);
    createDiskSkill(other);
    const h = f.boot();
    const row = (cwd: string) => h.manager['buildStaticEngineContext'](SID, cwd, 'claude').skills.find(s => s.name === 'demo-skill');
    await h.manager.setSkillMode('demo-skill', 'off');
    expect(row(f.cwd)).toMatchObject({ onDisk: true, mode: 'off' });
    await h.manager.removeSkill(SID, 'demo-skill', f.cwd);
    expect(row(other)).toMatchObject({ onDisk: true, mode: 'off' });
    expect(row(f.cwd)).toBeUndefined();
    createDiskSkill(f.cwd);
    expect(row(f.cwd)).toMatchObject({ onDisk: true, mode: 'off' });
    expect(row(other)).toMatchObject({ onDisk: true, mode: 'off' });
  });

  it('压缩轮换不得用上次成功值覆盖宿主最新窗口', async () => {
    const cfg = { model: 'sonnet', effort: 'low' as const };
    const f = settingsFixture('claude', cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '启动', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && h.manager['runners'].get(SID)?.status === 'idle');
    await h.manager.setCompactWindow(180000);
    expect((await h.manager.refreshContext(SID, h.cwd))?.autoCompactThreshold).toBe(147000);
    await h.manager.setCompactWindow(999999);
    expect((await h.manager.refreshContext(SID, h.cwd))?.autoCompactThreshold).toBe(147000);
    h.manager['sendInternal'](SID, h.cwd, '/compact', cfg, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().filter(t => t.start).length >= 3);
    expect(f.readTrace().filter(t => t.start).slice(1).map(t => t.settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW)).toEqual(['999999', '999999']);
  }, 30_000);

  it('主动读取 get_settings 可见外部变动', async () => {
    const cfg = { model: 'sonnet', effort: 'low' as const };
    const f = settingsFixture('claude', cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '启动', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => h.manager['settingsCache'].get(SID)?.ultracodeAvailable);
    fs.writeFileSync(path.join(f.claudeDir, 'external.json'), JSON.stringify({ skillOverrides: { external: 'off' } }));
    const live = h.dual.local.registry.peekLocal(SID)?.live;
    if (!(live instanceof ClaudeSession)) throw new Error('无活动 Claude 进程');
    const request = vi.spyOn(live['cli'], 'request');
    await h.manager.refreshContext(SID, h.cwd);
    expect(request.mock.calls.filter(([op]) => op === 'get_settings')).toHaveLength(1);
    expect(await h.manager['runners'].get(SID)!.request('get_settings')).toMatchObject({ effective: { skillOverrides: { external: 'off' } } });
  }, 30_000);

  it('窗口拒绝不能作废仍在途的超强模式回读', async () => {
    const cfg = { model: 'sonnet', effort: 'low' as const, ultracode: true };
    const f = settingsFixture('claude', cfg);
    cleanups.push(() => f.dispose());
    const h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '启动', cfg, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => h.manager['settingsCache'].get(SID)?.ultracodeAvailable && h.manager['runners'].get(SID)?.status === 'idle');
    const live = h.dual.local.registry.peekLocal(SID)?.live;
    if (!(live instanceof ClaudeSession)) throw new Error('无活动 Claude 进程');
    h.manager['settingsCache'].delete(SID);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(live['cli'], 'request').mockImplementationOnce(async () => {
      await gate;
      return { applied: { ultracode: false, ultracodeAvailable: false } };
    });
    const pending = live['refreshSettings']();
    try {
      await expect(live.applyFlagSettings({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '999999' } })).rejects.toThrow();
    } finally { release(); }
    await pending;
    expect(f.readTrace().some(t => t.flags?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '999999')).toBe(true);
    await until(() => h.manager['settingsCache'].get(SID)?.ultracodeAvailable, '超强模式回读');
    expect(h.manager['settingsCache'].get(SID)?.ultracode).toBe(true);
  }, 30_000);

  it('apply_flag_settings 下发失败时发出提示，且不拦截后续消息', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());

    const h = f.boot();
    const warnings: string[] = [];
    const client = { send(m: { t: string; error?: string }) {
      if (m.t === 'status' && m.error) warnings.push(m.error);
    } } as never;
    h.manager.addClient(client);
    h.manager.handle(client, { t: 'subscribe', sessionId: SID });
    h.manager['sendInternal'](SID, h.cwd, '启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    // 999999 触发假 CLI 拒绝 apply_flag_settings
    await h.manager.setCompactWindow(999999);
    await until(() => warnings.some(w => w.includes('设置失败')), 'warning emitted');

    // 失败提示后消息仍能正常发送并完成
    h.manager['sendInternal'](SID, h.cwd, '失败后照常发送', { model: 'sonnet', effort: 'low' }, { msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '失败后照常发送') && h.manager['runners'].get(SID)?.status === 'idle', 'next turn ok');
  }, 30_000);
});
