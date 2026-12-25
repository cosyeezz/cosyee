import { DELEGATE_BACKEND_IDS, type PromptSegment } from '@cosyee/shared';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manager } from '../claude/manager.js';
import * as bin from '../claude/bin.js';
import { Runner } from '../claude/runner.js';
import { type RunnerInit } from '../claude/runnerTypes.js';
import { bridge } from '../engine/agy/bridge.js';
import { PiEngine } from '../engine/pi/index.js';
import { CodexEngine } from '../engine/codex/index.js';
import { AgyEngine } from '../engine/agy/index.js';
import { describe, expect, it, vi } from 'vitest';
import { agentSystemPrompt, BUILTIN_AGENTS } from '../delegate/agents.js';
import { DELEGATE_TOOL_NAMES, NATIVE_SUBAGENT_TOOLS } from '../delegate/mcp.js';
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

describe('mainPromptPreview', () => {
  function fixture(engine: string, disabledTools: string[], available = true, skills: Record<string, 'on'> = { 'preview-sample': 'on' }) {
    const subagents = { delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } } };
    const disabledAgents = ['verify'];
    const delegateBackends = { claude: { id: 'claude', available: () => available } };
    const manager = new Manager({
      skills: { get: () => ({ ...skills }) },
      dots: {}, engines: { get: () => ({ engine }) }, evolve: { enabled: false }, delegateBackends,
      toolProfiles: { resolve: () => 'test', get: () => ({ disabledTools, disabledAgents, subagents }) },
    } as never);
    const init = {
      sessionId: 'test', config: { model: 'sonnet', effort: 'medium' }, hooks: {}, isNew: true,
      delegateBackends, subagents: () => subagents, disabledAgents: () => disabledAgents,
      flagSettings: () => manager['toolFlagSettings']('test'),
    } as unknown as RunnerInit;
    const preview = () => mainPromptPreview({ appPromptParts: id => manager.appPromptParts(id) }, 'test').segments;
    return { manager, init, preview };
  }

  it.each([
    [true, false, true],
    [true, true, false],
    [false, false, true],
  ] as const)('Claude 可用 %s、停用 delegate 工具 %s 与启动参数一致', (available, disabled, expected) => {
    const deny = disabled ? ['mcp__cosyee__delegate'] : [];
    const { init, preview } = fixture('claude', deny, available);
    const runner = new Runner({ ...init, cwd: process.cwd(), claudePath: 'claude.exe' });
    // 走完 Runner.start 的工具禁用与参数构造，在创建子进程前截获实参。
    let args: string[] = [];
    const spawn = vi.spyOn(bin, 'spawnSpec').mockImplementation((_, argv) => {
      args = argv;
      throw new Error('capture argv');
    });
    const api = vi.spyOn(bin, 'apiFlagEnv').mockReturnValue(null);
    try {
      expect(() => runner.start()).toThrow('capture argv');
    } finally {
      api.mockRestore();
      spawn.mockRestore();
    }
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
    expect(new Set(settings.permissions.deny)).toEqual(
      new Set([...NATIVE_SUBAGENT_TOOLS, ...(disabled ? DELEGATE_TOOL_NAMES : [])]),
    );
    const segments = preview();
    expect(segments.filter(s => s.id === 'main:delegate')).toHaveLength(expected ? 1 : 0);
    const text = args[args.indexOf('--append-system-prompt') + 1]!;
    expect(joinPromptSegments(segments)).toBe(text);
  });

  it.each(['auto', 'plan', undefined] as const)('agy 从 %s 切换权限后预览仍按启动权限拼装', permissionMode => {
    const { manager, init, preview } = fixture('agy', []);
    init.cwd = process.cwd();
    init.config = { ...init.config, permissionMode };
    const engine = new AgyEngine(init, { agyPath: '', accountDir: null, onNativeId: () => {} });
    const registration = bridge(engine, init, engine['jobs'], () => [], '');
    engine['mcp'] = registration;
    manager['runners'].set('test', engine);
    try {
      expect(registration.append.includes('计划模式：')).toBe(permissionMode === 'plan');
      expect(joinPromptSegments(preview())).toBe(registration.append);
      const next = permissionMode === 'plan' ? 'auto' : 'plan';
      engine.setConfig({ ...engine.config, permissionMode: next });
      expect(engine.config.permissionMode).toBe(next);
      expect(registration.currentAppend()).toBe(registration.append);
      expect(joinPromptSegments(preview())).toBe(registration.append);
    } finally {
      registration.dispose();
    }
  });

  it.each(['pi', 'codex', 'agy'] as const)('%s 预览与引擎生成的应用段一致', engine => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prompt-preview-'));
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(cwd);
    try {
      vi.stubEnv('CLAUDE_CONFIG_DIR', cwd);
      const project = path.join(cwd, 'project');
      fs.mkdirSync(project);
      fs.writeFileSync(path.join(project, 'CLAUDE.md'), '项目指令');
      const skillOverrides = { 'preview-sample': 'on', 'preview-global': 'on', 'preview-native': 'on', 'preview-legacy': 'on' } as const;
      const { manager, init, preview } = fixture(engine, [], false, skillOverrides);
      for (const [root, name, description] of [
        [path.join(project, '.agents'), 'preview-sample', '测试技能'],
        [path.join(cwd, '.agents'), 'preview-global', '全局技能'],
        [path.join(project, '.claude'), 'preview-native', '原生项目技能'],
        [cwd, 'preview-legacy', '原生用户技能'],
        [path.join(project, '.agents'), 'preview-unset', '未启用技能'],
      ] as const) {
        const skill = path.join(root, 'skills', name);
        fs.mkdirSync(skill, { recursive: true });
        fs.writeFileSync(path.join(skill, 'SKILL.md'), `---\ndescription: ${description}\n---\n正文`);
      }
      init.flagSettings = () => ({ ...manager['toolFlagSettings']('test'), skillOverrides });
      init.cwd = project;
      manager['cwdOf'].set('test', project);
      const scan = vi.spyOn(fs, 'readdirSync');
      let segments;
      try {
        segments = preview();
        expect(scan.mock.calls.map(([dir]) => path.basename(String(dir)))).not.toContain('agents');
      } finally {
        scan.mockRestore();
      }
      expect(segments.at(-1)?.id).toBe('main:engine');
      expect(segments.at(-1)?.text).toContain('preview-sample 测试技能');
      expect(segments.at(-1)?.text).toContain('preview-global 全局技能');
      expect(segments.at(-1)?.text).not.toMatch(/preview-native|preview-legacy|preview-unset/);
      expect(segments.find(s => s.id === 'main:work')!.text.includes('计划模式：')).toBe(engine !== 'agy');
      expect(segments.some(s => s.id === 'main:report')).toBe(false);
      const guidance = segments.find(s => s.id === 'main:delegate')!.text;
      expect(guidance).toContain(engine === 'agy' ? 'mcp_cosyee_delegate' : 'mcp__cosyee__delegate');
      expect(guidance).toContain('深度调研必须委派');
      expect(guidance).not.toContain('verify');
      const text = joinPromptSegments(segments);
      if (engine === 'agy') {
        const registration = bridge(init as never, init, {} as never, () => [], '');
        try { expect(registration.append).toBe(text); } finally { registration.dispose(); }
      } else {
        const actual = engine === 'pi'
          ? new PiEngine(init, { sessionFile: path.join(cwd, 'session.json') } as never)['prompt']()
          : new CodexEngine(init, {} as never)['renderPrompt']();
        expect(actual).toBe([text, '项目指令'].join('\n\n'));
      }
    } finally {
      homedir.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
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
      expect(tool.target).toBe(`tool:${tool.name}`);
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
