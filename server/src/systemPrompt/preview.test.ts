import { DELEGATE_BACKEND_IDS, type PromptSegment } from '@cosyee/shared';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manager } from '../claude/manager.js';
import { type RunnerInit } from '../claude/runnerTypes.js';
import * as evolveSkill from '../evolve/skill.js';
import { DecisionStore } from '../claude/decisionStore.js';
import type { ResourceRequest } from '../engine/contract.js';
import { createAppTools, type AppToolContext } from '../engine/host/appTools.js';
import { createDecisionHost } from '../engine/host/decisions.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentSystemPrompt, BUILTIN_AGENTS } from '../delegate/agents.js';
import { NATIVE_SUBAGENT_TOOLS } from '../delegate/mcp.js';
import { FACTORY_TEXTS } from '../delegate/texts.js';
import { assembleMainPrompt, joinPromptSegments } from './assemble.js';
import { delegateChannelNote } from './delegate.js';
import {
  delegatePromptPreview,
  globalPreview,
  MAIN_BACKEND_NOTE,
  mainPromptPreview,
  PromptPreviewError,
} from './preview.js';
import { testDual, testSessionStore } from '../engine/testing/testDual.js';
import { testResourceRequest } from '../engine/testing/specFixture.js';

describe('mainPromptPreview', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** 同一份会话设置，一边取界面预览，一边取新引擎实际要发的提示词。 */
  function fixture(engine: AppToolContext['engine'], o: { disabledTools?: string[]; permissionMode?: 'auto' | 'plan'; evolve?: boolean } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prompt-preview-'));
    dirs.push(root);
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.stubEnv('CLAUDE_CONFIG_DIR', root);
    const cwd = path.join(root, 'project');
    fs.mkdirSync(cwd);
    const skillOverrides = { 'preview-sample': 'on', 'preview-global': 'on', 'preview-native': 'on', 'preview-legacy': 'on' } as const;
    for (const [dir, name, description] of [
      [path.join(cwd, '.agents'), 'preview-sample', '测试技能'],
      [path.join(root, '.agents'), 'preview-global', '全局技能'],
      [path.join(cwd, '.claude'), 'preview-native', '原生项目技能'],
      [root, 'preview-legacy', '原生用户技能'],
      [path.join(cwd, '.agents'), 'preview-unset', '未启用技能'],
    ] as const) {
      const skill = path.join(dir, 'skills', name);
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, 'SKILL.md'), `---\ndescription: ${description}\n---\n正文`);
    }
    const subagents = { delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } } };
    const disabledAgents = ['verify'];
    const delegateBackends = { claude: { id: 'claude', available: () => true } };
    const config = { ...(engine === 'claude' ? {} : { engine }), model: 'sonnet', effort: 'medium', permissionMode: o.permissionMode } as const;
    const decisionStore = new DecisionStore(root);
    const evolve = { enabled: o.evolve ?? false };
    const sessionStore = testSessionStore();
    if (engine !== 'claude') sessionStore.bind('test', { engine });
    sessionStore.setConfig('test', config);
    const manager = new Manager({
      dual: testDual(), sessionStore, decisions: decisionStore, evolve, delegateBackends, dots: {},
      skills: { get: () => ({ ...skillOverrides }) },
      toolProfiles: { resolve: () => 'test', get: () => ({ disabledTools: o.disabledTools ?? [], disabledAgents, subagents }) },
    } as never);
    manager['cwdOf'].set('test', cwd);
    const tools = createAppTools();
    tools.register({
      engine, accountId: 'a', onNativeId() {}, intent: async () => ({ outcome: 'confirmed' }),
      init: {
        sessionId: 'test', cwd, isNew: true, config, hooks: {}, evolve, delegateBackends, decisionStore,
        decisions: createDecisionHost({ store: decisionStore, notesPrompts: true }),
        delegateJobs: {}, subagents: () => subagents, disabledAgents: () => disabledAgents,
        flagSettings: () => ({ ...manager['toolFlagSettings']('test'), skillOverrides }),
      } as unknown as RunnerInit,
    });
    const request: ResourceRequest = testResourceRequest({ type: engine, accountId: 'a', sessionId: 'test', cwd, kind: 'chat', ephemeral: false, unattended: false });
    return {
      root, cwd,
      resolve: () => tools.resources.resolve(request),
      preview: () => mainPromptPreview({ appPromptParts: id => manager.appPromptParts(id) }, 'test').segments,
    };
  }

  it.each([false, true])('Claude 停用 EnterPlanMode %s 时，预览与实际提示词、停用清单一致', async disabled => {
    const { resolve, preview } = fixture('claude', { disabledTools: disabled ? ['EnterPlanMode'] : [] });
    const actual = await resolve();
    expect(actual.resources.tools.disable).toEqual(expect.arrayContaining([...NATIVE_SUBAGENT_TOOLS]));
    expect(actual.resources.tools.disable!.includes('EnterPlanMode')).toBe(disabled);
    const segments = preview();
    expect(segments.filter(s => s.id === 'main:delegate')).toHaveLength(1);
    expect(actual.systemPrompt!.includes('计划模式：')).toBe(!disabled);
    expect(actual.systemPrompt).toBe(joinPromptSegments(segments));
  });

  it.each(['auto', 'plan', undefined] as const)('agy 权限为 %s 时预览与实际提示词一致', async permissionMode => {
    const { resolve, preview } = fixture('agy', { permissionMode });
    const { systemPrompt } = await resolve();
    expect(systemPrompt!.includes('计划模式：')).toBe(permissionMode === 'plan');
    expect(systemPrompt).toBe(joinPromptSegments(preview()));
  });

  it.each([true, false])('自我优化开关为 %s 时，各引擎的预览和实际提示词同时带或不带【问题上报】', async evolve => {
    vi.spyOn(evolveSkill, 'currentEvolveWrapper').mockReturnValue('cosyee-evolve');
    for (const engine of ['claude', 'codex', 'pi', 'agy'] as const) {
      const { resolve, preview } = fixture(engine, { evolve });
      expect(preview().some(s => s.id === 'main:report'), engine).toBe(evolve);
      expect((await resolve()).systemPrompt!.includes('【问题上报】'), engine).toBe(evolve);
    }
  });

  it.each(['pi', 'codex', 'agy'] as const)('%s 预览与新引擎实际要发的应用段一致', async engine => {
    const { resolve, preview } = fixture(engine);
    const scan = vi.spyOn(fs, 'readdirSync');
    const segments = preview();
    expect(scan.mock.calls.map(([dir]) => path.basename(String(dir)))).not.toContain('agents');
    scan.mockRestore();
    const last = segments.at(-1)!;
    expect(last.id).toBe('main:engine');
    expect(last.text).toContain('preview-sample 测试技能');
    expect(last.text).toContain('preview-global 全局技能');
    expect(last.text).not.toMatch(/preview-native|preview-legacy|preview-unset/);
    expect(segments.find(s => s.id === 'main:work')!.text.includes('计划模式：')).toBe(engine !== 'agy');
    expect(segments.some(s => s.id === 'main:report')).toBe(false);
    const guidance = segments.find(s => s.id === 'main:delegate')!.text;
    expect(guidance).toContain(engine === 'agy' ? 'mcp_cosyee_delegate' : 'mcp__cosyee__delegate');
    expect(guidance).toContain('深度调研必须委派');
    expect(guidance).not.toContain('verify');
    const { systemPrompt } = await resolve();
    expect(systemPrompt).toBe(joinPromptSegments(preview()));
  });

  it.each(['claude', 'codex', 'pi', 'agy'] as const)('%s：只有不会自己读 CLAUDE.md 的 Codex 和 Pi 由宿主附上用户与项目指令，且预览与实际一致', async engine => {
    const { root, cwd, resolve, preview } = fixture(engine);
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '用户指令');
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), '项目指令');
    fs.writeFileSync(path.join(cwd, '.claude', 'CLAUDE.md'), '项目补充');
    const { systemPrompt } = await resolve();
    const segments = preview();
    expect(systemPrompt).toBe(joinPromptSegments(segments));
    const includesClaudeMd = engine === 'codex' || engine === 'pi';
    for (const marker of ['用户指令', '项目指令', '项目补充']) {
      expect(systemPrompt!.includes(marker)).toBe(includesClaudeMd);
    }
  });

  it.each(['claude', 'codex'] as const)('%s 停用 confirm_intent 或 record_decision 时，预览与实际提示词同步关闭意图工具段', async engine => {
    const { resolve, preview } = fixture(engine, { disabledTools: ['mcp__cosyee__confirm_intent'] });
    const { systemPrompt } = await resolve();
    const segments = preview();
    expect(systemPrompt).toBe(joinPromptSegments(segments));
    expect(systemPrompt!.includes('confirm_intent')).toBe(false);
  });

  it('segments 与 appPromptParts 逐段一致，并按段附 target', () => {
    const raw: PromptSegment[] = assembleMainPrompt({
      planMode: true,
      intentTools: true,
      delegate: { enabled: new Set(['research', 'verify', 'implement']), template: FACTORY_TEXTS['prompts/guidance.md']! },
      global: '【用户偏好】\n- 回答简明',
      caveman: null,
      peer: '',
      report: '## 问题上报\n内容',
    });
    let receivedSid: string | undefined;
    const preview = mainPromptPreview(
      {
        appPromptParts: (sid) => {
          receivedSid = sid;
          return raw;
        },
        toolOverrides: () => ({}),
      },
      'sess-123',
    );

    expect(receivedSid).toBe('sess-123');
    expect(preview.view).toBe('main');
    expect(preview.backendNote).toBe(MAIN_BACKEND_NOTE);
    expect(preview.segments.map(({ target: _t, ...rest }) => rest)).toEqual(raw);
    expect(preview.segments.find((s) => s.id === 'main:delegate')?.target).toBe('delegate:guidance');
    expect(preview.segments.find((s) => s.id === 'main:global')?.target).toBe('global:injection');
    expect(preview.segments.find((s) => s.id === 'main:reply')?.target).toBeUndefined();
    expect(preview.segments.find((s) => s.id === 'main:work')?.target).toBeUndefined();
    expect(preview.segments.find((s) => s.id === 'main:report')?.target).toBeUndefined();
  });

  it('sessionId 为 null 时传空串给 appPromptParts，tools 按 runner 注册顺序输出并应用 tools.json 覆盖', () => {
    let receivedSid: string | undefined;
    const preview = mainPromptPreview(
      {
        appPromptParts: (sid) => {
          receivedSid = sid;
          return [];
        },
        toolOverrides: () => ({
          delegate: { description: 'Custom delegate description for preview' },
          request_compaction: { description: 'Custom compaction description' },
          // 非法覆盖（空字符串）应回退到出厂描述
          confirm_intent: { description: '' },
        }),
      },
      null,
    );

    expect(receivedSid).toBe('');
    expect(preview.tools.map((t) => t.name)).toEqual([
      'delegate',
      'delegate_send',
      'delegate_stop',
      'delegate_result',
      'delegate_agents',
      'request_compaction',
      'session_send',
      'confirm_intent',
      'record_decision',
    ]);
    for (const tool of preview.tools) {
      if (['session_send', 'confirm_intent', 'record_decision'].includes(tool.name)) {
        expect(tool.target).toBeUndefined();
      } else {
        expect(tool.target).toBe(`tool:${tool.name}`);
      }
    }
    for (const name of ['delegate', 'delegate_send', 'delegate_stop', 'delegate_result', 'delegate_agents']) {
      expect(preview.tools.find((t) => t.name === name)?.condition).toBe('委派工具启用时');
    }
    for (const name of ['request_compaction', 'session_send', 'confirm_intent', 'record_decision']) {
      expect(preview.tools.find((t) => t.name === name)?.condition).toBeUndefined();
    }
    expect(preview.tools.find((t) => t.name === 'delegate')?.description).toBe('Custom delegate description for preview');
    expect(preview.tools.find((t) => t.name === 'request_compaction')?.description).toBe('Custom compaction description');
    expect(preview.tools.find((t) => t.name === 'confirm_intent')?.description).toContain('复述你对需求的理解');
  });

  it('项目纪要目录不可写时：预览与启动解析到同一回落目录，且预览不创建任何目录', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-preview-notes-'));
    try {
      const stateDir = path.join(tmp, 'state');
      const projectDir = path.join(tmp, 'project');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(projectDir, { recursive: true });
      // 用普通文件占住 .cosyee，使项目纪要目录不可建/不可写
      fs.writeFileSync(path.join(projectDir, '.cosyee'), 'blocked');

      const { DecisionStore } = await import('../claude/decisionStore.js');
      const store = new DecisionStore(stateDir);
      const sid = 'sess-unwritable-1';

      // 预览只读解析：回落到 stateDir/notes/<sid>，且不创建目录
      const previewDir = store.notesDir(sid, projectDir);
      const expectedFallback = path.join(path.resolve(stateDir), 'notes', sid);
      expect(previewDir).toBe(expectedFallback);
      expect(fs.existsSync(expectedFallback)).toBe(false);

      // 真实启动 prepare：同样回落到同一目录
      const launchDir = store.notes.prepare(sid, projectDir).dir;
      expect(launchDir).toBe(previewDir);
      expect(fs.existsSync(launchDir)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('delegatePromptPreview', () => {
  const roles = BUILTIN_AGENTS.filter(a => ['research', 'verify', 'implement'].includes(a.name));

  it('一致性：去掉 sub:backend 段后用 joinPromptSegments 拼接与 agentSystemPrompt 完全一致', () => {
    for (const agent of roles) {
      for (const cli of [null, '/tmp/cosyee-evolve']) {
        for (const backend of ['claude', 'agy', 'codebuddy']) {
          const preview = delegatePromptPreview(
            {
              listAgents: () => BUILTIN_AGENTS,
              evolveEnabled: () => cli !== null,
              evolveWrapper: () => cli,
            },
            backend,
            agent.name,
          );
          const withoutBackend = preview.segments.filter((s) => s.id !== 'sub:backend');
          expect(withoutBackend.filter(s => s.id === 'sub:agent').map(s => s.text)).toEqual([agent.prompt.trim()]);
          expect(withoutBackend.some(s => s.id.startsWith('main:'))).toBe(false);
          for (const other of roles) {
            if (other !== agent) expect(joinPromptSegments(withoutBackend)).not.toContain(other.prompt.trim());
          }
          expect(joinPromptSegments(withoutBackend)).toBe(agentSystemPrompt(agent, cli));
        }
      }
    }
  });

  it('codebuddy 与 dsh 的 channel.message 为 true，firstMessage 首项为系统提示', () => {
    for (const backend of ['codebuddy', 'dsh']) {
      const preview = delegatePromptPreview(
        { listAgents: () => BUILTIN_AGENTS, evolveEnabled: () => false },
        backend,
        'research',
      );
      expect(preview.view).toBe('sub');
      expect(preview.backend).toBe(backend);
      expect(preview.agent).toBe('research');
      expect(preview.channel.message).toBe(true);
      expect(preview.firstMessage[0]?.id).toBe('system');
      expect(preview.firstMessage[0]?.title).toBe('系统提示（本页上方各段）');
    }
  });

  it('agy 首段为 sub:backend，且 channel.message 为 false、firstMessage 首项为环境上下文', () => {
    const preview = delegatePromptPreview(
      { listAgents: () => BUILTIN_AGENTS, evolveEnabled: () => false },
      'agy',
      'research',
    );
    expect(preview.segments[0]?.id).toBe('sub:backend');
    expect(preview.segments[0]?.target).toBeUndefined();
    expect(preview.segments.find((s) => s.id === 'sub:agent')?.target).toBe('agent:research');
    expect(preview.segments.find((s) => s.id === 'sub:notes')?.target).toBe('delegate:guidance');
    expect(preview.channel.message).toBe(false);
    expect(preview.firstMessage[0]?.id).toBe('env');
    expect(preview.backends).toEqual([...DELEGATE_BACKEND_IDS]);
    expect(preview.agents.map((a) => a.name)).toEqual(BUILTIN_AGENTS.map((a) => a.name));
  });

  it('未知后端或未知代理抛出 PromptPreviewError', () => {
    expect(() =>
      delegatePromptPreview({ listAgents: () => BUILTIN_AGENTS }, 'unknown-backend', 'research'),
    ).toThrow(PromptPreviewError);
    expect(() =>
      delegatePromptPreview({ listAgents: () => BUILTIN_AGENTS }, 'claude', 'no-such-agent'),
    ).toThrow(PromptPreviewError);
  });

  it('所有委派后端都有登记的通道说明', () => {
    for (const b of DELEGATE_BACKEND_IDS) {
      const ch = delegateChannelNote(b);
      expect(ch.text.length).toBeGreaterThan(0);
      expect(ch.text).not.toContain('未登记');
    }
  });
});

describe('globalPreview', () => {
  it('返回 { view: "pref", main, sub }', () => {
    const res = globalPreview((who) => (who === 'main' ? '【用户偏好】\n- 主' : '用户偏好：\n- 子'));
    expect(res).toEqual({
      view: 'pref',
      main: '【用户偏好】\n- 主',
      sub: '用户偏好：\n- 子',
    });
  });
});
