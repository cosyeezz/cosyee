import { DELEGATE_BACKEND_IDS, type PromptSegment } from '@cosyee/shared';
import { describe, expect, it } from 'vitest';
import { agentSystemPrompt, BUILTIN_AGENTS } from '../delegate/agents.js';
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
      expect(preview.tools.find((t) => t.name === name)?.condition).toBe('委派模式启用时');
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
  const research = BUILTIN_AGENTS.find((a) => a.name === 'research')!;
  const implement = BUILTIN_AGENTS.find((a) => a.name === 'implement')!;

  it('一致性：去掉 sub:backend 段后用 joinPromptSegments 拼接与 agentSystemPrompt 完全一致', () => {
    for (const agent of [research, implement]) {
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
