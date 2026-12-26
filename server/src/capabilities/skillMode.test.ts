import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CapabilityMode, SkillMode, SkillPolicyView } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Manager } from '../claude/manager.js';
import type { ResourceRequest } from '../engine/contract.js';
import { testDual } from '../engine/testing/testDual.js';
import { resolveSkills } from '../engine/resources/applicationSkills.js';
import { skills as catalogSkills } from './catalog.js';
import { CapabilityService } from './service.js';
import type { Binding } from './access.js';
import {
  BUILTIN_MANUAL_SKILLS,
  BUILTIN_OVERLAP_SKILLS,
  OFFICIAL_BROWSER_SKILL,
  activeOverlapBases,
  resolveSkillMode,
} from './skillMode.js';

const toLegacy = (m: CapabilityMode): SkillMode =>
  m === 'resident' ? 'on' : m === 'disabled' ? 'off' : 'user-invocable-only';

function makeRequest(engine: ResourceRequest['type'], overrides?: Record<string, SkillMode>, ephemeral = false): ResourceRequest {
  return {
    type: engine,
    accountId: 'acc-1',
    sessionId: 'sess-1',
    cwd: '/tmp/proj',
    kind: 'chat',
    ephemeral,
    unattended: false,
    ...(overrides ? { policy: { skills: overrides } } : {}),
  };
}

describe('skillMode 唯一规则与三方对照', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setupCatalogEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-skill-mode-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    const plugin = path.join(root, 'plugin');
    for (const d of [home, project, plugin]) fs.mkdirSync(d, { recursive: true });

    const writeSkill = (base: string, name: string) => {
      const dir = path.join(base, 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${name}\n---\n正文\n`);
      return dir;
    };

    const builtinDirs = {
      'cosyee:hello': writeSkill(plugin, 'hello'),
      'cosyee:2fa': writeSkill(plugin, '2fa'),
      'cosyee:offices': writeSkill(plugin, 'offices'),
      'cosyee:browser': writeSkill(plugin, 'browser'),
      'cosyee:unknown-builtin': writeSkill(plugin, 'unknown-builtin'),
    };
    const sharedDirs = {
      'my-shared': writeSkill(path.join(project, '.agents'), 'my-shared'),
      'docx': writeSkill(path.join(project, '.agents'), 'docx'),
      'agent-browser': writeSkill(path.join(project, '.agents'), 'agent-browser'),
    };
    return { root, home, project, plugin, builtinDirs, sharedDirs };
  }

  it('对照表：内置默认开启/手动、未知内置、共享默认手动、用户覆盖、同名重叠、agent-browser', () => {
    const { root, home, project, plugin, builtinDirs, sharedDirs } = setupCatalogEnv();
    const binding: Binding = {
      environment: 'local',
      account: 'acc-1',
      project,
      session: 'sess-1',
      engine: 'claude',
    };

    const cases: Array<{
      label: string;
      userOverrides: Record<string, SkillMode>;
      expected: Record<string, SkillMode>;
    }> = [
      {
        label: '无覆盖默认态',
        userOverrides: {},
        expected: {
          'cosyee:hello': 'on',
          'cosyee:2fa': 'user-invocable-only',
          'cosyee:unknown-builtin': 'off',
          'my-shared': 'user-invocable-only',
          // cosyee:offices 默认开启，docx 被同名重叠强制关闭
          'docx': 'off',
          // cosyee:browser 默认开启且 agent-browser 默认关闭
          'agent-browser': 'off',
        },
      },
      {
        label: '用户覆盖（开启手动内置与共享技能；内置 offices 开启仍强制关闭 docx）',
        userOverrides: {
          'cosyee:2fa': 'on',
          'my-shared': 'on',
          'docx': 'on',
          'cosyee:hello': 'off',
        },
        expected: {
          'cosyee:hello': 'off',
          'cosyee:2fa': 'on',
          'my-shared': 'on',
          'docx': 'off',
        },
      },
      {
        label: '关闭内置 offices 与 browser 后，同名外部技能恢复默认/用户覆盖',
        userOverrides: {
          'cosyee:offices': 'off',
          'cosyee:browser': 'off',
          'docx': 'on',
          'agent-browser': 'on',
        },
        expected: {
          'cosyee:offices': 'off',
          'cosyee:browser': 'off',
          'docx': 'on',
          'agent-browser': 'on',
        },
      },
      {
        label: '关闭内置 browser 但未显式开启 agent-browser 时，agent-browser 仍默认 off',
        userOverrides: {
          'cosyee:browser': 'off',
        },
        expected: {
          'cosyee:browser': 'off',
          'agent-browser': 'off',
        },
      },
    ];

    const disk = [
      ...Object.entries(builtinDirs).map(([name, dir]) => ({ name, dir, source: 'cosyee' as const, digest: 'd' })),
      ...Object.entries(sharedDirs).map(([name, dir]) => ({ name, dir, source: 'project' as const, digest: 'd' })),
    ];

    for (const c of cases) {
      // 1. 运行时 applicationSkills.resolveSkills
      const runtimeMap = new Map(
        resolveSkills(disk, { overrides: c.userOverrides }, undefined, makeRequest('claude')).map((s) => [s.info.id, s.info.mode]),
      );
      // 2. 能力目录 capabilities/catalog.ts
      const catalogMap = new Map(
        catalogSkills(binding, { home, project, state: root, environment: 'local' }, plugin, c.userOverrides).map((d) => [d.name, toLegacy(d.defaultMode)]),
      );
      // 3. 统一纯函数 resolveSkillMode
      const overlapHidden = activeOverlapBases({ userOverrides: c.userOverrides });

      for (const [name, expectedMode] of Object.entries(c.expected)) {
        const origin = name.startsWith('cosyee:') ? 'builtin' : 'shared';
        const direct = resolveSkillMode({ name, origin, userOverrides: c.userOverrides, overlapHidden, onDisk: true });
        const catalogExpected = resolveSkillMode({ name, origin, userOverrides: c.userOverrides, overlapHidden: new Set(), onDisk: true });
        expect(direct, `${c.label} / pure / ${name}`).toBe(expectedMode);
        expect(runtimeMap.get(name), `${c.label} / runtime / ${name}`).toBe(expectedMode);
        expect(catalogMap.get(name), `${c.label} / catalog / ${name}`).toBe(catalogExpected);
      }
    }
  });

  it('不可用技能与强制关闭：云端不可用、CLI 不可用裸名、policy/ephemeral 覆盖', () => {
    // 云端不可用技能：即使用户覆盖为 on，依然强制 off
    expect(
      resolveSkillMode({
        name: 'anthropic-skills:built-in-browser',
        origin: 'external',
        userOverrides: { 'anthropic-skills:built-in-browser': 'on' },
      }),
    ).toBe('off');

    // 无磁盘对应的 claude-approvals 强制 off；磁盘有同名自建时按用户/默认规则
    expect(resolveSkillMode({ name: 'claude-approvals', origin: 'external', onDisk: false, userOverrides: { 'claude-approvals': 'on' } })).toBe('off');
    expect(resolveSkillMode({ name: 'claude-approvals', origin: 'shared', onDisk: true, userOverrides: { 'claude-approvals': 'on' } })).toBe('on');

    // ephemeral 时非 policy 覆盖一律为 off
    expect(
      resolveSkillMode({
        name: 'cosyee:hello',
        origin: 'builtin',
        ephemeral: true,
        userOverrides: { 'cosyee:hello': 'on' },
      }),
    ).toBe('off');
    // policyOverrides 优先级高于 ephemeral 和 userOverrides
    expect(
      resolveSkillMode({
        name: 'cosyee:hello',
        origin: 'builtin',
        ephemeral: true,
        policyOverrides: { 'cosyee:hello': 'on' },
      }),
    ).toBe('on');
  });

  it('Kiro 与 Agy 特例：模式解析与其他引擎一致，catalog supported 包含 deferred', () => {
    const { root, home, project, plugin, builtinDirs, sharedDirs } = setupCatalogEnv();
    const disk = [
      ...Object.entries(builtinDirs).map(([name, dir]) => ({ name, dir, source: 'cosyee' as const, digest: 'd' })),
      ...Object.entries(sharedDirs).map(([name, dir]) => ({ name, dir, source: 'project' as const, digest: 'd' })),
    ];

    for (const engine of ['kirocli', 'agy'] as const) {
      const runtime = new Map(
        resolveSkills(disk, {}, undefined, makeRequest(engine)).map((s) => [s.info.id, s.info.mode]),
      );
      const defs = catalogSkills(
        { environment: 'local', account: 'acc-1', project, session: 'sess-1', engine },
        { home, project, state: root, environment: 'local' },
        plugin,
        {},
      );
      const catalogMap = new Map(defs.map((d) => [d.name, toLegacy(d.defaultMode)]));
      expect(runtime.get('cosyee:hello')).toBe('on');
      expect(catalogMap.get('cosyee:hello')).toBe('on');
      expect(runtime.get('cosyee:2fa')).toBe('user-invocable-only');
      expect(catalogMap.get('cosyee:2fa')).toBe('user-invocable-only');
      expect(runtime.get('docx')).toBe('off');
      expect(catalogMap.get('docx')).toBe('user-invocable-only');
      // 非 Claude 引擎（含 kirocli / agy）支持 deferred
      expect(defs.find((d) => d.name === 'cosyee:hello')?.supported).toContain('deferred');
    }
  });

  it('常量导出完整：内置手动列表与重叠映射保持原集合', () => {
    expect(BUILTIN_MANUAL_SKILLS).toEqual([
      'cosyee:2fa',
      'cosyee:delegate-probe',
      'cosyee:builtin-skill-creator',
      'cosyee:engine-onboarding',
    ]);
    expect(OFFICIAL_BROWSER_SKILL).toBe('agent-browser');
    expect(Object.keys(BUILTIN_OVERLAP_SKILLS)).toEqual([
      'cosyee:offices',
      'cosyee:toolkit',
      'cosyee:browser',
      'cosyee:ui-design',
      'cosyee:evolve',
    ]);
  });

  it('Manager.skillModes：会话策略关掉 cosyee:offices 时 docx 恢复用户设置或仅手动，重开时 docx 回到 off', () => {
    const createManager = (stored: Record<string, SkillMode>) => {
      const m = new Manager({
        dual: testDual(),
        skills: { get: () => stored, set: () => stored },
      } as never);
      const fake = m as unknown as {
        scanDiskSkills: () => Array<{ name: string; source: 'userSettings' | 'projectSettings'; dir: string }>;
        skillModes: (
          sid: string,
          cwd: string | null,
          policies?: Map<string, SkillPolicyView>,
        ) => Record<string, SkillMode>;
      };
      fake.scanDiskSkills = () => [{ name: 'docx', source: 'projectSettings', dir: '/tmp/docx' }];
      return fake;
    };

    const policy = (mode: SkillPolicyView['mode'], global: SkillMode = 'on'): Map<string, SkillPolicyView> =>
      new Map([['cosyee:offices', { global, mode }]]);

    // 用户未设 docx：策略关掉 offices → docx 恢复为仅手动；策略重开 → docx 变回 off
    const unset = createManager({});
    expect(unset.skillModes('s1', '/tmp/proj', policy('disabled')).docx).toBe('user-invocable-only');
    expect(unset.skillModes('s1', '/tmp/proj', policy('resident')).docx).toBe('off');

    // 用户把 docx 设为 on：策略关掉 offices → docx 恢复为用户设置的 on；策略重开 → docx 变回 off
    const userOn = createManager({ docx: 'on' });
    expect(userOn.skillModes('s1', '/tmp/proj', policy('disabled')).docx).toBe('on');
    expect(userOn.skillModes('s1', '/tmp/proj', policy('resident')).docx).toBe('off');

    // 用户把 docx 设为 off：策略关掉 offices → docx 仍尊重用户设置的 off
    const userOff = createManager({ docx: 'off' });
    expect(userOff.skillModes('s1', '/tmp/proj', policy('disabled')).docx).toBe('off');
  });

  it('内置技能只按完整名读用户设置，裸名外部设置不影响同名内置技能与 activeOverlapBases', () => {
    const bareOff: Record<string, SkillMode> = { hello: 'off', offices: 'off' };
    expect(resolveSkillMode({ name: 'cosyee:hello', origin: 'builtin', userOverrides: bareOff })).toBe('on');
    expect(resolveSkillMode({ name: 'cosyee:offices', origin: 'builtin', userOverrides: bareOff })).toBe('on');
    expect(activeOverlapBases({ userOverrides: bareOff }).has('docx')).toBe(true);
    // 按完整名关闭时仍正常生效
    expect(resolveSkillMode({ name: 'cosyee:hello', origin: 'builtin', userOverrides: { 'cosyee:hello': 'off' } })).toBe('off');
    expect(activeOverlapBases({ userOverrides: { 'cosyee:offices': 'off' } }).has('docx')).toBe(false);
    // 外部技能的裸名回退查找不变
    expect(
      resolveSkillMode({
        name: 'anthropic-skills:docx',
        origin: 'external',
        userOverrides: { 'cosyee:offices': 'off', docx: 'off' },
      }),
    ).toBe('off');
  });

  it('真实能力链路：会话策略关掉 cosyee:offices 后被盖住的外部 docx 恢复用户设置，重开时重新盖住，用户禁用时保持 off', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-skill-policy-real-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const project = path.join(root, 'proj');
    const plugin = path.join(home, '.cosyee', 'claude-plugin');
    const addSkill = (base: string, name: string) => {
      const dir = path.join(base, 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${name}\n---\n正文\n`);
    };
    addSkill(plugin, 'offices');
    addSkill(path.join(project, '.agents'), 'docx');
    const saved = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = path.join(home, '.cosyee');
    try {
      const openReal = (stored: Record<string, SkillMode>, stateSubdir: string) => {
        const capabilities = new CapabilityService({ state: path.join(root, stateSubdir) });
        const m = new Manager({
          dual: testDual(),
          skills: { get: () => stored, set: () => stored },
          capabilities,
          pluginDir: () => plugin,
        } as never);
        const raw = m as unknown as {
          openCapabilities: (id: string, cwd: string, account?: { id: string }) => NonNullable<ReturnType<CapabilityService['get']>>;
          skillModes: (id: string, cwd: string | null, policies?: Map<string, SkillPolicyView>) => Record<string, SkillMode>;
        };
        const session = raw.openCapabilities('s', project, { id: 'a' });
        return { m: raw, session };
      };

      // 场景 1：用户把 docx 设为 on 且已确认；会话策略关掉 cosyee:offices → docx 恢复 on；重开 → docx 变回 off
      const { m: m1, session: s1 } = openReal({ docx: 'on' }, 'state-on');
      const pol0 = s1.skillPolicies();
      expect(pol0.get('docx')?.mode).toBe('disabled');
      expect(s1.effectiveSkills(m1.skillModes('s', project, pol0)).docx).toBe('off');

      // 确认项目外部技能 docx 的全局 on 选择
      const selection = pol0.get('docx')?.selection;
      expect(selection).toBeTruthy();
      s1.prepareGlobalSelection({ docx: 'on' }, { docx: selection! })();

      // 会话策略关掉 cosyee:offices
      const view1 = s1.view();
      const offices1 = view1.items.find((i) => i.name === 'cosyee:offices')!;
      s1.edit({ id: offices1.id, mode: 'disabled', revision: view1.revision });

      const polDisabled = s1.skillPolicies();
      expect(polDisabled.get('cosyee:offices')?.mode).toBe('disabled');
      expect(polDisabled.get('docx')?.mode).toBe('resident');
      expect(polDisabled.get('docx')?.block).toBeUndefined();
      expect(s1.effectiveSkills(m1.skillModes('s', project, polDisabled)).docx).toBe('on');

      // 反方向：会话策略重新打开 cosyee:offices → docx 重新被盖住
      const view2 = s1.view();
      s1.edit({ id: offices1.id, mode: 'resident', revision: view2.revision });
      const polReenabled = s1.skillPolicies();
      expect(polReenabled.get('cosyee:offices')?.mode).toBe('resident');
      expect(polReenabled.get('docx')?.mode).toBe('disabled');
      expect(s1.effectiveSkills(m1.skillModes('s', project, polReenabled)).docx).toBe('off');
      s1.close();

      // 场景 2：用户自己把 docx 设为 off → 会话策略关掉 cosyee:offices 后 docx 仍为 off
      const { m: m2, session: s2 } = openReal({ docx: 'off' }, 'state-off');
      const viewOff = s2.view();
      const offices2 = viewOff.items.find((i) => i.name === 'cosyee:offices')!;
      s2.edit({ id: offices2.id, mode: 'disabled', revision: viewOff.revision });
      const polOff = s2.skillPolicies();
      expect(polOff.get('docx')?.mode).toBe('disabled');
      expect(s2.effectiveSkills(m2.skillModes('s', project, polOff)).docx).toBe('off');
      s2.close();
    } finally {
      if (saved === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = saved;
    }
  });

  it('内置技能文件缺失或插件目录不存在时，sessionOverlapHidden 不拼假 ID，管理页与七引擎一致保持 docx 隐藏', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-missing-builtin-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const project = path.join(root, 'proj');
    const plugin = path.join(home, '.cosyee', 'claude-plugin');
    const addSkill = (base: string, name: string) => {
      const dir = path.join(base, 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${name}\n---\n正文\n`);
      return dir;
    };
    const officesDir = addSkill(plugin, 'offices');
    addSkill(path.join(project, '.agents'), 'docx');

    const saved = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = path.join(home, '.cosyee');
    try {
      // 场景 A：先在会话策略里把 cosyee:offices 设为 disabled，随后 offices/SKILL.md 被删除/不可读
      const stateDirA = path.join(root, 'state-a');
      const capabilitiesA = new CapabilityService({ state: stateDirA });
      const mA = new Manager({
        dual: testDual(),
        skills: { get: () => ({ docx: 'on' }), set: () => ({ docx: 'on' }) },
        capabilities: capabilitiesA,
        pluginDir: () => plugin,
      } as never);
      const rawA = mA as unknown as {
        openCapabilities: (id: string, cwd: string, account?: { id: string }) => NonNullable<ReturnType<CapabilityService['get']>>;
        skillModes: (id: string, cwd: string | null, policies?: Map<string, SkillPolicyView>) => Record<string, SkillMode>;
      };
      const sA = rawA.openCapabilities('s', project, { id: 'a' });
      const polInit = sA.skillPolicies();
      sA.prepareGlobalSelection({ docx: 'on' }, { docx: polInit.get('docx')!.selection! })();
      const viewInit = sA.view();
      const officesItem = viewInit.items.find((i) => i.name === 'cosyee:offices')!;
      sA.edit({ id: officesItem.id, mode: 'disabled', revision: viewInit.revision });

      // 删除 offices/SKILL.md 并刷新技能快照
      fs.unlinkSync(path.join(officesDir, 'SKILL.md'));
      capabilitiesA.refreshSkills(new Set(['cosyee:offices']), null);

      const viewMissingFile = sA.view();
      expect(viewMissingFile.items.find((i) => i.name === 'docx')?.mode).toBe('disabled');
      const polMissingFile = sA.skillPolicies();
      expect(polMissingFile.get('docx')?.mode).toBe('disabled');
      expect(sA.effectiveSkills(rawA.skillModes('s', project, polMissingFile)).docx).toBe('off');
      expect(() => sA.load('docx')).toThrow();
      const docxDir = path.join(project, '.agents', 'skills', 'docx');
      const resolvedA = resolveSkills(
        [{ name: 'docx', dir: docxDir, source: 'project', digest: 'd' }],
        { overrides: { docx: 'on' } },
        undefined,
        makeRequest('codex', sA.effectiveSkills(rawA.skillModes('s', project, polMissingFile))),
      );
      expect(resolvedA.find((r) => r.info.id === 'docx')?.info.mode).toBe('off');
      sA.close();

      // 场景 B：插件目录不存在，但持久化的会话偏好里仍有 cosyee:offices = disabled
      const missingPlugin = path.join(root, 'no-such-plugin');
      const capabilitiesB = new CapabilityService({ state: stateDirA });
      const mB = new Manager({
        dual: testDual(),
        skills: { get: () => ({ docx: 'on' }), set: () => ({ docx: 'on' }) },
        capabilities: capabilitiesB,
        pluginDir: () => missingPlugin,
      } as never);
      const rawB = mB as unknown as {
        openCapabilities: (id: string, cwd: string, account?: { id: string }) => NonNullable<ReturnType<CapabilityService['get']>>;
        skillModes: (id: string, cwd: string | null, policies?: Map<string, SkillPolicyView>) => Record<string, SkillMode>;
      };
      const sB = rawB.openCapabilities('s', project, { id: 'a' });
      expect(sB.view().items.find((i) => i.name === 'docx')?.mode).toBe('disabled');
      const polB = sB.skillPolicies();
      expect(polB.get('docx')?.mode).toBe('disabled');
      expect(sB.effectiveSkills(rawB.skillModes('s', project, polB)).docx).toBe('off');
      expect(() => sB.load('docx')).toThrow();
      const resolvedB = resolveSkills(
        [{ name: 'docx', dir: docxDir, source: 'project', digest: 'd' }],
        { overrides: { docx: 'on' } },
        undefined,
        makeRequest('codex', sB.effectiveSkills(rawB.skillModes('s', project, polB))),
      );
      expect(resolvedB.find((r) => r.info.id === 'docx')?.info.mode).toBe('off');
      sB.close();
    } finally {
      if (saved === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = saved;
    }
  });

  it('带会话的 managedHiddenReason、updateSkillContext、setSkillModes 按本会话策略判定，全局修改仍拒绝', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-session-hidden-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const project = path.join(root, 'proj');
    const plugin = path.join(home, '.cosyee', 'claude-plugin');
    const addSkill = (base: string, name: string) => {
      const dir = path.join(base, 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${name}\n---\n正文\n`);
    };
    addSkill(plugin, 'offices');
    addSkill(path.join(project, '.agents'), 'docx');
    const saved = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = path.join(home, '.cosyee');
    try {
      const stored: Record<string, SkillMode> = {};
      const capabilities = new CapabilityService({ state: path.join(root, 'state') });
      const m = new Manager({
        dual: testDual(),
        skills: {
          get: () => ({ ...stored }),
          set: (k: string, v: SkillMode) => { stored[k] = v; return { ...stored }; },
          setMany: (next: Record<string, SkillMode>) => { Object.assign(stored, next); return { ...stored }; },
        },
        capabilities,
        pluginDir: () => plugin,
      } as never);
      const raw = m as unknown as {
        openCapabilities: (id: string, cwd: string, account?: { id: string }) => NonNullable<ReturnType<CapabilityService['get']>>;
        managedHiddenReason: (name: string, sessionId?: string | null, cwd?: string | null) => string | null;
        updateSkillContext: (id: string) => void;
        contextCache: Map<string, { skills: Array<{ name: string; source?: string; onDisk?: boolean; skillPolicy?: SkillPolicyView }> }>;
      };
      const session = raw.openCapabilities('s', project, { id: 'a' });
      expect(raw.managedHiddenReason('docx', 's', project)).toContain('已由内置 skill 整合接管');

      // 会话策略关掉 cosyee:offices
      const view1 = session.view();
      const offices = view1.items.find((i) => i.name === 'cosyee:offices')!;
      session.edit({ id: offices.id, mode: 'disabled', revision: view1.revision });
      const selection = session.skillPolicies().get('docx')!.selection!;

      // 1. managedHiddenReason 带 sessionId 时返回 null
      expect(raw.managedHiddenReason('docx', 's', project)).toBeNull();
      // 2. updateSkillContext 将 docx 纳入会话技能列表
      raw.contextCache.set('s', { skills: [] });
      raw.updateSkillContext('s');
      expect(raw.contextCache.get('s')?.skills.some((s) => s.name === 'docx')).toBe(true);
      // 3. setSkillModes 带 selection.session 允许修改并确认 docx = on
      await expect(
        m.setSkillModes({ docx: 'on' }, { session: 's', targets: { docx: selection } }),
      ).resolves.toBeUndefined();
      expect(stored.docx).toBe('on');
      // 4. 不带 selection 的全局修改仍按原错误文案拒绝
      await expect(m.setSkillModes({ docx: 'on' })).rejects.toThrow('已由内置 skill 整合接管，不能直接操作');

      // 5. 会话策略重新打开 cosyee:offices 后，再次拒绝
      const view2 = session.view();
      session.edit({ id: offices.id, mode: 'resident', revision: view2.revision });
      expect(raw.managedHiddenReason('docx', 's', project)).toContain('已由内置 skill 整合接管');
      await expect(
        m.setSkillModes({ docx: 'on' }, { session: 's', targets: { docx: selection } }),
      ).rejects.toThrow('已由内置 skill 整合接管，不能直接操作');
      session.close();
    } finally {
      if (saved === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = saved;
    }
  });

  it.each([6, 18])('expand() 在 %d 个共享技能下只调用一次 sessionOverlapHidden', (count) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `cosyee-expand-once-${count}-`));
    dirs.push(root);
    const home = path.join(root, 'home');
    const project = path.join(root, 'proj');
    const plugin = path.join(home, '.cosyee', 'claude-plugin');
    const addSkill = (base: string, name: string) => {
      const dir = path.join(base, 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${name}\n---\n正文 ${name}\n`);
    };
    addSkill(plugin, 'offices');
    for (let i = 1; i <= count; i++) addSkill(path.join(project, '.agents'), `s${i}`);

    const saved = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = path.join(home, '.cosyee');
    try {
      const capabilities = new CapabilityService({ state: path.join(root, 'state') });
      const m = new Manager({
        dual: testDual(),
        skills: { get: () => ({}), set: () => ({}) },
        capabilities,
        pluginDir: () => plugin,
      } as never);
      const raw = m as unknown as {
        openCapabilities: (id: string, cwd: string, account?: { id: string }) => NonNullable<ReturnType<CapabilityService['get']>>;
      };
      const session = raw.openCapabilities('s', project, { id: 'a' });
      const spy = vi.spyOn(
        session as unknown as { sessionOverlapHidden: (...args: unknown[]) => unknown },
        'sessionOverlapHidden',
      );
      const msg = '/s1 /s2 帮我处理';
      capabilities.accept('s', 'msg-1', msg);
      const out = capabilities.ingress.send('s', 'msg-1', false, () => session.expand(msg));
      expect(out).toContain('正文 s1');
      expect(out).toContain('正文 s2');
      expect(spy).toHaveBeenCalledTimes(1);
      session.close();
    } finally {
      if (saved === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = saved;
    }
  });
});
