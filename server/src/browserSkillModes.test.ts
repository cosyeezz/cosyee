import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_SKILLS, type SkillMode } from '@cosyee/shared';
import { Manager } from './claude/manager.js';

// 官方 agent-browser skill 默认关掉，只留 cosyee:browser 作为浏览器入口；用户自己设过的以用户为准
describe('官方 agent-browser skill 默认关闭', () => {
  // 内置 skill（cosyee:browser、cosyee:ship…）没设过时下发为「开」
  const ON = Object.fromEntries(BUILTIN_SKILLS.map((n) => [n, 'on']));
  const make = (stored: Record<string, SkillMode> | null, disk: string[], synced: string[] = []) => {
    const m = new Manager((stored ? { skills: { get: () => stored } } : {}) as never) as any;
    m.scanDiskSkills = () => disk.map((name) => ({ name }));
    m.scanSyncedSkills = () => new Map(synced.map((n) => [n, `/s/${n}`]));
    return (): Record<string, SkillMode> => m.skillModes('sid', '/w');
  };

  it('磁盘上有、用户没设过：关掉（含插件里的同名 skill）', () => {
    expect(make({ foo: 'on' }, ['agent-browser', 'vercel:agent-browser', 'foo'])()).toEqual({
      foo: 'on',
      ...ON,
      'agent-browser': 'off',
      'vercel:agent-browser': 'off',
    });
  });

  it('用户设过的不动', () => {
    expect(make({ 'agent-browser': 'on' }, ['agent-browser', 'x:agent-browser'])()).toEqual({ 'agent-browser': 'on', ...ON });
    expect(make({ 'x:agent-browser': 'on' }, ['agent-browser', 'x:agent-browser'])()).toEqual({ 'x:agent-browser': 'on', ...ON, 'agent-browser': 'off' });
  });

  it('磁盘上没有不加；没有 skill 设置存储时不改', () => {
    expect(make({}, ['foo'])()).toEqual({ ...ON });
    expect(make(null, ['agent-browser'])()).toEqual({ ...ON });
  });

  it('办公 / 工具包开着时，同类的外部 skill（云端同步、插件、全局）一律关掉；包关掉后恢复用户设置', () => {
    const disk = ['pdf', 'document-skills:xlsx', 'find-docs', 'foo'];
    const synced = ['anthropic-skills:docx', 'anthropic-skills:pdf', 'anthropic-skills:skill-creator'];
    const dup = { pdf: 'off', 'document-skills:xlsx': 'off', 'find-docs': 'off', 'anthropic-skills:docx': 'off', 'anthropic-skills:pdf': 'off' };
    expect(make({}, disk, synced)()).toEqual({ ...ON, ...dup });
    // 以前设成「开」的也关：它们不再作为选项出现
    expect(make({ 'anthropic-skills:pdf': 'on' }, disk, synced)()).toEqual({ ...ON, ...dup });
    expect(make({ 'cosyee:offices': 'off', 'anthropic-skills:pdf': 'on' }, disk, synced)()).toEqual({
      ...ON,
      'cosyee:offices': 'off',
      'anthropic-skills:pdf': 'on',
      'find-docs': 'off',
    });
  });

  it('内置的 cosyee:browser 默认开启，存下的「手动」生效，也能改', async () => {
    const stored: Record<string, SkillMode> = { 'cosyee:browser': 'user-invocable-only' };
    expect(make(stored, [])()).toEqual({ ...ON, 'cosyee:browser': 'user-invocable-only' });
    const setMany = vi.fn();
    const m = new Manager({ skills: { get: () => ({}), setMany } } as never);
    await m.setSkillModes({ 'cosyee:browser': 'off', pdf: 'off' });
    expect(setMany).toHaveBeenCalledWith({ 'cosyee:browser': 'off', pdf: 'off' });
  });
});
