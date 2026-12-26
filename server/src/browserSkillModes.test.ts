import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_SKILLS, type SkillMode } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { HttpError } from './workspaces.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

describe('内置 skill 整合、云端不可用集合与 API 保护', () => {
  // 内置 skill（cosyee:browser、cosyee:ship…）没设过时下发为「开」
  const ON = Object.fromEntries(BUILTIN_SKILLS.map((n) => [n, 'on']));
  // 云端同步但在本应用一定不可用的 skill，一律强制 off
  const UNUSABLE_OFF: Record<string, SkillMode> = {
    'anthropic-skills:built-in-browser': 'off',
    'anthropic-skills:chrome-browser': 'off',
    'anthropic-skills:computer-use': 'off',
    'anthropic-skills:import-memory': 'off',
    'anthropic-skills:docs': 'off',
    'anthropic-skills:google-workspace': 'off',
    'anthropic-skills:morning': 'off',
    'anthropic-skills:setup-writing-style': 'off',
    'anthropic-skills:artifact-emulator': 'off',
  };

  const makeManager = (stored: Record<string, SkillMode> | null, disk: string[] = [], synced: string[] = []) => {
    const setMany = vi.fn();
    const m = new Manager({ sessionStore: testSessionStore(), dual: testDual(), ...(stored ? { skills: { get: () => stored, setMany } } : {}) } as never) as any;
    // Shared roots supply local folders. Only the CLI can report namespaced plug-ins and cloud skills.
    m.scanDiskSkills = () => disk.filter(name => !name.includes(':')).map(name => ({ name, source: 'userSettings' }));
    m.initSkills.set('sid', [...disk.filter(name => name.includes(':')), ...synced]);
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

  it('共享目录中的新技能默认手动，无磁盘项时不凭空增加，没有设置存储时不改', () => {
    expect(makeManager({}, []).modes()).toEqual({ ...ON, ...UNUSABLE_OFF });
    expect(makeManager({}, ['foo']).modes()).toEqual({ ...ON, ...UNUSABLE_OFF, foo:'user-invocable-only' });
    expect(makeManager(null, ['agent-browser']).modes()).toEqual({ ...ON });
  });

  it('办公 / 工具包开着时，同类外部 skill（云端同步、插件、全局、裸名遗留键）一律关掉；包关掉后恢复用户设置', () => {
    const disk = ['pdf', 'document-skills:xlsx', 'find-docs', 'foo'];
    const synced = ['anthropic-skills:docx', 'anthropic-skills:pdf', 'anthropic-skills:skill-creator'];
    const dup = { foo: 'user-invocable-only', pdf: 'off', 'document-skills:xlsx': 'off', 'find-docs': 'off', 'anthropic-skills:docx': 'off', 'anthropic-skills:pdf': 'off', 'anthropic-skills:skill-creator': 'off' };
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
      foo: 'user-invocable-only',
      pdf: 'user-invocable-only',
      'find-docs': 'off',
      'anthropic-skills:skill-creator': 'off',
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
      'cosyee:evolve': 'off',
      'anthropic-skills:computer-use': 'on',
      'import-memory': 'on',
      'computer-use': 'on',
      'anthropic-skills:deep-research': 'on',
    };
    expect(makeManager(stored, ['computer-use'], synced).modes()).toEqual({
      ...ON,
      ...stored,
      ...UNUSABLE_OFF,
      'import-memory': 'off',
      'computer-use': 'on',
      'anthropic-skills:deep-research': 'on',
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
    const { m, setMany } = makeManager({}, ['agent-browser', 'pdf']);
    for (const blocked of [
      'pdf',
      'anthropic-skills:xlsx',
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
    await expect(m.removeSkill('sid', 'agent-browser', '/w')).rejects.toMatchObject({ status: 400 });
    await expect(m.removeSkill('sid', 'anthropic-skills:computer-use', '/w')).rejects.toMatchObject({ status: 400 });
    await expect(m.removeSkill('sid', 'computer-use', '/w')).rejects.toMatchObject({ status: 400 });

    // 内置关掉后，对应外部 skill 恢复可操作；磁盘上真实存在的自建 computer-use 也可操作
    const { m: m2, setMany: setMany2 } = makeManager(
      { 'cosyee:browser': 'off', 'cosyee:offices': 'off' },
      ['agent-browser', 'computer-use'],
    );
    await m2.setSkillModes({ 'agent-browser': 'on', 'anthropic-skills:xlsx': 'on', 'computer-use': 'off' });
    expect(setMany2).toHaveBeenCalledWith({ 'agent-browser': 'on', 'anthropic-skills:xlsx': 'on', 'computer-use': 'off' });
    // 但云端 built-in-browser / computer-use 依然拒绝
    await expect(m2.setSkillMode('anthropic-skills:built-in-browser', 'on')).rejects.toMatchObject({ status: 400 });
    await expect(m2.setSkillMode('anthropic-skills:computer-use', 'on')).rejects.toMatchObject({ status: 400 });
  });

  describe('新出现的外部 skill 默认手动，用不了的 bundled skill 强制关', () => {
    const makeSeen = (stored: Record<string, SkillMode>, seen: string[] | undefined, disk: string[] = [], init: string[] = []) => {
      let base = seen;
      const store = {
        get: () => stored,
        setMany: vi.fn((m: Record<string, SkillMode>) => Object.assign(stored, m)),
        seen: () => base,
        addSeen: vi.fn((names: string[]) => { base = [...new Set([...(base ?? []), ...names])]; }),
      };
      const m = new Manager({ sessionStore: testSessionStore(), dual: testDual(), skills: store } as never) as any;
      m.scanDiskSkills = () => disk.filter(name => !name.includes(':')).map(name => ({ name, source: 'userSettings' }));
      m.initSkills.set('sid', [...disk.filter(name => name.includes(':')), ...init]);
      return { m, store, modes: (): Record<string, SkillMode> => m.skillModes('sid', '/w') };
    };

    it('基线未建立时仅共享目录中新导入的技能默认手动，不提升原生观测项', () => {
      expect(makeSeen({}, undefined, ['foo'], ['bar']).modes()).toEqual({ ...ON, ...UNUSABLE_OFF, foo: 'user-invocable-only' });
    });

    it('基线建立后，不在基线、也没设过的外部 skill 默认手动；cosyee: 与已设过的不受影响', () => {
      const { modes } = makeSeen({ done: 'on' }, ['old'], ['old', 'fresh', 'done', 'p:x'], ['newbundled', 'cosyee:hello']);
      expect(modes()).toEqual({
        ...ON,
        ...UNUSABLE_OFF,
        done: 'on',
        old: 'user-invocable-only',
        fresh: 'user-invocable-only',
        'p:x': 'user-invocable-only',
        newbundled: 'user-invocable-only',
      });
    });

    it('按短名设过的也不算新', () => {
      expect(makeSeen({ xlsx: 'off', 'cosyee:offices': 'off' }, [], ['anthropic-skills:xlsx']).modes()['anthropic-skills:xlsx']).toBeUndefined();
    });

    it('用户设置后不再是新的', async () => {
      const { m, modes } = makeSeen({}, [], ['fresh']);
      expect(modes().fresh).toBe('user-invocable-only');
      await m.setSkillModes({ fresh: 'on' });
      expect(modes().fresh).toBe('on');
      expect(m.newSkillNames('sid', '/w', m.skills.get(), [{ name: 'fresh' }]).size).toBe(0);
    });

    it('claude-approvals 在 init 中出现时强制关且拒绝操作；磁盘上有自建同名时不误杀', async () => {
      const { m, modes } = makeSeen({}, undefined, [], ['claude-approvals']);
      expect(modes()['claude-approvals']).toBe('off');
      await expect(m.setSkillMode('claude-approvals', 'on')).rejects.toMatchObject({ status: 400 });
      expect(makeSeen({}, undefined, ['claude-approvals'], ['claude-approvals']).modes()['claude-approvals']).toBe('user-invocable-only');
    });

    it('首次采集时建立基线：只写基线、不改已存状态', () => {
      const { m, store } = makeSeen({ a: 'on' }, undefined, ['d1', 'cosyee:hello'], ['b1']);
      m.seedSeenSkills({ sessionId: 'sid', cwd: '/w' }, [{ name: 'd1' }, { name: 'cosyee:hello' }], new Set(['anthropic-skills:s1']), { e1: 'on' });
      expect(store.addSeen).toHaveBeenCalledTimes(1);
      expect(new Set(store.seen())).toEqual(new Set(['a', 'd1', 'anthropic-skills:s1', 'b1', 'e1']));
      expect(store.setMany).not.toHaveBeenCalled();
      m.seedSeenSkills({ sessionId: 'sid', cwd: '/w' }, [], new Set(), null);
      expect(store.addSeen).toHaveBeenCalledTimes(1);
    });

    it('init 报告了启动前不知道的新 skill：给该会话补发一次完整映射，映射不变时不重复下发', () => {
      const { m } = makeSeen({}, []);
      const request = vi.fn(async () => ({}));
      m.runners.set('sid', { alive: true, request });
      m.skillFlagSettings('sid', '/w');
      m.reapplySkillModesAfterInit('sid', '/w');
      expect(request).not.toHaveBeenCalled();
      m.initSkills.set('sid', ['newbundled']);
      m.reapplySkillModesAfterInit('sid', '/w');
      expect(request).toHaveBeenCalledTimes(1);
      expect((request.mock.calls[0] as unknown[])[1]).toMatchObject({ settings: { skillOverrides: { newbundled: 'user-invocable-only' } } });
      m.reapplySkillModesAfterInit('sid', '/w');
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('cosyee:evolve 为开或手动时强制关闭外部 skill-creator；关掉 evolve 后恢复', () => {
      const { modes: mOn } = makeSeen({ 'cosyee:evolve': 'on' }, undefined, ['example:skill-creator', 'anthropic-skills:skill-creator']);
      expect(mOn()['example:skill-creator']).toBe('off');
      expect(mOn()['anthropic-skills:skill-creator']).toBe('off');

      const { modes: mManual } = makeSeen({ 'cosyee:evolve': 'user-invocable-only' }, undefined, ['example:skill-creator']);
      expect(mManual()['example:skill-creator']).toBe('off');

      const { modes: mOff } = makeSeen({ 'cosyee:evolve': 'off' }, undefined, ['example:skill-creator']);
      expect(mOff()['example:skill-creator']).toBeUndefined();
    });
  });
});
