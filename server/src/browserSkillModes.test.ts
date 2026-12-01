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

describe('内置 skill 自我优化参与名单（evolveSkills / setEvolveSkill）', () => {
  it('服务模式与源码模式均返回名单（自动排除 cosyee:evolve / 旧名），并拒绝将 evolve 本身加入名单', () => {
    let saved: string[] = ['cosyee:browser', 'cosyee:skill-evolve', 'cosyee:evolve'];
    const m = new Manager({
      sourceMode: false,
      skills: {
        get: () => ({}),
        set: () => {},
        setMany: () => {},
        remove: () => {},
        getEvolve: () => saved,
        setEvolve: (names: string[]) => { saved = names; },
      },
    } as never);
    expect(m.evolveSkills()).toEqual(['cosyee:browser']);
    expect(() => m.setEvolveSkill('cosyee:evolve', true)).toThrow(/不参与自我优化/);
    expect(() => m.setEvolveSkill('cosyee:skill-evolve', true)).toThrow(/不参与自我优化/);
    expect(m.setEvolveSkill('cosyee:video', true)).toEqual(['cosyee:browser', 'cosyee:video']);
  });

  it('保存名单、重渲染插件目录、更新 contextCache 并推送给订阅者', () => {
    let saved: string[] = ['cosyee:browser', 'cosyee:video'];
    const pluginDir = vi.fn(() => '/tmp/plugin');
    const m = new Manager({
      sourceMode: true,
      pluginDir,
      skills: {
        get: () => ({}),
        set: () => {},
        setMany: () => {},
        remove: () => {},
        getEvolve: () => saved,
        setEvolve: (names: string[]) => { saved = names; },
      },
    } as never) as any;

    const sent: unknown[] = [];
    const client = { send: (msg: unknown) => sent.push(msg) };
    m.subs.set('s1', new Set([client]));
    m.contextCache.set('s1', {
      usedTokens: 0,
      totalTokens: 100,
      percent: 0,
      untilAutocompact: null,
      categories: [],
      mcpTools: [],
      agents: [],
      skills: [
        { name: 'cosyee:video', mode: 'on', tokens: 10, source: 'plugin', evolve: true },
        { name: 'alpha', mode: 'on', tokens: 5, source: 'userSettings' },
      ],
      mcpServers: [],
      at: 1,
    });

    expect(m.evolveSkills()).toEqual(['cosyee:browser', 'cosyee:video']);
    expect(() => m.setEvolveSkill('alpha', true)).toThrow(/内置/);

    const next = m.setEvolveSkill('cosyee:video', false);
    expect(next).toEqual(['cosyee:browser']);
    expect(saved).toEqual(['cosyee:browser']);
    expect(pluginDir).toHaveBeenCalledTimes(1);
    expect(m.contextCache.get('s1').skills[0].evolve).toBe(false);
    expect(sent).toHaveLength(1);
    expect((sent[0] as any).t).toBe('context');
    expect((sent[0] as any).usage.skills[0].evolve).toBe(false);
  });
});
