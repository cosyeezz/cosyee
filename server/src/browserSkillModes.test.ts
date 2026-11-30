import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_SKILLS, type SkillMode } from '@cosyee/shared';
import { Manager } from './claude/manager.js';

// 官方 agent-browser skill 默认关掉，只留 cosyee:browser 作为浏览器入口；用户自己设过的以用户为准
describe('官方 agent-browser skill 默认关闭', () => {
  // 内置 skill（cosyee:browser、cosyee:ship…）始终下发为「开」
  const ON = Object.fromEntries(BUILTIN_SKILLS.map((n) => [n, 'on']));
  const make = (stored: Record<string, SkillMode> | null, disk: string[]) => {
    const m = new Manager((stored ? { skills: { get: () => stored } } : {}) as never) as any;
    m.scanDiskSkills = () => disk.map((name) => ({ name }));
    return (): Record<string, SkillMode> => m.skillModes('sid', '/w');
  };

  it('磁盘上有、用户没设过：关掉（含插件里的同名 skill）', () => {
    expect(make({ pdf: 'on' }, ['agent-browser', 'vercel:agent-browser', 'pdf'])()).toEqual({
      pdf: 'on',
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
    expect(make({}, ['pdf'])()).toEqual({ ...ON });
    expect(make(null, ['agent-browser'])()).toEqual({ ...ON });
  });

  it('内置的 cosyee:browser 始终开启：存下的「手动」不生效，也改不了', async () => {
    const stored: Record<string, SkillMode> = { 'cosyee:browser': 'user-invocable-only' };
    expect(make(stored, [])()).toEqual({ ...ON });
    const setMany = vi.fn();
    const m = new Manager({ skills: { get: () => ({}), setMany } } as never);
    await m.setSkillModes({ 'cosyee:browser': 'off' });
    expect(setMany).not.toHaveBeenCalled();
    await m.setSkillModes({ 'cosyee:browser': 'off', pdf: 'off' });
    expect(setMany).toHaveBeenCalledWith({ pdf: 'off' });
  });
});

describe('内置 skill 自我优化参与名单（evolveSkills / setEvolveSkill）', () => {
  it('非源码模式返回 null，setEvolveSkill 抛 409', () => {
    const m = new Manager({ sourceMode: false } as never);
    expect(m.evolveSkills()).toBeNull();
    expect(() => m.setEvolveSkill('cosyee:video', false)).toThrow(/源码模式/);
  });

  it('源码模式保存名单、重渲染插件目录、更新 contextCache 并推送给订阅者', () => {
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
