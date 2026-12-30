import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DecisionStore } from '../claude/decisionStore.js';
import type { RunnerInit } from '../claude/runnerTypes.js';
import type { ResourceRequest } from '../engine/contract.js';
import { createAppTools, type AppToolContext } from '../engine/host/appTools.js';
import { createDecisionHost } from '../engine/host/decisions.js';
import * as evolveSkill from '../evolve/skill.js';
import { setUserAssetsRoot, userAssetsRoot } from '../evolve/userAssets.js';
import { encodeCwd } from '../engine/shared/pathIds.js';
import { assetDir } from '../skillAssets.js';
import { joinPromptSegments } from './assemble.js';
import { composeMainPrompt } from './runtime.js';
import { testResourceRequest } from '../engine/testing/specFixture.js';

const ENGINES = ['claude', 'codex', 'codebuddy', 'agy', 'pi', 'dsh', 'kirocli'] as const;

type Scenario = {
  name: string;
  permissionMode?: 'auto' | 'plan';
  disabledTools?: string[];
  delegateEnabled?: boolean;
  unattended?: boolean;
  noGlobal?: boolean;
  noClaudeMd?: boolean;
  customGuidance?: boolean;
  customTools?: boolean;
};

const SCENARIOS: readonly Scenario[] = [
  { name: 'default', permissionMode: 'auto', delegateEnabled: true },
  { name: 'plan', permissionMode: 'plan', delegateEnabled: true },
  { name: 'noDelegate', permissionMode: 'auto', disabledTools: ['mcp__cosyee__delegate'], delegateEnabled: false },
  { name: 'noNotes', permissionMode: 'auto', disabledTools: ['mcp__cosyee__record_decision'], delegateEnabled: true },
  { name: 'unattended', permissionMode: 'auto', unattended: true, delegateEnabled: true },
  { name: 'minimal', permissionMode: 'auto', delegateEnabled: true, noGlobal: true, noClaudeMd: true },
  { name: 'customized', permissionMode: 'auto', delegateEnabled: true, customGuidance: true, customTools: true },
];

describe('七引擎 × 五场景真实启动提示词现状快照', () => {
  const dirs: string[] = [];
  const prevAssetsRoot = userAssetsRoot();

  afterEach(() => {
    setUserAssetsRoot(prevAssetsRoot);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setupFixture(scenario: Partial<Scenario> = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prompt-snap-'));
    dirs.push(root);
    const homeDir = path.join(root, 'home');
    const claudeDir = path.join(root, 'claude');
    const cosyeeDir = path.join(root, 'cosyee');
    const pluginDir = path.join(root, 'plugin');
    const assetsDir = path.join(root, 'assets');
    const cwd = path.join(root, 'project');

    for (const d of [homeDir, claudeDir, cosyeeDir, pluginDir, assetsDir, cwd]) {
      fs.mkdirSync(d, { recursive: true });
    }

    vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
    vi.stubEnv('COSYEE_HOME', cosyeeDir);
    vi.spyOn(evolveSkill, 'currentEvolveWrapper').mockReturnValue('/mock/cosyee-evolve');
    setUserAssetsRoot(assetsDir);

    // 假用户偏好
    if (!scenario.noGlobal) {
      fs.mkdirSync(path.join(assetsDir, 'hello'), { recursive: true });
      fs.writeFileSync(path.join(assetsDir, 'hello', 'global.md'), '- [主] 始终用中文回复\n- [子] 仅子代理条目\n');
    }

    // 用户改过 guidance.md / tools.json
    if (scenario.customGuidance || scenario.customTools) {
      const delegateDir = assetDir('delegate');
      if (delegateDir) {
        if (scenario.customGuidance) {
          const gPath = path.join(delegateDir, 'prompts', 'guidance.md');
          const orig = fs.readFileSync(gPath, 'utf8');
          fs.writeFileSync(
            gPath,
            orig.replace('不重做；不合格用 delegate_send 在原会话纠正。', '不全部重做；不合格用 delegate_send 在原会话纠正。'),
          );
        }
        if (scenario.customTools) {
          fs.writeFileSync(
            path.join(delegateDir, 'tools.json'),
            JSON.stringify({
              delegate_send: { description: 'Custom delegate_send description.' },
              request_compaction: { description: 'Custom compaction description.' },
            }),
          );
        }
      }
    }

    // 假内置技能 + 假共享技能（项目与用户）
    const writeSkill = (base: string, name: string, desc: string) => {
      const dir = path.join(base, 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${desc}\n---\n正文 ${name}\n`);
    };
    writeSkill(pluginDir, 'hello', '项目知识库说明');
    writeSkill(path.join(cwd, '.agents'), 'proj-skill', '项目共享技能说明');
    writeSkill(path.join(homeDir, '.agents'), 'user-skill', '用户共享技能说明');
    writeSkill(path.join(cwd, '.agents'), 'off-skill', '未开启技能说明');

    // 假 CLAUDE.md（用户配置目录、项目根、项目 .claude）
    if (!scenario.noClaudeMd) {
      fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), '用户全局 CLAUDE 指令');
      fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), '项目根 CLAUDE 指令');
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.claude', 'CLAUDE.md'), '项目 .claude 补充指令');
    }

    // 假项目自动记忆 MEMORY.md
    const memDir = path.join(claudeDir, 'projects', encodeCwd(cwd), 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '- 记住项目架构约定\n');

    const normalize = (text: string) => {
      const escapedSlash = root.replaceAll('\\', '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const escapedNative = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return text
        .replace(new RegExp(escapedSlash, 'g'), '<ROOT>')
        .replace(new RegExp(escapedNative, 'g'), '<ROOT>')
        .replace(new RegExp(encodeCwd(cwd).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '<ENCODED_CWD>')
        .replaceAll('\\', '/');
    };

    return { root, claudeDir, cosyeeDir, pluginDir, cwd, normalize };
  }

  for (const engine of ENGINES) {
    for (const scenario of SCENARIOS) {
      it(`${engine} / ${scenario.name}`, async () => {
        const { claudeDir, cosyeeDir, pluginDir, cwd, normalize } = setupFixture(scenario);
        const decisionStore = new DecisionStore(cosyeeDir);
        const config = { model: 'sonnet', effort: 'medium', permissionMode: scenario.permissionMode ?? 'auto' } as const;
        const skillOverrides = {
          'cosyee:hello': 'on',
          'proj-skill': 'on',
          'user-skill': 'on',
          'off-skill': 'off',
        } as const;
        const tools = createAppTools();
        tools.register({
          engine: engine as AppToolContext['engine'],
          accountId: 'acc-1',
          onNativeId() {},
          intent: async () => ({ outcome: 'confirmed' }),
          requestCompaction: () => undefined,
          deny: () => scenario.disabledTools ?? [],
          init: {
            sessionId: 'snap-session',
            cwd,
            isNew: true,
            config,
            hooks: {},
            account: { id: 'acc-1', dir: claudeDir },
            evolve: { enabled: true },
            decisionStore,
            decisions: createDecisionHost({ store: decisionStore }),
            delegateJobs: scenario.delegateEnabled === false ? undefined : {},
            disabledAgents: () => ['verify'],
            pluginDir: () => pluginDir,
            cavemanLevel: () => null,
            peerPrompt: () => '',
            flagSettings: () => ({ skillOverrides }),
          } as unknown as RunnerInit,
        });
        const request: ResourceRequest = testResourceRequest({
          type: engine as ResourceRequest['type'],
          accountId: 'acc-1',
          sessionId: 'snap-session',
          cwd,
          kind: 'chat',
          ephemeral: false,
          unattended: scenario.unattended ?? false,
          permissionMode: scenario.permissionMode,
        });
        const resolved = await tools.resources.resolve(request);
        const prompt = normalize(resolved.systemPrompt ?? '');
        const [common, location, ...duplicates] = prompt.split('【本会话纪要】');
        expect(common).not.toContain('snap-session');
        expect(common).not.toContain('直接编辑 notes.md');
        expect(duplicates).toEqual([]);
        if (scenario.name === 'noNotes') {
          expect(location).toBeUndefined();
          expect(common).not.toContain('record_decision');
        } else {
          expect(common).toContain('record_decision 直接追加');
          expect(location).toContain('暂停依赖它的操作');
          expect(location).toContain('用户最新明确要求和决定优先');
          expect(location).toContain('不要重复委派');
          expect(location).toContain('<ROOT>/project/.cosyee/notes/snap-session/notes.md');
        }
        expect(prompt).toMatchSnapshot();
        // 基线 ba6ef0f9d 生产路径未接入 tools.json 覆盖；此处按新行为断言覆盖后的工具说明进入实际清单。
        if (scenario.customTools) {
          expect(resolved.resources.cosyeeTools.find((t) => t.name === 'delegate_send')?.description).toBe(
            'Custom delegate_send description.',
          );
          expect(resolved.resources.cosyeeTools.find((t) => t.name === 'request_compaction')?.description).toBe(
            'Custom compaction description.',
          );
        }
      });
    }
  }

  it('composeMainPrompt 返回的分段与全文一致，且不重复读盘', () => {
    const { claudeDir, pluginDir, cwd } = setupFixture();
    const readSpy = vi.spyOn(fs, 'readFileSync');

    const res = composeMainPrompt({
      engine: 'codex',
      permissionMode: 'auto',
      toolsPolicy: {},
      cwd,
      configDir: claudeDir,
      pluginDir,
      skillOverrides: { 'cosyee:hello': 'on', 'proj-skill': 'on' },
    });

    expect(res.text).toBe(joinPromptSegments(res.segments));
    expect(res.segments.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        'main:reply',
        'main:work',
        'main:delegate',
        'main:global',
        'main:report',
        'main:engine',
        'main:claude-md:global',
        'main:claude-md:project',
        'main:claude-md:project-local',
      ]),
    );

    const claudeMdReads = readSpy.mock.calls.filter(([file]) => String(file).endsWith('CLAUDE.md'));
    expect(claudeMdReads).toHaveLength(3);
    const memoryReads = readSpy.mock.calls.filter(([file]) => String(file).endsWith('MEMORY.md'));
    expect(memoryReads).toHaveLength(1);

    readSpy.mockClear();
    const ephemeral = composeMainPrompt({
      engine: 'codex',
      ephemeral: true,
      toolsPolicy: {},
      cwd,
      configDir: claudeDir,
      pluginDir,
    });
    expect(ephemeral).toEqual({ segments: [], text: '' });
    expect(readSpy).not.toHaveBeenCalled();
  });
});
