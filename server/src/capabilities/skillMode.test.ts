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
        expect(direct, `${c.label} / pure / ${name}`).toBe(expectedMode);
        expect(runtimeMap.get(name), `${c.label} / runtime / ${name}`).toBe(expectedMode);
        expect(catalogMap.get(name), `${c.label} / catalog / ${name}`).toBe(expectedMode);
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
      expect(catalogMap.get('docx')).toBe('off');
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
});
