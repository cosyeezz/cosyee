import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_SKILLS, type SkillMode } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { HttpError } from './workspaces.js';

describe('内置 skill 整合、云端不可用集合与 API 保护', () => {
  // 内置 skill（cosyee:browser、cosyee:ship…）没设过时下发为「开」
  const ON = Object.fromEntries(BUILTIN_SKILLS.map((n) => [n, 'on']));
  // 云端同步但在本应用一定不可用的 skill，一律强制 off
  const UNUSABLE_OFF: Record<string, SkillMode> = {
    'anthropic-skills:built-in-browser': 'off',
    'anthropic-skills:chrome-browser': 'off',
    'anthropic-skills:computer-use': 'off',
    'anthropic-skills:import-memory': 'off',
  };

  const makeManager = (stored: Record<string, SkillMode> | null, disk: string[] = [], synced: string[] = []) => {
    const setMany = vi.fn();
    const m = new Manager((stored ? { skills: { get: () => stored, setMany } } : {}) as never) as any;
    m.scanDiskSkills = () => disk.map((name) => ({ name }));
    m.scanSyncedSkills = () => new Map(synced.map((n) => [n, `/s/${n}`]));
    return { m, setMany, modes: (): Record<string, SkillMode> => m.skillModes('sid', '/w') };
  };

  it('cosyee:browser 开启时，agent-browser / built-in-browser / chrome-browser 一律强制关闭（即使用户以前设过 on）', () => {
    expect(makeManager({ foo: 'on', 'agent-browser': 'on', 'built-in-browser': 'on' }, ['agent-browser', 'vercel:agent-browser', 'foo']).modes()).toEqual({
      foo: 'on',
      ...ON,
      ...UNUSABLE_OFF,
      'agent-browser': 'off',
      'vercel:agent-browser': 'off',
      'built-in-browser': 'off',
    });
  });

  it('cosyee:browser 关掉后，agent-browser 恢复默认关闭/尊重用户设置；云端 built-in-browser / chrome-browser 仍强制关闭', () => {
    // 没设过：agent-browser 默认 off
    expect(makeManager({ 'cosyee:browser': 'off' }, ['agent-browser', 'x:agent-browser']).modes()).toEqual({
      ...ON,
      ...UNUSABLE_OFF,
      'cosyee:browser': 'off',
      'agent-browser': 'off',
      'x:agent-browser': 'off',
    });
    // 用户设过：以用户为准
    expect(makeManager({ 'cosyee:browser': 'off', 'agent-browser': 'on' }, ['agent-browser', 'x:agent-browser']).modes()).toEqual({
      ...ON,
      ...UNUSABLE_OFF,
      'cosyee:browser': 'off',
      'agent-browser': 'on',
    });
    expect(makeManager({ 'cosyee:browser': 'off', 'x:agent-browser': 'on' }, ['agent-browser', 'x:agent-browser']).modes()).toEqual({
      ...ON,
      ...UNUSABLE_OFF,
      'cosyee:browser': 'off',
      'x:agent-browser': 'on',
      'agent-browser': 'off',
    });
  });

  it('cosyee:ship 开启时，外部 ship 强制关闭；cosyee:ship 关掉后恢复', () => {
    expect(makeManager({ ship: 'on' }, ['ship']).modes()).toEqual({
      ...ON,
      ...UNUSABLE_OFF,
      ship: 'off',
    });
    expect(makeManager({ 'cosyee:ship': 'off', ship: 'on' }, ['ship']).modes()).toEqual({
      ...ON,
      ...UNUSABLE_OFF,
      'cosyee:ship': 'off',
      ship: 'on',
    });
  });

  it('磁盘上没有不加额外项；没有 skill 设置存储时不改', () => {
    expect(makeManager({}, ['foo']).modes()).toEqual({ ...ON, ...UNUSABLE_OFF });
    expect(makeManager(null, ['agent-browser']).modes()).toEqual({ ...ON });
  });

  it('办公 / 工具包开着时，同类外部 skill（云端同步、插件、全局、裸名遗留键）一律关掉；包关掉后恢复用户设置', () => {
    const disk = ['pdf', 'document-skills:xlsx', 'find-docs', 'foo'];
    const synced = ['anthropic-skills:docx', 'anthropic-skills:pdf', 'anthropic-skills:skill-creator'];
    const dup = { pdf: 'off', 'document-skills:xlsx': 'off', 'find-docs': 'off', 'anthropic-skills:docx': 'off', 'anthropic-skills:pdf': 'off' };
    expect(makeManager({}, disk, synced).modes()).toEqual({ ...ON, ...UNUSABLE_OFF, ...dup });
    // 以前设成「开」的（含裸名遗留键 xlsx）也强制关
    expect(makeManager({ 'anthropic-skills:pdf': 'on', xlsx: 'on' }, disk, synced).modes()).toEqual({
      ...ON,
      ...UNUSABLE_OFF,
      ...dup,
      xlsx: 'off',
    });
    expect(makeManager({ 'cosyee:offices': 'off', 'anthropic-skills:pdf': 'on' }, disk, synced).modes()).toEqual({
      ...ON,
      ...UNUSABLE_OFF,
      'cosyee:offices': 'off',
      'anthropic-skills:pdf': 'on',
      'find-docs': 'off',
    });
  });

  it('云端不可用集合不论内置开关一律强制 off；无磁盘对应的裸名遗留键强制 off；磁盘自建同名 skill 与其它云端 skill 不误杀', () => {
    const synced = [
      'anthropic-skills:built-in-browser',
      'anthropic-skills:chrome-browser',
      'anthropic-skills:computer-use',
      'anthropic-skills:import-memory',
      'anthropic-skills:docs',
      'anthropic-skills:google-workspace',
      'anthropic-skills:morning',
      'anthropic-skills:setup-writing-style',
      'anthropic-skills:deep-research',
      'anthropic-skills:skill-creator',
    ];
    // 全部内置都关掉，云端不可用集合依然强制 off；裸名遗留键 import-memory（无磁盘）也强制 off；磁盘自建 computer-use 保留 on
    const stored: Record<string, SkillMode> = {
      'cosyee:browser': 'off',
      'cosyee:offices': 'off',
      'cosyee:toolkit': 'off',
      'cosyee:ship': 'off',
      'anthropic-skills:computer-use': 'on',
      'import-memory': 'on',
      'computer-use': 'on',
      'anthropic-skills:docs': 'on',
    };
    expect(makeManager(stored, ['computer-use'], synced).modes()).toEqual({
      ...ON,
      ...stored,
      ...UNUSABLE_OFF,
      'import-memory': 'off',
      'computer-use': 'on',
      'anthropic-skills:docs': 'on',
    });
  });

  it('内置的 cosyee:browser 默认开启，存下的「手动」生效，也能改', async () => {
    const stored: Record<string, SkillMode> = { 'cosyee:browser': 'user-invocable-only' };
    expect(makeManager(stored, []).modes()).toEqual({ ...ON, ...UNUSABLE_OFF, 'cosyee:browser': 'user-invocable-only' });
    const { m, setMany } = makeManager({}, []);
    await m.setSkillModes({ 'cosyee:browser': 'off', foo: 'off' });
    expect(setMany).toHaveBeenCalledWith({ 'cosyee:browser': 'off', foo: 'off' });
  });

  it('API 兜底：setSkillMode / setSkillModes / removeSkill 拒绝被隐藏管理的 skill，内置关掉后允许操作', async () => {
    const { m, setMany } = makeManager({}, ['ship', 'agent-browser', 'pdf']);
    for (const blocked of [
      'pdf',
      'anthropic-skills:xlsx',
      'ship',
      'agent-browser',
      'anthropic-skills:computer-use',
      'anthropic-skills:import-memory',
      'anthropic-skills:built-in-browser',
      'anthropic-skills:chrome-browser',
      'computer-use',
    ]) {
      await expect(m.setSkillMode(blocked, 'on')).rejects.toBeInstanceOf(HttpError);
      await expect(m.setSkillMode(blocked, 'on')).rejects.toMatchObject({ status: 400 });
    }
    // 批量中包含任一被隐藏项时整体拒绝，不落盘
    await expect(m.setSkillModes({ foo: 'off', pdf: 'off' })).rejects.toMatchObject({ status: 400 });
    expect(setMany).not.toHaveBeenCalled();

    // removeSkill 也拒绝当前被整合或不可用的 skill
    await expect(m.removeSkill('sid', 'ship', '/w')).rejects.toMatchObject({ status: 400 });
    await expect(m.removeSkill('sid', 'agent-browser', '/w')).rejects.toMatchObject({ status: 400 });
    await expect(m.removeSkill('sid', 'anthropic-skills:computer-use', '/w')).rejects.toMatchObject({ status: 400 });
    await expect(m.removeSkill('sid', 'computer-use', '/w')).rejects.toMatchObject({ status: 400 });

    // 内置关掉后，对应外部 skill 恢复可操作；磁盘上真实存在的自建 computer-use 也可操作
    const { m: m2, setMany: setMany2 } = makeManager(
      { 'cosyee:ship': 'off', 'cosyee:browser': 'off', 'cosyee:offices': 'off' },
      ['ship', 'agent-browser', 'computer-use'],
    );
    await m2.setSkillModes({ ship: 'off', 'agent-browser': 'on', 'anthropic-skills:xlsx': 'on', 'computer-use': 'off' });
    expect(setMany2).toHaveBeenCalledWith({ ship: 'off', 'agent-browser': 'on', 'anthropic-skills:xlsx': 'on', 'computer-use': 'off' });
    // 但云端 built-in-browser / computer-use 依然拒绝
    await expect(m2.setSkillMode('anthropic-skills:built-in-browser', 'on')).rejects.toMatchObject({ status: 400 });
    await expect(m2.setSkillMode('anthropic-skills:computer-use', 'on')).rejects.toMatchObject({ status: 400 });
  });
});
