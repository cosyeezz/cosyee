// 项3：会话级 / 全局 Skill 开关对照用例（开启、手动、关闭、移除）
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { settingsFixture, SID, until } from './settingsFixture.js';

describe('新引擎项3：Skill 开关（开启、手动、关闭、移除）', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function createDiskSkill(claudeDir: string, name = 'demo-skill') {
    const dir = path.join(claudeDir, 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: demo\n---\nhello\n`);
  }

  it('经 Manager 设置 Skill（开启、手动、关闭、移除）：应立即下发 apply_flag_settings，面板与实际一致，重启保持', async () => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    createDiskSkill(f.claudeDir);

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
      expect(ctx?.skills.find(s => s.name === 'demo-skill')?.mode).toBe(mode);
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
    expect(fs.existsSync(path.join(f.claudeDir, 'skills', 'demo-skill'))).toBe(false);
    expect(f.readTrace().filter(t => t.start).at(-1)?.settings.skillOverrides?.['demo-skill']).toBeUndefined();
  }, 30_000);

  it.each(['on', 'user-invocable-only', 'off'] as const)('经新引擎会话级 PATCH resources.skills 设置为 %s：不应被拒', async mode => {
    const f = settingsFixture('claude', { model: 'sonnet', effort: 'low' });
    cleanups.push(() => f.dispose());
    createDiskSkill(f.claudeDir);

    const h = f.boot();
    h.manager['sendInternal'](SID, h.cwd, '启动', { model: 'sonnet', effort: 'low' }, { isNew: true, msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => t.user === '启动') && h.manager['runners'].get(SID)?.status === 'idle', 'start');

    const res = await h.patchSession({ resources: { skills: { 'demo-skill': mode } } });
    console.log(`[V2_SKILL_PATCH:${mode}]`, JSON.stringify(res));
    expect(res.status).toBe(200);
    expect(res.body.fields?.skills?.error).toBeUndefined();
  }, 30_000);
});
